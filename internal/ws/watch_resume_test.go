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
	"github.com/rs/zerolog"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// startWatcher runs a watcher for cfg and returns a function that reads its
// next message.
func startWatcher(t *testing.T, rw *ResourceWatcher, client *websocket.Conn) func() Message {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	if err := rw.Start(ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(rw.Stop)
	return func() Message {
		t.Helper()
		_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
		var m Message
		if err := client.ReadJSON(&m); err != nil {
			t.Fatal(err)
		}
		return m
	}
}

func fingerprint(pairs ...string) string {
	var f k8s.ListFingerprint
	for i := 0; i < len(pairs); i += 2 {
		f.Add(pairs[i], pairs[i+1])
	}
	return f.Sum()
}

// A watch served from the cache sends no snapshot when the browser's list
// holds the same objects at the same versions; otherwise it does.
func TestResourceWatcher_CacheResumesFromTheBrowsersList(t *testing.T) {
	t.Parallel()
	cm := func(name, rv string) *corev1.ConfigMap {
		return &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: name, UID: types.UID("uid-" + name), ResourceVersion: rv}}
	}
	cs := fake.NewClientset(cm("a", "5"), cm("b", "6"))
	clients := &k8s.Clients{Context: "test", Clientset: cs, Config: &rest.Config{Host: "https://test"}}
	cache := k8s.NewListCache()
	gvr := schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}
	hub := NewHub(context.Background())
	t.Cleanup(hub.CloseAll)

	for _, tc := range []struct {
		name  string
		since string
		want  string
	}{
		{"the same list", fingerprint("uid-a", "5", "uid-b", "6"), MessageTypeResourceWatchResumed},
		{"a list from before b changed", fingerprint("uid-a", "5", "uid-b", "4"), MessageTypeResourceWatchSnapshot},
		{"no list", "", MessageTypeResourceWatchSnapshot},
	} {
		server, client := wsPair(t)
		cfg := WatchConfig{GVR: gvr, Namespace: "shop", CoalesceWindow: 20 * time.Millisecond, Since: k8s.ListVersion{Fingerprint: tc.since}}
		read := startWatcher(t, NewResourceWatcher("rw-"+tc.name, server, hub, nil, []WatchConfig{cfg}, nil).WithCache(cache, clients), client)
		if m := read(); m.Type != tc.want {
			t.Errorf("%s: first message = %s, want %s", tc.name, m.Type, tc.want)
		}
	}

	// Changes still come after a resume.
	server, client := wsPair(t)
	cfg := WatchConfig{GVR: gvr, Namespace: "shop", CoalesceWindow: 20 * time.Millisecond, Since: k8s.ListVersion{Fingerprint: fingerprint("uid-a", "5", "uid-b", "6")}}
	read := startWatcher(t, NewResourceWatcher("rw-changes", server, hub, nil, []WatchConfig{cfg}, nil).WithCache(cache, clients), client)
	readMessage(t, read, MessageTypeResourceWatchResumed)
	if _, err := cs.CoreV1().ConfigMaps("shop").Create(context.Background(), cm("c", "7"), metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	var evt WatchEvent
	_ = json.Unmarshal(readMessage(t, read, MessageTypeResourceWatch).Payload, &evt)
	if evt.EventType != "ADDED" || evt.Name != "c" {
		t.Errorf("event = %+v, want ADDED c", evt)
	}
}

// A watch the cache doesn't serve starts at the browser's list's resource
// version without listing again. When that version is too old (410 Gone)
// it lists and sends a snapshot after all.
func TestResourceWatcher_WatchesFromTheBrowsersListVersion(t *testing.T) {
	t.Parallel()
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{widgets: "WidgetList"})
	var mu sync.Mutex
	lists, watches := 0, []string{}
	dyn.PrependReactor("list", "widgets", func(k8stesting.Action) (bool, runtime.Object, error) {
		mu.Lock()
		lists++
		mu.Unlock()
		return true, widgetList("200", "", widget("w1", "True")), nil
	})
	watchers := make(chan *watch.FakeWatcher, 4)
	dyn.PrependWatchReactor("widgets", func(a k8stesting.Action) (bool, watch.Interface, error) {
		rv := a.(k8stesting.WatchActionImpl).ListOptions.ResourceVersion
		mu.Lock()
		watches = append(watches, rv)
		mu.Unlock()
		if rv == "50" {
			return true, nil, apierrors.NewResourceExpired("too old resource version: 50")
		}
		fw := watch.NewFake()
		watchers <- fw
		return true, fw, nil
	})
	hub := NewHub(context.Background())
	t.Cleanup(hub.CloseAll)

	// A fresh list: watch from its version, no list, no snapshot.
	server, client := wsPair(t)
	cfg := WatchConfig{GVR: widgets, Namespace: "shop", CoalesceWindow: 20 * time.Millisecond, Since: k8s.ListVersion{Fingerprint: fingerprint("uid-w1", "90"), ResourceVersion: "150"}}
	read := startWatcher(t, NewResourceWatcher("rw-resume", server, hub, dyn, []WatchConfig{cfg}, nil), client)
	readMessage(t, read, MessageTypeResourceWatchResumed)
	fw := <-watchers
	changed := widget("w1", "False")
	changed.SetResourceVersion("151")
	fw.Modify(&changed)
	readMessage(t, read, MessageTypeResourceWatch)
	mu.Lock()
	if lists != 0 || strings.Join(watches, ",") != "150" {
		t.Errorf("lists = %d, watches from %v; want no list and a watch from 150", lists, watches)
	}
	mu.Unlock()

	// A list whose version has expired: list again and send the snapshot.
	server, client = wsPair(t)
	cfg.Since = k8s.ListVersion{Fingerprint: fingerprint("uid-w1", "80"), ResourceVersion: "50"}
	read = startWatcher(t, NewResourceWatcher("rw-expired", server, hub, dyn, []WatchConfig{cfg}, nil), client)
	var snap WatchSnapshot
	_ = json.Unmarshal(readMessage(t, read, MessageTypeResourceWatchSnapshot).Payload, &snap)
	if len(snap.Items) != 1 {
		t.Errorf("snapshot after 410 = %+v", snap)
	}
	<-watchers
	mu.Lock()
	defer mu.Unlock()
	if lists != 1 || strings.Join(watches, ",") != "150,50,200" {
		t.Errorf("lists = %d, watches from %v; want one list after the expired version", lists, watches)
	}
}

