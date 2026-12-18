// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/api"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/session"
)

// retiringServer serves the watch socket as signedInServer does, with the
// hub told of retired clients as the server tells it, and a second
// cluster, "other", which a socket names with cluster=other.
func retiringServer(t *testing.T) (*httptest.Server, *k8s.KubeManager) {
	t.Helper()
	cs := fake.NewClientset(&corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: "settings", ResourceVersion: "1"}})
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.RegisterTestClusterClient(km, "test-context", cs, nil)
	if err := k8s.RegisterTestCluster(km, "other", &rest.Config{Host: "https://localhost:6444"}); err != nil {
		t.Fatal(err)
	}
	reg := session.NewRegistry(km, "test-context")

	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })
	km.OnRetired(func(r k8s.RetiredClients) { hub.CloseRetired(r) })
	h := NewHandlers(hub, cs, cs, &rest.Config{Host: "https://localhost:6443"}, nil, km)
	h.SetStopCh(ctx.Done())

	router := http.NewServeMux()
	router.HandleFunc("GET /ws/watch", h.HandleWatch)
	srv := httptest.NewServer(middleware.Chain(router,
		middleware.WithWSRefuser(Refuse),
		middleware.AuthMiddleware(ctx, middleware.AuthConfig{AuthMode: "token", Sessions: cookieSessions{}}),
		session.WebSocketMiddleware(reg),
		api.ClientsMiddleware(km, reg),
		SessionGuard,
	))
	t.Cleanup(srv.Close)
	return srv, km
}

func dialWatch(t *testing.T, srv *httptest.Server, query string) *websocket.Conn {
	t.Helper()
	header := http.Header{"Cookie": {"session=sess-a"}}
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/ws/watch?resource=configmaps&namespace=default"+query, header)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

// baseID is the BaseID of the clients a request as jane gets for cluster.
func baseID(t *testing.T, km *k8s.KubeManager, cluster string) uint64 {
	t.Helper()
	c, err := km.ClientsFor(cluster, "jane", []string{"system:authenticated"})
	if err != nil {
		t.Fatal(err)
	}
	return c.BaseID()
}

// A watch, log stream or shell on clients whose context left the
// kubeconfig, or whose entry changed, went on with them: with credentials
// removed from the kubeconfig, or retrying an address the cluster had
// left. Their sockets close with a reason the page knows, and sockets on
// other clients stay open.
func TestCloseRetired_ClosesTheSocketsOfRetiredClients(t *testing.T) {
	t.Parallel()
	srv, km := retiringServer(t)
	mine := dialWatch(t, srv, "")
	other := dialWatch(t, srv, "&cluster=other")
	for _, c := range []*websocket.Conn{mine, other} {
		_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
		if _, _, err := c.ReadMessage(); err != nil {
			t.Fatalf("read the watch's first message: %v", err)
		}
	}

	k8s.RetireForTest(km, k8s.RetiredClients{ID: baseID(t, km, ""), Context: "test-context", Removed: true})
	code, reason := closeCode(t, mine)
	if code != 4404 || reason != `context_not_found: cluster "test-context" is not in the kubeconfig` {
		t.Errorf("close = %d %q, want 4404 and context_not_found", code, reason)
	}

	// The other cluster's watch goes on: it still answers a ping.
	pong := make(chan struct{}, 1)
	other.SetPongHandler(func(string) error { pong <- struct{}{}; return nil })
	if err := other.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)); err != nil {
		t.Fatalf("ping the other cluster's socket: %v", err)
	}
	go func() { _, _, _ = other.ReadMessage() }()
	select {
	case <-pong:
	case <-time.After(3 * time.Second):
		t.Error("the other cluster's socket was closed too")
	}
}

// Clients built again for a changed entry close their sockets with 1012,
// after which the page connects again, to the new clients.
func TestCloseRetired_ChangedEntry(t *testing.T) {
	t.Parallel()
	srv, km := retiringServer(t)
	conn := dialWatch(t, srv, "&cluster=other")
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	if _, _, err := conn.ReadMessage(); err != nil {
		t.Fatalf("read the watch's first message: %v", err)
	}
	k8s.RetireForTest(km, k8s.RetiredClients{ID: baseID(t, km, "other"), Context: "other"})
	if code, reason := closeCode(t, conn); code != CloseKubeconfigChanged || !strings.HasPrefix(reason, "kubeconfig_changed: ") {
		t.Errorf("close = %d %q, want %d and kubeconfig_changed", code, reason, CloseKubeconfigChanged)
	}
}

// A socket that took its clients just before they were retired registered
// after the hub closed the others, and stayed open on them. It closes as
// they did.
func TestRegister_ClosesASocketWhoseClientsWereRetiredAsItOpened(t *testing.T) {
	t.Parallel()
	srv, km := retiringServer(t)
	k8s.RetireForTest(km, k8s.RetiredClients{ID: baseID(t, km, "other"), Context: "other", Removed: true})
	late := dialWatch(t, srv, "&cluster=other")
	if code, _ := closeCode(t, late); code != 4404 {
		t.Errorf("close code %d, want 4404", code)
	}
}

