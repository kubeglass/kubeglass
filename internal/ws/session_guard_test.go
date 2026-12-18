// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/api"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/session"
)

// wsServer serves the WebSocket routes behind the middleware the server
// puts in front of them, in "local" auth mode, with two clusters: the
// default test-context holds the ConfigMap only-in-a, other-context holds
// only-in-b.
func wsServer(t *testing.T, readOnly bool) (*httptest.Server, *session.Registry) {
	t.Helper()
	cm := func(name string) *corev1.ConfigMap {
		return &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: name, UID: types.UID("uid-" + name), ResourceVersion: "1"}}
	}
	a, b := fake.NewClientset(cm("only-in-a")), fake.NewClientset(cm("only-in-b"))
	km := k8s.NewTestKubeManager(a, nil)
	k8s.RegisterTestClusterClient(km, "test-context", a, nil)
	k8s.RegisterTestClusterClient(km, "other-context", b, nil)
	reg := session.NewRegistry(km, "test-context")

	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })
	h := NewHandlers(hub, a, a, &rest.Config{Host: "https://localhost:6443"}, nil, km)
	h.SetStopCh(ctx.Done())

	router := http.NewServeMux()
	router.HandleFunc("GET /ws/watch", h.HandleWatch)
	router.HandleFunc("GET /ws/exec", h.HandleExec)
	local := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := context.WithValue(r.Context(), middleware.ContextKeyUserID, "local-user")
			ctx = context.WithValue(ctx, middleware.ContextKeyUserGroups, []string{"system:masters"})
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
	srv := httptest.NewServer(middleware.Chain(router,
		middleware.WithWSRefuser(Refuse),
		local,
		middleware.ReadOnly(readOnly),
		session.WebSocketMiddleware(reg),
		api.ClientsMiddleware(km, reg),
		SessionGuard,
	))
	t.Cleanup(srv.Close)
	return srv, reg
}

