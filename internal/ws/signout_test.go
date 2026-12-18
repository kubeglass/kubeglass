// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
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

// cookieSessions signs a request in from its "session" cookie, whose value
// names its sign-in session, as internal/login does with a real one.
type cookieSessions struct{}

func (cookieSessions) Authenticate(r *http.Request) (middleware.SessionIdentity, error) {
	c, err := r.Cookie("session")
	if err != nil {
		return middleware.SessionIdentity{}, middleware.ErrSignInRequired
	}
	return middleware.SessionIdentity{User: "jane", Groups: []string{"system:authenticated"}, Session: c.Value}, nil
}

// signedInServer serves the watch socket behind the sign-in middleware of
// token mode, as the server does.
func signedInServer(t *testing.T) (*httptest.Server, *Hub) {
	t.Helper()
	cs := fake.NewClientset(&corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Namespace: "default", Name: "settings", ResourceVersion: "1"}})
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.RegisterTestClusterClient(km, "test-context", cs, nil)
	reg := session.NewRegistry(km, "test-context")

	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })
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
	return srv, hub
}

func dialSignedIn(t *testing.T, srv *httptest.Server, signIn string) *websocket.Conn {
	t.Helper()
	header := http.Header{"Cookie": {"session=" + signIn}}
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/ws/watch?resource=configmaps&namespace=default", header)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

// Signing out left a shell in another tab running: what was typed there
// four seconds later still ran. A sign-in session that ends closes the
// sockets opened with it, with a code the page reads as signed out, and
// leaves other sessions' sockets open.
func TestCloseSignIn_ClosesTheSessionsSocketsOnly(t *testing.T) {
	t.Parallel()
	srv, hub := signedInServer(t)
	mine := dialSignedIn(t, srv, "sess-a")
	theirs := dialSignedIn(t, srv, "sess-b")
	// Each socket is open and its watch has said something (it can't reach
	// a cluster as jane here, which doesn't matter).
	for _, c := range []*websocket.Conn{mine, theirs} {
		_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
		if _, _, err := c.ReadMessage(); err != nil {
			t.Fatalf("read the watch's first message: %v", err)
		}
	}

	if n := hub.CloseSignIn("sess-a", middleware.WSReasonSignedOut); n != 1 {
		t.Errorf("closed %d sockets, want 1", n)
	}
	if code, reason := closeCode(t, mine); code != middleware.WSCloseSignInRequired || reason != middleware.WSReasonSignedOut {
		t.Errorf("close = %d %q, want %d %q", code, reason, middleware.WSCloseSignInRequired, middleware.WSReasonSignedOut)
	}

	// The other session's watch goes on: it still answers a ping.
	_ = theirs.SetReadDeadline(time.Now().Add(3 * time.Second))
	pong := make(chan struct{}, 1)
	theirs.SetPongHandler(func(string) error { pong <- struct{}{}; return nil })
	if err := theirs.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)); err != nil {
		t.Fatalf("ping the other session's socket: %v", err)
	}
	go func() { _, _, _ = theirs.ReadMessage() }()
	select {
	case <-pong:
	case <-time.After(3 * time.Second):
		t.Error("the other session's socket was closed too")
	}
	if hub.CloseSignIn("", middleware.WSReasonSignedOut) != 0 {
		t.Error("a socket without a sign-in session was closed")
	}
}