// A browser's list version the API server doesn't have yet (504, "Too
// large resource version", as after the cluster's store was replaced) is
// listed again at once, as an expired one is, instead of being watched
// from again and again.
func TestResourceWatcher_ListsAgainWhenTheVersionIsTooLarge(t *testing.T) {
	t.Parallel()
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{widgets: "WidgetList"})
	var mu sync.Mutex
	watches := []string{}
	dyn.PrependReactor("list", "widgets", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, widgetList("200", "", widget("w1", "True")), nil
	})
	watchers := make(chan *watch.FakeWatcher, 4)
	dyn.PrependWatchReactor("widgets", func(a k8stesting.Action) (bool, watch.Interface, error) {
		rv := a.(k8stesting.WatchActionImpl).ListOptions.ResourceVersion
		mu.Lock()
		watches = append(watches, rv)
		mu.Unlock()
		if rv == "9000" {
			err := apierrors.NewTimeoutError("Too large resource version: 9000, current: 200", 1)
			err.ErrStatus.Details.Causes = []metav1.StatusCause{{Type: metav1.CauseTypeResourceVersionTooLarge, Message: "Too large resource version"}}
			return true, nil, err
		}
		fw := watch.NewFake()
		watchers <- fw
		return true, fw, nil
	})
	hub := NewHub(context.Background())
	t.Cleanup(hub.CloseAll)

	server, client := wsPair(t)
	cfg := WatchConfig{GVR: widgets, Namespace: "shop", CoalesceWindow: 20 * time.Millisecond, Since: k8s.ListVersion{Fingerprint: fingerprint("uid-w1", "8999"), ResourceVersion: "9000"}}
	read := startWatcher(t, NewResourceWatcher("rw-too-large", server, hub, dyn, []WatchConfig{cfg}, nil), client)
	readMessage(t, read, MessageTypeResourceWatchSnapshot)
	select {
	case <-watchers:
	case <-time.After(time.Second):
		t.Fatal("no watch from the new list's version within a second")
	}
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(watches, ",") != "9000,200" {
		t.Errorf("watches from %v, want 9000 and then the new list's 200", watches)
	}
}

func TestIsStaleVersion(t *testing.T) {
	t.Parallel()
	tooLarge := apierrors.NewTimeoutError("Too large resource version: 9, current: 2", 1)
	tooLarge.ErrStatus.Details.Causes = []metav1.StatusCause{{Type: metav1.CauseTypeResourceVersionTooLarge}}
	// 1.17.0-1.18.5 said so in a cause's message only.
	old := apierrors.NewTimeoutError("Too large resource version: 9, current: 2", 1)
	old.ErrStatus.Details.Causes = []metav1.StatusCause{{Message: "Too large resource version"}}
	for _, tc := range []struct {
		name string
		err  error
		want bool
	}{
		{"expired", apierrors.NewResourceExpired("too old resource version: 1"), true},
		{"too large", tooLarge, true},
		{"too large, older API server", old, true},
		{"another timeout", apierrors.NewTimeoutError("request did not complete", 1), false},
		{"forbidden", apierrors.NewForbidden(widgets.GroupResource(), "", nil), false},
	} {
		if got := isStaleVersion(tc.err); got != tc.want {
			t.Errorf("%s: isStaleVersion = %v, want %v", tc.name, got, tc.want)
		}
	}
}

