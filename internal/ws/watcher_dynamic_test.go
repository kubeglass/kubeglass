// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"
)

var widgets = schema.GroupVersionResource{Group: "example.com", Version: "v1", Resource: "widgets"}

func widget(name, ready string) unstructured.Unstructured {
	return unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "example.com/v1", "kind": "Widget",
		"metadata": map[string]any{"name": name, "namespace": "shop", "uid": "uid-" + name, "resourceVersion": "90"},
		"status":   map[string]any{"conditions": []any{map[string]any{"type": "Ready", "status": ready}}},
	}}
}

func widgetList(rv, next string, items ...unstructured.Unstructured) *unstructured.UnstructuredList {
	l := &unstructured.UnstructuredList{Items: items}
	l.SetAPIVersion("example.com/v1")
	l.SetKind("WidgetList")
	l.SetResourceVersion(rv)
	l.SetContinue(next)
	return l
}

func readMessage(t *testing.T, read func() Message, want string) Message {
	t.Helper()
	m := read()
	if m.Type != want {
		t.Fatalf("message = %s %s, want %s", m.Type, m.Payload, want)
	}
	return m
}

// A watch of a kind the list cache doesn't hold lists every page first and
// sends it as a snapshot, then watches from the list's resource version.
// When that version expires it lists and sends a snapshot again.
func TestResourceWatcher_ListsBeforeWatching(t *testing.T) {
	t.Parallel()
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{widgets: "WidgetList"})

	var mu sync.Mutex
	var lists []metav1.ListOptions
	dyn.PrependReactor("list", "widgets", func(a k8stesting.Action) (bool, runtime.Object, error) {
		opts := a.(k8stesting.ListActionImpl).ListOptions
		mu.Lock()
		lists = append(lists, opts)
		mu.Unlock()
		if opts.Continue == "" {
			return true, widgetList("100", "page-2", widget("w1", "True"), widget("w2", "True")), nil
		}
		return true, widgetList("100", "", widget("w3", "False")), nil
	})
	watchers := make(chan *watch.FakeWatcher, 2)
	var watches []string
	dyn.PrependWatchReactor("widgets", func(a k8stesting.Action) (bool, watch.Interface, error) {
		opts := a.(k8stesting.WatchActionImpl).ListOptions
		mu.Lock()
		watches = append(watches, opts.ResourceVersion)
		if !opts.AllowWatchBookmarks {
			t.Error("watch without bookmarks")
		}
		mu.Unlock()
		fw := watch.NewFake()
		watchers <- fw
		return true, fw, nil
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub := NewHub(ctx)
	t.Cleanup(hub.CloseAll)
	server, client := wsPair(t)
	cfg := WatchConfig{GVR: widgets, Namespace: "shop", CoalesceWindow: 20 * time.Millisecond}
	rw := NewResourceWatcher("rw-dyn", server, hub, dyn, []WatchConfig{cfg}, nil)
	if err := rw.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer rw.Stop()
	read := func() Message {
		t.Helper()
		_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
		var m Message
		if err := client.ReadJSON(&m); err != nil {
			t.Fatal(err)
		}
		return m
	}

	var snap WatchSnapshot
	_ = json.Unmarshal(readMessage(t, read, MessageTypeResourceWatchSnapshot).Payload, &snap)
	if len(snap.Items) != 3 || snap.Group != "example.com" || snap.Namespace != "shop" {
		t.Fatalf("snapshot = %+v, want both pages", snap)
	}
	if s := snap.Summaries["uid-w3"]; s.Tone != "error" || s.State != "NotReady" {
		t.Errorf("w3 summary = %+v", s)
	}
	mu.Lock()
	if len(lists) != 2 || lists[0].Limit != listPageSize || lists[1].Continue != "page-2" {
		t.Errorf("lists = %+v, want two pages", lists)
	}
	mu.Unlock()

	fw := <-watchers
	changed := widget("w3", "True")
	changed.SetResourceVersion("101")
	fw.Modify(&changed)
	var evt WatchEvent
	_ = json.Unmarshal(readMessage(t, read, MessageTypeResourceWatch).Payload, &evt)
	if evt.EventType != "MODIFIED" || evt.Name != "w3" || evt.Summary.Tone != "ok" {
		t.Errorf("event = %+v", evt)
	}

	// The version expires: list again and replace the browser's list.
	fw.Error(&unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1", "kind": "Status", "status": "Failure", "code": int64(410), "reason": "Expired", "message": "too old resource version",
	}})
	snap = WatchSnapshot{}
	_ = json.Unmarshal(readMessage(t, read, MessageTypeResourceWatchSnapshot).Payload, &snap)
	if len(snap.Items) != 3 {
		t.Errorf("second snapshot has %d items", len(snap.Items))
	}
	<-watchers
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(watches, ",") != "100,100" {
		t.Errorf("watches started at %v, want the lists' version each time", watches)
	}
}

