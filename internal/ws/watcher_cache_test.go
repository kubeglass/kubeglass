// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

func TestCoalescer(t *testing.T) {
	t.Parallel()
	ev := func(typ, name, rv string) WatchEvent {
		return WatchEvent{EventType: typ, Resource: "pods", Namespace: "shop", Name: name, ResourceVersion: rv}
	}
	var c coalescer
	for _, e := range []WatchEvent{
		ev("MODIFIED", "a", "1"), ev("MODIFIED", "a", "2"), // latest state wins
		ev("ADDED", "b", "3"), ev("MODIFIED", "b", "4"), // still new to the browser
		ev("ADDED", "c", "5"), ev("DELETED", "c", "6"), // never seen
		ev("DELETED", "d", "7"), ev("ADDED", "d", "8"), // recreated
		ev("MODIFIED", "e", "9"), ev("DELETED", "e", "10"),
	} {
		c.add(e)
	}
	var got []string
	for _, e := range c.drain() {
		got = append(got, e.EventType+" "+e.Name+"@"+e.ResourceVersion)
	}
	want := "MODIFIED a@2,ADDED b@4,MODIFIED d@8,DELETED e@10"
	if strings.Join(got, ",") != want {
		t.Errorf("coalesced = %v, want %s", got, want)
	}
	if c.len() != 0 || len(c.drain()) != 0 {
		t.Error("drain didn't reset")
	}
}

// wsPair returns the two ends of a WebSocket connection.
func wsPair(t *testing.T) (server, client *websocket.Conn) {
	t.Helper()
	conns := make(chan *websocket.Conn, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		conns <- c
	}))
	t.Cleanup(srv.Close)
	client, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	server = <-conns
	t.Cleanup(func() { _ = client.Close(); _ = server.Close() })
	return server, client
}

// A watch of a built-in type is served from the shared informer: one
// snapshot of what exists, then the changes, with no watch of its own.
func TestResourceWatcher_ServesFromCache(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(&corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-1", UID: "uid-web-1"},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}}},
		Status:     corev1.PodStatus{Phase: corev1.PodPending},
	})
	clients := &k8s.Clients{Context: "test", Clientset: cs, Config: &rest.Config{Host: "https://test"}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub := NewHub(ctx)
	t.Cleanup(hub.CloseAll)
	server, client := wsPair(t)

	cfg := WatchConfig{GVR: schema.GroupVersionResource{Version: "v1", Resource: "pods"}, Namespace: "shop", CoalesceWindow: 20 * time.Millisecond}
	rw := NewResourceWatcher("rw-cache", server, hub, nil, []WatchConfig{cfg}, nil).WithCache(k8s.NewListCache(), clients)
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
	m := read()
	if m.Type != MessageTypeResourceWatchSnapshot {
		t.Fatalf("first message = %s, want a snapshot", m.Type)
	}
	var snap WatchSnapshot
	_ = json.Unmarshal(m.Payload, &snap)
	if len(snap.Items) != 1 || snap.Namespace != "shop" {
		t.Errorf("snapshot = %+v, want web-1", snap)
	}
	// The cache's objects get their kind back.
	if item, _ := snap.Items[0].(map[string]any); item["kind"] != "Pod" || item["apiVersion"] != "v1" {
		t.Errorf("snapshot item = %v, want kind Pod", item)
	}
	// Each item comes with its status summary.
	if s := snap.Summaries["uid-web-1"]; s.State != "Pending" || s.Tone != "progress" || s.Ready != "0/1" {
		t.Errorf("snapshot summary = %+v, want a pending pod", s)
	}

	_, _ = cs.CoreV1().Pods("shop").Create(ctx, &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-2"},
		Status:     corev1.PodStatus{Phase: corev1.PodSucceeded},
	}, metav1.CreateOptions{})
	m = read()
	var evt WatchEvent
	_ = json.Unmarshal(m.Payload, &evt)
	if m.Type != MessageTypeResourceWatch || evt.EventType != "ADDED" || evt.Name != "web-2" {
		t.Errorf("event = %s %+v, want ADDED web-2", m.Type, evt)
	}
	if obj, _ := evt.Object.(map[string]any); obj["kind"] != "Pod" {
		t.Errorf("event object = %v, want kind Pod", obj)
	}
	if evt.Summary.State != "Succeeded" || evt.Summary.Tone != "neutral" {
		t.Errorf("event summary = %+v, want a completed pod", evt.Summary)
	}
}