// A long command in a shell in a tab in the background was ended with its
// sign-in session as idle: the page made no requests while the person
// typed. Typing into a shell is use of the session, told at most every
// touchEvery per connection; a connection without a session tells nothing.
func TestUsed_TellsTheSignInSessionOfInputNowAndThen(t *testing.T) {
	t.Parallel()
	hub := NewHub(t.Context())
	var mu sync.Mutex
	var told []string
	got := func() []string { mu.Lock(); defer mu.Unlock(); return slices.Clone(told) }
	hub.OnUse(func(session string) { mu.Lock(); defer mu.Unlock(); told = append(told, session) })
	shell := NewConnection("shell", nil)
	shell.SignIn = "sess-a"
	for _, c := range []*Connection{shell, NewConnection("plain", nil)} {
		if err := hub.Register(c); err != nil {
			t.Fatalf("Register: %v", err)
		}
	}
	// The connections have no socket to close.
	t.Cleanup(func() { hub.mu.Lock(); clear(hub.connections); hub.mu.Unlock() })

	ts := NewTerminalSession("shell", nil, hub, TerminalSessionConfig{}, nil, "jane", "")
	for range 3 {
		ts.handleInput(json.RawMessage(`"ls\r"`))
	}
	hub.Used("plain")
	hub.Used("gone")
	if g := got(); !slices.Equal(g, []string{"sess-a"}) {
		t.Fatalf("told %v after three keys, want [sess-a] once", g)
	}
	atomic.StoreInt64(&shell.lastTouch, time.Now().Add(-touchEvery).UnixNano())
	hub.Used("shell")
	if g := got(); !slices.Equal(g, []string{"sess-a", "sess-a"}) {
		t.Errorf("told %v once touchEvery had passed, want [sess-a sess-a]", g)
	}
}

// A socket whose request was signed in just before its session ended
// registered after CloseSignIn and stayed open. The hub remembers the
// session for a while and closes such a socket as it closed the others;
// another session's socket opens as before.
func TestCloseSignIn_RefusesASocketThatRegistersJustAfter(t *testing.T) {
	t.Parallel()
	srv, hub := signedInServer(t)
	hub.CloseSignIn("sess-a", middleware.WSReasonSessionEnded)
	late := dialSignedIn(t, srv, "sess-a")
	if code, reason := closeCode(t, late); code != middleware.WSCloseSignInRequired || reason != middleware.WSReasonSessionEnded {
		t.Errorf("close = %d %q, want %d %q", code, reason, middleware.WSCloseSignInRequired, middleware.WSReasonSessionEnded)
	}
	other := dialSignedIn(t, srv, "sess-b")
	_ = other.SetReadDeadline(time.Now().Add(10 * time.Second))
	if _, _, err := other.ReadMessage(); err != nil {
		t.Fatalf("another session's watch: %v", err)
	}

	// After endedSignInTTL the session is forgotten (its requests are refused by then).
	hub.mu.Lock()
	hub.endedSignIns["sess-a"] = endedSignIn{reason: middleware.WSReasonSessionEnded, at: time.Now().Add(-endedSignInTTL)}
	hub.pruneEndedAt = time.Time{}
	hub.mu.Unlock()
	hub.CloseSignIn("sess-c", middleware.WSReasonSignedOut)
	hub.mu.Lock()
	_, kept := hub.endedSignIns["sess-a"]
	hub.mu.Unlock()
	if kept {
		t.Error("a session that ended endedSignInTTL ago is still remembered")
	}
}

// A sweep that ends K sessions calls CloseSignIn K times, and each went
// over every session remembered: about K² work under the hub's lock. It
// drops the old ones once per endedSignInTTL.
func TestCloseSignIn_ForgetsEndedSessionsOncePerTTL(t *testing.T) {
	t.Parallel()
	hub := NewHub(t.Context())
	old := time.Now().Add(-endedSignInTTL)
	hub.CloseSignIn("first", middleware.WSReasonSessionEnded)
	hub.mu.Lock()
	hub.endedSignIns["stale"] = endedSignIn{reason: middleware.WSReasonSessionEnded, at: old}
	hub.mu.Unlock()
	for i := range 100 {
		hub.CloseSignIn(fmt.Sprintf("sess-%d", i), middleware.WSReasonSessionEnded)
	}
	hub.mu.Lock()
	_, kept := hub.endedSignIns["stale"]
	hub.pruneEndedAt = time.Now()
	hub.mu.Unlock()
	if !kept {
		t.Fatal("CloseSignIn went over the ended sessions again within endedSignInTTL")
	}
	hub.CloseSignIn("later", middleware.WSReasonSessionEnded)
	hub.mu.Lock()
	_, kept = hub.endedSignIns["stale"]
	n := len(hub.endedSignIns)
	hub.mu.Unlock()
	if kept || n != 102 {
		t.Errorf("after endedSignInTTL: stale kept %v, %d remembered, want it dropped and 102", kept, n)
	}
}

