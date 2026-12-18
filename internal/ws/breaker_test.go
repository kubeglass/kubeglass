// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/api"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/session"
)

// The circuit breaker follows the health check of the cluster KubeGlass
// started on (test-context). A watch of another cluster doesn't wait for
// it to close; one of that cluster does.
func TestWatch_OnlyTheStartupClusterWaitsForItsBreaker(t *testing.T) {
	t.Parallel()
	kinds := map[schema.GroupVersionResource]string{widgets: "WidgetList"}
	inA, inB := widget("in-a", "True"), widget("in-b", "True")
	csA, csB := fake.NewClientset(), fake.NewClientset()
	dynA := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), kinds, &inA)
	dynB := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), kinds, &inB)
	km := k8s.NewTestKubeManager(csA, dynA)
	k8s.RegisterTestClusterClient(km, "test-context", csA, dynA)
	k8s.RegisterTestClusterClient(km, "other-context", csB, dynB)
	reg := session.NewRegistry(km, "test-context")
	for _, sid := range []string{"tab-a", "tab-b"} {
		if _, err := reg.GetOrCreateSession(sid, "local-user", nil); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := reg.SwitchContext("tab-b", "other-context"); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })
	h := NewHandlers(hub, csA, csA, &rest.Config{Host: "https://localhost:6443"}, dynA, km)
	h.SetStopCh(ctx.Done())
	router := http.NewServeMux()
	router.HandleFunc("GET /ws/watch", h.HandleWatch)
	local := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), middleware.ContextKeyUserID, "local-user")))
		})
	}
	srv := httptest.NewServer(middleware.Chain(router, middleware.WithWSRefuser(Refuse), local,
		session.WebSocketMiddleware(reg), api.ClientsMiddleware(km, reg), SessionGuard))
	t.Cleanup(srv.Close)

	watch := func(sid, cluster string) *websocket.Conn {
		c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+
			"/ws/watch?group=example.com&version=v1&resource=widgets&namespace=shop&sid="+sid+"&ctx="+cluster, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		return c
	}
	// messages reads c's messages as "type names" (a read that times out
	// ends a gorilla connection, so it reads without a deadline).
	messages := func(c *websocket.Conn) <-chan string {
		out := make(chan string, 1)
		go func() {
			defer close(out)
			for {
				var m Message
				if err := c.ReadJSON(&m); err != nil {
					return
				}
				var snap struct {
					Items []struct {
						Metadata struct{ Name string } `json:"metadata"`
					} `json:"items"`
				}
				_ = json.Unmarshal(m.Payload, &snap)
				var names []string
				for _, it := range snap.Items {
					names = append(names, it.Metadata.Name)
				}
				out <- m.Type + " " + strings.Join(names, ",")
			}
		}()
		return out
	}
	first := func(msgs <-chan string, wait time.Duration) (string, error) {
		select {
		case m, ok := <-msgs:
			if !ok {
				return "", errors.New("the socket closed")
			}
			return m, nil
		case <-time.After(wait):
			return "", errors.New("nothing came")
		}
	}

	cb := km.CircuitBreaker()
	for range 10 {
		cb.RecordFailure() // test-context's health check fails, again and again
	}
	if cb.IsHealthy() {
		t.Fatal("the breaker should be open")
	}
	if msg, err := first(messages(watch("tab-b", "other-context")), time.Second); err != nil || msg != MessageTypeResourceWatchSnapshot+" in-b" {
		t.Fatalf("other-context's watch while test-context's breaker is open: %q, %v; want its snapshot within 1s", msg, err)
	}
	startup := messages(watch("tab-a", "test-context"))
	if msg, err := first(startup, 300*time.Millisecond); err == nil {
		t.Fatalf("test-context's watch sent %q while its breaker is open", msg)
	}
	cb.RecordSuccess()
	if msg, err := first(startup, 5*time.Second); err != nil || msg != MessageTypeResourceWatchSnapshot+" in-a" {
		t.Fatalf("test-context's watch once its breaker closed: %q, %v", msg, err)
	}
}