func dialGuarded(t *testing.T, srv *httptest.Server, target string) *websocket.Conn {
	t.Helper()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+target, nil)
	if err != nil {
		t.Fatalf("dial %s: %v", target, err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

// snapshotNames reads the watch's first message, a snapshot, and returns
// the names in it.
func snapshotNames(t *testing.T, conn *websocket.Conn) []string {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	var m Message
	if err := conn.ReadJSON(&m); err != nil {
		t.Fatal(err)
	}
	if m.Type != MessageTypeResourceWatchSnapshot {
		t.Fatalf("first message = %s, want a snapshot", m.Type)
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
	return names
}

// closeCode reads until the server closes the connection and returns the
// close code and reason.
func closeCode(t *testing.T, conn *websocket.Conn) (int, string) {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	for {
		_, _, err := conn.ReadMessage()
		var ce *websocket.CloseError
		if errors.As(err, &ce) {
			return ce.Code, ce.Text
		}
		if err != nil {
			t.Fatalf("read: %v, want a close frame", err)
		}
	}
}

// A watch opened after the tab switched cluster lists the new cluster: the
// URL names the tab's session, which a socket can't send as a header.
func TestWatch_FollowsTheTabsSession(t *testing.T) {
	t.Parallel()
	srv, reg := wsServer(t, false)
	if _, err := reg.GetOrCreateSession("tab-1", "local-user", []string{"system:masters"}); err != nil {
		t.Fatal(err)
	}
	if _, err := reg.SwitchContext("tab-1", "other-context"); err != nil {
		t.Fatal(err)
	}

	got := snapshotNames(t, dialGuarded(t, srv, "/ws/watch?resource=configmaps&namespace=default&sid=tab-1&ctx=other-context"))
	if strings.Join(got, ",") != "only-in-b" {
		t.Errorf("watch after the switch lists %v, want the other cluster's only-in-b", got)
	}
	// Without the session ID a socket gets a session of its own, on the
	// default cluster: what every socket did before.
	if got := snapshotNames(t, dialGuarded(t, srv, "/ws/watch?resource=configmaps&namespace=default")); strings.Join(got, ",") != "only-in-a" {
		t.Errorf("watch without a session lists %v, want only-in-a", got)
	}
}

// A socket for one cluster on a session that is on another is refused with
// a close code the UI shows, naming the session's cluster.
func TestWatch_RefusesAnotherClustersSocket(t *testing.T) {
	t.Parallel()
	srv, reg := wsServer(t, false)
	if _, err := reg.GetOrCreateSession("tab-1", "local-user", []string{"system:masters"}); err != nil {
		t.Fatal(err)
	}
	if _, err := reg.SwitchContext("tab-1", "other-context"); err != nil {
		t.Fatal(err)
	}

	code, reason := closeCode(t, dialGuarded(t, srv, "/ws/watch?resource=configmaps&sid=tab-1&ctx=test-context"))
	if code != CloseContextMismatch || reason != "context_mismatch: other-context" {
		t.Errorf("close = %d %q, want %d naming other-context", code, reason, CloseContextMismatch)
	}
}

// A shell on a cluster marked read-only is refused over the socket too,
// with a code the UI shows; watching the same cluster still works.
func TestExec_RefusedOnAReadOnlyCluster(t *testing.T) {
	t.Parallel()
	srv, _ := wsServer(t, false)
	code, reason := closeCode(t, dialGuarded(t, srv, "/ws/exec?namespace=default&pod=web&ro=1"))
	if code != middleware.WSCloseReadOnly || !strings.Contains(reason, "read-only") {
		t.Errorf("exec on a read-only cluster: close = %d %q, want %d", code, reason, middleware.WSCloseReadOnly)
	}
	if got := snapshotNames(t, dialGuarded(t, srv, "/ws/watch?resource=configmaps&namespace=default&ro=1")); len(got) != 1 {
		t.Errorf("watch on a read-only cluster lists %v, want only-in-a", got)
	}
}

// A list that shows several clusters watches each one on its own socket,
// named with ?cluster=, while the tab's session stays on its cluster: the
// socket isn't refused for that, and it watches the cluster it names.
func TestWatch_OfANamedCluster(t *testing.T) {
	t.Parallel()
	srv, reg := wsServer(t, false)
	if _, err := reg.GetOrCreateSession("tab-1", "local-user", []string{"system:masters"}); err != nil {
		t.Fatal(err)
	}

	got := snapshotNames(t, dialGuarded(t, srv, "/ws/watch?resource=configmaps&namespace=default&sid=tab-1&ctx=test-context&cluster=other-context"))
	if strings.Join(got, ",") != "only-in-b" {
		t.Errorf("watch of other-context lists %v, want only-in-b", got)
	}
	if sc, ok := reg.GetSession("tab-1"); !ok || sc.Context() != "test-context" {
		t.Errorf("the session is on %v, want it to stay on test-context", sc)
	}

	// The tab still has to show its session's cluster.
	code, reason := closeCode(t, dialGuarded(t, srv, "/ws/watch?resource=configmaps&namespace=default&sid=tab-1&ctx=other-context&cluster=other-context"))
	if code != CloseContextMismatch || reason != "context_mismatch: test-context" {
		t.Errorf("close = %d %q, want %d naming test-context", code, reason, CloseContextMismatch)
	}
}

// A cluster name too long for a close frame's reason isn't cut, which
// would leave the tab following a cluster that doesn't exist: the reason
// is the code alone, and the UI asks over HTTP.
func TestContextMismatchReason_NameTooLongForAFrame(t *testing.T) {
	t.Parallel()
	fits := strings.Repeat("a", maxCloseReason-len("context_mismatch: "))
	for _, tc := range []struct{ have, want string }{
		{"prod", "context_mismatch: prod"},
		{" prod", "context_mismatch:  prod"},
		{fits, "context_mismatch: " + fits},
		{fits + "a", "context_mismatch"},
		{strings.Repeat("本", 40), "context_mismatch"},
	} {
		if got := contextMismatchReason(tc.have); got != tc.want {
			t.Errorf("contextMismatchReason(%q) = %q, want %q", tc.have, got, tc.want)
		}
	}
}