// A close reason holds 123 bytes; a long context name is cut, in whole
// characters.
func TestRetiredClose_FitsAFrame(t *testing.T) {
	t.Parallel()
	_, reason := RetiredClose(k8s.RetiredClients{Context: strings.Repeat("本番", 40), Removed: true})
	if len(reason) > maxCloseReason || !strings.HasPrefix(reason, "context_not_found: ") || !utf8Valid(reason) {
		t.Errorf("reason %q (%d bytes), want context_not_found within %d bytes of UTF-8", reason, len(reason), maxCloseReason)
	}
}

func utf8Valid(s string) bool { return strings.ToValidUTF8(s, "�") == s }

// hubSocket opens a WebSocket whose server side is registered with hub as
// a connection on clients id, a shell's when shell is set, and returns the
// client side.
func hubSocket(t *testing.T, hub *Hub, name string, id uint64, shell bool) *websocket.Conn {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := getUpgrader().Upgrade(w, r, nil)
		if err != nil {
			return
		}
		c := NewConnection(name, conn)
		c.Clients, c.Shell = id, shell
		if err := hub.Register(c); err != nil {
			t.Error(err)
		}
	}))
	t.Cleanup(srv.Close)
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

// A shell ended whenever its context's entry in the kubeconfig changed, as
// when `oc login` wrote a second token while the first still worked: the
// running process, its environment and working directory went. A shell
// keeps its connection then, as a port forward does: the old one goes on,
// or ends by itself if the cluster moved. Watches and log streams close
// with 1012 and open again on the new clients; a removed context ends all.
func TestCloseRetired_KeepsShellsOpenOnAChangedEntry(t *testing.T) {
	t.Parallel()
	hub := NewHub(t.Context())
	t.Cleanup(hub.CloseAll)
	shell := hubSocket(t, hub, "shell", 7, true)
	watch := hubSocket(t, hub, "watch", 7, false)
	deadline := time.Now().Add(5 * time.Second)
	for hub.ConnectionCount() < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}

	if n := hub.CloseRetired(k8s.RetiredClients{ID: 7, Context: "colima"}); n != 1 {
		t.Errorf("closed %d sockets for a changed entry, want the watch only", n)
	}
	if code, _ := closeCode(t, watch); code != CloseKubeconfigChanged {
		t.Errorf("the watch closed with %d, want %d", code, CloseKubeconfigChanged)
	}
	// The watch has closed, and the shell is still open.
	if c := hub.GetConnection("shell"); c == nil || c.IsClosed() {
		t.Fatal("the shell was closed for a changed entry")
	}

	if n := hub.CloseRetired(k8s.RetiredClients{ID: 7, Context: "colima", Removed: true}); n != 1 {
		t.Errorf("closed %d sockets for a removed context, want the shell", n)
	}
	if code, _ := closeCode(t, shell); code != 4404 {
		t.Errorf("the shell closed with %d for a removed context, want 4404", code)
	}
}

// A shell kept open on a changed entry still had the old clients' ID, which
// no registry held any more, so when its context was removed later the
// shell went on with the removed credentials. A removal ends every socket
// on the context, whichever of its clients it uses.
func TestCloseRetired_ARemovalEndsShellsKeptOnOlderClients(t *testing.T) {
	t.Parallel()
	hub := NewHub(t.Context())
	t.Cleanup(hub.CloseAll)
	shell := hubSocket(t, hub, "shell", 7, true)
	other := hubSocket(t, hub, "other", 8, true)
	deadline := time.Now().Add(5 * time.Second)
	for hub.ConnectionCount() < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	hub.GetConnection("shell").Context = "rv"
	hub.GetConnection("other").Context = "colima"

	hub.CloseRetired(k8s.RetiredClients{ID: 7, Context: "rv"}) // a new token: the shell stays
	if n := hub.CloseRetired(k8s.RetiredClients{ID: 9, Context: "rv", Removed: true}); n != 1 {
		t.Errorf("closed %d sockets when rv was removed, want its shell", n)
	}
	if code, _ := closeCode(t, shell); code != 4404 {
		t.Errorf("rv's shell closed with %d, want 4404", code)
	}
	if c := hub.GetConnection("other"); c == nil || c.IsClosed() {
		t.Error("another context's shell was closed")
	}
	_ = other
}

// A removal of a context the registry no longer had clients for comes with
// no clients ID: it ends the sockets on that context by name, and none
// that use no clients.
func TestCloseRetired_ARemovalWithoutClientsEndsTheContextsSockets(t *testing.T) {
	t.Parallel()
	hub := NewHub(t.Context())
	t.Cleanup(hub.CloseAll)
	shell := hubSocket(t, hub, "shell", 7, true)
	_ = hubSocket(t, hub, "local", 0, true) // a local shell: no clients, no context
	deadline := time.Now().Add(5 * time.Second)
	for hub.ConnectionCount() < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	hub.GetConnection("shell").Context = "rv"
	if n := hub.CloseRetired(k8s.RetiredClients{Context: "rv", Removed: true}); n != 1 {
		t.Errorf("closed %d sockets, want rv's shell only", n)
	}
	if code, _ := closeCode(t, shell); code != 4404 {
		t.Errorf("rv's shell closed with %d, want 4404", code)
	}
	if c := hub.GetConnection("local"); c == nil || c.IsClosed() {
		t.Error("a socket on no clients was closed")
	}
}