// A followed log whose stream broke while its cluster doesn't answer says
// so, and goes on once the cluster does.
func TestLogStream_SaysItWaitsForTheCluster(t *testing.T) {
	t.Parallel()
	var up atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !up.Load() {
			http.Error(w, "connection refused", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "text/plain")
		bw := bufio.NewWriter(w)
		fmt.Fprintf(bw, "%s back\n", time.Now().UTC().Format(time.RFC3339Nano))
		_ = bw.Flush()
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	t.Cleanup(srv.Close)
	cs, err := kubernetes.NewForConfig(&rest.Config{Host: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	cb := k8s.NewCircuitBreaker()
	for cb.IsHealthy() {
		cb.RecordFailure()
	}

	hub := NewHub(context.Background())
	t.Cleanup(hub.CloseAll)
	server, client := wsPair(t)
	ls := NewLogStreamer("logs-test", server, hub, cs, []LogStreamConfig{{Namespace: "shop", PodName: "web", Follow: true}}, cb)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); ls.Stop() })
	ls.Start(ctx)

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
	var note struct{ Pod, Code string }
	_ = json.Unmarshal(m.Payload, &note)
	if m.Type != MessageTypeError || note.Code != logNoteClusterDown || note.Pod != "web" {
		t.Fatalf("first message = %s %s, want a %s note for web", m.Type, m.Payload, logNoteClusterDown)
	}
	up.Store(true)
	cb.RecordSuccess()
	if m := read(); m.Type != MessageTypeError || !strings.Contains(string(m.Payload), logNoteClusterBack) {
		t.Fatalf("after the cluster answered: %s %s, want the note taken back", m.Type, m.Payload)
	}
	if m := read(); m.Type != MessageTypeLogStream || !strings.Contains(string(m.Payload), `"line":"back"`) {
		t.Fatalf("after the cluster answered: %s %s", m.Type, m.Payload)
	}
}

// Once the stream is open again, the note that it waits for its cluster
// is taken back, also for a pod that writes nothing.
func TestLogStream_SaysWhenTheClusterAnswersAgain(t *testing.T) {
	t.Parallel()
	var up atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !up.Load() {
			http.Error(w, "connection refused", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush() // a quiet pod: the stream opens, no line comes
		<-r.Context().Done()
	}))
	t.Cleanup(srv.Close)
	cs, err := kubernetes.NewForConfig(&rest.Config{Host: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	cb := k8s.NewCircuitBreaker()
	for cb.IsHealthy() {
		cb.RecordFailure()
	}

	hub := NewHub(context.Background())
	t.Cleanup(hub.CloseAll)
	server, client := wsPair(t)
	ls := NewLogStreamer("logs-test", server, hub, cs, []LogStreamConfig{{Namespace: "shop", PodName: "web", ContainerName: "app", Follow: true}}, cb)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); ls.Stop() })
	ls.Start(ctx)

	note := func() (string, string) {
		t.Helper()
		_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
		var m Message
		if err := client.ReadJSON(&m); err != nil {
			t.Fatal(err)
		}
		var n struct{ Pod, Container, Code string }
		_ = json.Unmarshal(m.Payload, &n)
		if m.Type != MessageTypeError || n.Pod != "web" || n.Container != "app" {
			t.Fatalf("got %s %s, want a note for web's app", m.Type, m.Payload)
		}
		return n.Code, string(m.Payload)
	}
	if code, payload := note(); code != logNoteClusterDown {
		t.Fatalf("first note %s, want %s", payload, logNoteClusterDown)
	}
	up.Store(true)
	cb.RecordSuccess()
	if code, payload := note(); code != logNoteClusterBack {
		t.Fatalf("after the cluster answered: %s, want %s", payload, logNoteClusterBack)
	}
}