// Over the API server a watch sends Secrets without their values and
// objects without managedFields, as the list endpoint does.
func TestResourceWatcher_TrimsWhatTheListLeavesOut(t *testing.T) {
	t.Parallel()
	secrets := schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
	secret := func(rv string) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "v1", "kind": "Secret",
			"metadata": map[string]any{
				"name": "db", "namespace": "shop", "uid": "uid-db", "resourceVersion": rv,
				"managedFields": []any{map[string]any{"manager": "kubectl"}},
			},
			"data":       map[string]any{"password": "aHVudGVyMg=="},
			"stringData": map[string]any{"user": "admin"},
		}}
	}
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{secrets: "SecretList"})
	dyn.PrependReactor("list", "secrets", func(k8stesting.Action) (bool, runtime.Object, error) {
		l := &unstructured.UnstructuredList{Items: []unstructured.Unstructured{*secret("1")}}
		l.SetAPIVersion("v1")
		l.SetKind("SecretList")
		l.SetResourceVersion("10")
		return true, l, nil
	})
	watchers := make(chan *watch.FakeWatcher, 1)
	dyn.PrependWatchReactor("secrets", func(k8stesting.Action) (bool, watch.Interface, error) {
		fw := watch.NewFake()
		watchers <- fw
		return true, fw, nil
	})
	hub := NewHub(context.Background())
	t.Cleanup(hub.CloseAll)
	server, client := wsPair(t)
	// A field selector keeps the watch off the cache.
	cfg := WatchConfig{GVR: secrets, Namespace: "shop", FieldSelector: "metadata.name=db", CoalesceWindow: 20 * time.Millisecond}
	read := startWatcher(t, NewResourceWatcher("rw-secret", server, hub, dyn, []WatchConfig{cfg}, nil), client)

	check := func(what string, payload json.RawMessage) {
		t.Helper()
		if s := string(payload); strings.Contains(s, "aHVudGVyMg") || strings.Contains(s, "admin") || strings.Contains(s, "managedFields") {
			t.Errorf("%s holds what the list leaves out: %s", what, s)
		}
		if !strings.Contains(string(payload), `"password":""`) {
			t.Errorf("%s lost the Secret's keys: %s", what, payload)
		}
	}
	check("snapshot", readMessage(t, read, MessageTypeResourceWatchSnapshot).Payload)
	(<-watchers).Modify(secret("2"))
	check("event", readMessage(t, read, MessageTypeResourceWatch).Payload)
}

// A watch of one object (fieldSelector metadata.name=, as an object's page
// opens) is served from the cache too, and leaves the others out.
func TestResourceWatcher_OneObjectFromTheCache(t *testing.T) {
	t.Parallel()
	cm := func(name string) *corev1.ConfigMap {
		return &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: name, UID: types.UID("uid-" + name), ResourceVersion: "1"}}
	}
	cs := fake.NewClientset(cm("a"), cm("b"))
	clients := &k8s.Clients{Context: "test", Clientset: cs, Config: &rest.Config{Host: "https://test"}}
	hub := NewHub(context.Background())
	t.Cleanup(hub.CloseAll)
	server, client := wsPair(t)
	cfg := WatchConfig{GVR: schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}, Namespace: "shop", FieldSelector: "metadata.name=a", CoalesceWindow: 20 * time.Millisecond}
	// No dynamic client: only the cache can serve this watch.
	read := startWatcher(t, NewResourceWatcher("rw-one", server, hub, nil, []WatchConfig{cfg}, nil).WithCache(k8s.NewListCache(), clients), client)

	var snap WatchSnapshot
	_ = json.Unmarshal(readMessage(t, read, MessageTypeResourceWatchSnapshot).Payload, &snap)
	if len(snap.Items) != 1 {
		t.Fatalf("snapshot = %+v, want only a", snap)
	}
	ctx := context.Background()
	b := cm("b")
	b.Data = map[string]string{"k": "v"}
	_, _ = cs.CoreV1().ConfigMaps("shop").Update(ctx, b, metav1.UpdateOptions{})
	a := cm("a")
	a.Data = map[string]string{"k": "v"}
	_, _ = cs.CoreV1().ConfigMaps("shop").Update(ctx, a, metav1.UpdateOptions{})
	var evt WatchEvent
	_ = json.Unmarshal(readMessage(t, read, MessageTypeResourceWatch).Payload, &evt)
	if evt.Name != "a" || evt.EventType != "MODIFIED" {
		t.Errorf("event = %+v, want a's change and not b's", evt)
	}
}

// A watch the identity may not make is logged once, at info; other
// failures the first three times, as errors.
func TestWatchFailureLog(t *testing.T) {
	t.Parallel()
	forbidden := apierrors.NewForbidden(widgets.GroupResource(), "", errors.New("no"))
	other := errors.New("connection refused")
	for _, tc := range []struct {
		err   error
		n     int
		level zerolog.Level
		logs  bool
	}{
		{forbidden, 1, zerolog.InfoLevel, true},
		{forbidden, 2, zerolog.NoLevel, false},
		{forbidden, 3, zerolog.NoLevel, false},
		{other, 1, zerolog.ErrorLevel, true},
		{other, 3, zerolog.ErrorLevel, true},
		{other, 4, zerolog.NoLevel, false},
	} {
		level, msg := watchFailureLog(tc.err, tc.n)
		if level != tc.level || (msg != "") != tc.logs {
			t.Errorf("%v, failure %d: %v %q", tc.err, tc.n, level, msg)
		}
	}
}