// The docs said typing into a shell keeps the tab's cluster and namespace,
// but only the sign-in session counted it. Shell input is use of the
// browser session too, with or without a sign-in.
func TestUsed_KeepsTheBrowserSession(t *testing.T) {
	t.Parallel()
	hub := NewHub(t.Context())
	workspace := &session.Session{}
	idle := time.Now().Add(-time.Hour).UnixNano()
	workspace.LastAccessedAt.Store(idle)
	shell := NewConnection("local-shell", nil)
	shell.Workspace = workspace
	if err := hub.Register(shell); err != nil {
		t.Fatalf("Register: %v", err)
	}
	t.Cleanup(func() { hub.mu.Lock(); clear(hub.connections); hub.mu.Unlock() })

	hub.Used("local-shell")
	if workspace.LastAccessedAt.Load() <= idle {
		t.Error("typing into the shell didn't count as use of its browser session")
	}
}

// xterm's own replies (device attributes, cursor and focus reports, color
// queries) arrive as terminal input and counted as typing, so a shell
// nobody used kept its sessions alive while a program asked the terminal.
func TestTyped_LeavesOutTheTerminalsOwnReplies(t *testing.T) {
	t.Parallel()
	for input, want := range map[string]bool{
		"ls\r":                             true,
		"\x1b[A":                           true, // arrow up
		"\x1b[<0;10;5M":                    true, // a mouse click
		"\x1b[200~pasted\x1b[201~":         true,
		"":                                 false,
		"\x1b[?1;2c":                       false, // primary device attributes
		"\x1b[>0;276;0c":                   false, // secondary device attributes
		"\x1b[24;80R":                      false, // cursor position
		"\x1b[0n":                          false, // status
		"\x1b[I":                           false, // focus in
		"\x1b[O\x1b[I":                     false, // focus out, then in
		"\x1b[?2004;1$y":                   false, // a mode report
		"\x1b]11;rgb:0000/0000/0000\x1b\\": false, // background color, ended by ST
		"\x1b]10;rgb:ffff/ffff/ffff\x07":   false, // foreground color, ended by BEL
		"\x1bP1$r0;1m\x1b\\":               false, // DECRQSS
		"\x1b[24;80Rls":                    true,
	} {
		if got := typed(input); got != want {
			t.Errorf("typed(%q) = %v, want %v", input, got, want)
		}
	}

	hub := NewHub(t.Context())
	var told atomic.Int32
	hub.OnUse(func(string) { told.Add(1) })
	shell := NewConnection("shell", nil)
	shell.SignIn = "sess-a"
	if err := hub.Register(shell); err != nil {
		t.Fatalf("Register: %v", err)
	}
	t.Cleanup(func() { hub.mu.Lock(); clear(hub.connections); hub.mu.Unlock() })
	ts := NewTerminalSession("shell", nil, hub, TerminalSessionConfig{}, nil, "jane", "")
	ts.handleInput(json.RawMessage(`"\u001b[?1;2c"`))
	ts.handleInput(json.RawMessage(`"\u001b[I"`))
	if n := told.Load(); n != 0 {
		t.Errorf("the terminal's replies were told as use %d times", n)
	}
	ts.handleInput(json.RawMessage(`"ls\r"`))
	if n := told.Load(); n != 1 {
		t.Errorf("typing was told as use %d times, want 1", n)
	}
}