// A user who may not list the kind gets the error, as before, and no
// snapshot.
func TestResourceWatcher_ListForbidden(t *testing.T) {
	t.Parallel()
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{widgets: "WidgetList"})
	dyn.PrependReactor("list", "widgets", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(widgets.GroupResource(), "", nil)
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub := NewHub(ctx)
	t.Cleanup(hub.CloseAll)
	server, client := wsPair(t)
	rw := NewResourceWatcher("rw-403", server, hub, dyn, []WatchConfig{{GVR: widgets, Namespace: "shop"}}, nil)
	if err := rw.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer rw.Stop()
	_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
	var m Message
	if err := client.ReadJSON(&m); err != nil {
		t.Fatal(err)
	}
	if m.Type != MessageTypeError || !strings.Contains(string(m.Payload), "forbidden") {
		t.Errorf("message = %s %s, want the forbidden error", m.Type, m.Payload)
	}
	// Then the socket closes with the refusal the browser knows, instead of
	// staying open (counted as live) while the List is asked again forever.
	err := client.ReadJSON(&m)
	var closed *websocket.CloseError
	if !errors.As(err, &closed) || closed.Code != 4403 || !strings.HasPrefix(closed.Text, "forbidden: ") {
		t.Fatalf("after the error: %v, want a close with 4403 forbidden", err)
	}
	select {
	case <-rw.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("the watcher didn't stop")
	}
}

// A Secret watch that can't come from the list cache (here: with a field
// selector) sends the Secret's values redacted, in the snapshot and in
// every event, as the HTTP answers do.
func TestResourceWatcher_RedactsSecrets(t *testing.T) {
	t.Parallel()
	secrets := schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
	secret := func(rv string) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "v1", "kind": "Secret",
			"metadata": map[string]any{
				"name": "db", "namespace": "shop", "uid": "uid-db", "resourceVersion": rv,
				"annotations": map[string]any{
					"kubectl.kubernetes.io/last-applied-configuration": `{"kind":"Secret","stringData":{"password":"hunter2"}}`,
				},
			},
			"data": map[string]any{"password": "aHVudGVyMg=="},
		}}
	}
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{secrets: "SecretList"}, secret("90"))
	watchers := make(chan *watch.FakeWatcher, 1)
	dyn.PrependWatchReactor("secrets", func(k8stesting.Action) (bool, watch.Interface, error) {
		fw := watch.NewFake()
		watchers <- fw
		return true, fw, nil
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub := NewHub(ctx)
	t.Cleanup(hub.CloseAll)
	server, client := wsPair(t)
	cfg := WatchConfig{GVR: secrets, Namespace: "shop", FieldSelector: "metadata.name=db", CoalesceWindow: 20 * time.Millisecond}
	rw := NewResourceWatcher("rw-secret", server, hub, dyn, []WatchConfig{cfg}, nil)
	if err := rw.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer rw.Stop()
	read := func() Message {
		t.Helper()
		_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
		var m Message
		if err := client.ReadJSON(&m); err != nil {
			t.Fatal(err)
		}
		return m
	}

	snap := readMessage(t, read, MessageTypeResourceWatchSnapshot)
	if p := string(snap.Payload); strings.Contains(p, "aHVudGVyMg") || strings.Contains(p, "hunter2") {
		t.Errorf("snapshot holds the value: %s", p)
	}
	(<-watchers).Modify(secret("91"))
	evt := readMessage(t, read, MessageTypeResourceWatch)
	if p := string(evt.Payload); strings.Contains(p, "aHVudGVyMg") || strings.Contains(p, "hunter2") || !strings.Contains(p, "REDACTED") {
		t.Errorf("event = %s, want the value REDACTED", p)
	}
}
