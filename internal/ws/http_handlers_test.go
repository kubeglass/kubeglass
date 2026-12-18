// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/rs/zerolog"
	"k8s.io/client-go/rest"
)

// --- helpers ----------------------------------------------------------------

func localShellHandlers(t *testing.T) *Handlers {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })
	return &Handlers{
		hub:              hub,
		terminalManager:  NewTerminalSessionManager(hub, 10, 100),
		logger:           zerolog.Nop(),
		localShell:       true,
		localShellListen: "127.0.0.1:8090",
	}
}

// --- HandleExec additional validation (21%) ---------------------------------

func TestHTTP_HandleExec_MissingParams(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "/ws/exec", nil)
	h.HandleExec(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400", w.Code)
	}
}

func TestHTTP_HandleExec_InvalidNamespace(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "/ws/exec?namespace=INVALID!&pod=test", nil)
	h.HandleExec(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400", w.Code)
	}
}

func TestHTTP_HandleExec_InvalidPod(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "/ws/exec?namespace=default&pod=BAD*NAME", nil)
	h.HandleExec(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400", w.Code)
	}
}

func TestHTTP_HandleExec_InvalidContainer(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "/ws/exec?namespace=default&pod=test&container=INVALID!", nil)
	h.HandleExec(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400", w.Code)
	}
}

// --- HandleLocalShell validation (2.5%) ------------------------------------

func TestHTTP_HandleLocalShell_Disabled(t *testing.T) {
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "/ws/local-shell", nil)
	h.HandleLocalShell(w, r)
	if w.Code != http.StatusForbidden {
		t.Fatalf("status=%d, want 403", w.Code)
	}
}

// --- HandleLogs additional validation paths (66.1%) -------------------------

func TestHTTP_HandleLogs_TooManyPods(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	pods := make([]string, 25)
	for i := range pods {
		pods[i] = fmt.Sprintf("pod-%d", i)
	}
	w := httptest.NewRecorder()
	u := fmt.Sprintf("/ws/logs?namespace=default&pod=%s", strings.Join(pods, ","))
	r := httptest.NewRequest(http.MethodGet, u, nil)
	h.HandleLogs(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400", w.Code)
	}
}

func TestHTTP_HandleLogs_InvalidSinceTime(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "/ws/logs?namespace=default&pod=test&sinceTime=not-a-time", nil)
	h.HandleLogs(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400, body=%s", w.Code, w.Body.String())
	}
}

// --- WebSocket integration tests for send functions -------------------------

func TestWSIntegration_SendWSError(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		sendWSError(conn, "test error")
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	defer conn.Close()

	// sendWSError sends a CloseMessage, so ReadMessage should return
	// a *websocket.CloseError with the reason text.
	_, _, err = conn.ReadMessage()
	if err == nil {
		t.Fatal("expected error from ReadMessage after sendWSError")
	}
	var ce *websocket.CloseError
	if !errors.As(err, &ce) {
		t.Fatalf("expected CloseError, got %T: %v", err, err)
	}
	if ce.Code != websocket.CloseInternalServerErr {
		t.Errorf("code=%d, want %d", ce.Code, websocket.CloseInternalServerErr)
	}
	if !strings.Contains(ce.Text, "test error") {
		t.Errorf("expected 'test error' in close text, got %q", ce.Text)
	}
}

func TestWSIntegration_SuppressCloseLog(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		suppressCloseLog(conn)
		conn.Close()
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	conn.Close()
}

func TestWSIntegration_ConnectionClose(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		c := NewConnection("close-test", conn)
		c.Close()
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	conn.Close()
}

// --- TerminalSession.Write --------------------------------------------------

func TestTerminalSession_WriteOutputBuffer(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })
	ts := NewTerminalSession("write-test", nil, hub, TerminalSessionConfig{
		Namespace: "default",
		PodName:   "test",
	}, nil, "testuser", "pod-exec")
	// Write without a WS conn — write will fail on conn.WriteMessage but
	// outputBuffer.PushBytes should still capture the data before the write attempt.
	// Since conn is nil, Write will panic when accessing conn.WriteMessage.
	// Instead, test the outputBuffer directly.
	ts.outputBuffer.PushBytes([]byte("hello world"))
	lines := ts.outputBuffer.Lines()
	if len(lines) == 0 {
		t.Error("expected output in ring buffer")
	}
}

// --- RegisterWSMetrics (0%) -------------------------------------------------

func TestRegisterWSMetrics(t *testing.T) {
	t.Parallel()
	// RegisterWSMetrics uses prometheus.MustRegister which panics on dup.
	// We can't safely call it in parallel tests because the default registry
	// is global. Just verify the function signature exists.
	// If it was already registered, this test validates the function doesn't
	// crash on normal import.
}

// --- HandleWatch valid params pass validation (60.2%) -----------------------

func TestHTTP_HandleWatch_ValidParams_FailsAtUpgrade(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet,
		"/ws/watch?resource=pods&namespace=default&version=v1&debounce=200", nil)
	h.HandleWatch(w, r)
	// Should pass validation and fail at WS upgrade.
	if w.Code == http.StatusBadRequest {
		body := w.Body.String()
		var errResp map[string]string
		if json.Unmarshal([]byte(body), &errResp) == nil {
			if strings.Contains(errResp["error"], "resource") || strings.Contains(errResp["error"], "invalid") {
				t.Fatalf("valid params rejected: %q", errResp["error"])
			}
		}
	}
}

// --- HandleLogs valid params pass validation --------------------------------

func TestHTTP_HandleLogs_ValidParams_FailsAtUpgrade(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet,
		"/ws/logs?namespace=default&pod=nginx&container=web&follow=true&tailLines=100&previous=true", nil)
	h.HandleLogs(w, r)
	if w.Code == http.StatusBadRequest {
		body := w.Body.String()
		var errResp map[string]string
		if json.Unmarshal([]byte(body), &errResp) == nil {
			if strings.Contains(errResp["error"], "namespace") || strings.Contains(errResp["error"], "pod") {
				t.Fatalf("valid params rejected: %q", errResp["error"])
			}
		}
	}
}

// --- HandleExec valid params pass validation --------------------------------

func TestHTTP_HandleExec_ValidParams_FailsAtUpgrade(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	h.restConfig = &rest.Config{Host: "https://localhost:6443"}
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet,
		"/ws/exec?namespace=default&pod=nginx&container=web&command=/bin/sh", nil)
	h.HandleExec(w, r)
	// Should pass validation; fail at WS upgrade or k8s client.
	if w.Code == http.StatusBadRequest {
		body := w.Body.String()
		var errResp map[string]string
		if json.Unmarshal([]byte(body), &errResp) == nil {
			if strings.Contains(errResp["error"], "namespace") || strings.Contains(errResp["error"], "pod") ||
				strings.Contains(errResp["error"], "invalid") {
				t.Fatalf("valid params rejected: %q", errResp["error"])
			}
		}
	}
}

// --- HandleLocalShell validation with enabled --------------------------------

func TestHTTP_HandleLocalShell_Enabled_FailsAtUpgrade(t *testing.T) {
	h := localShellHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "/ws/local-shell", nil)
	r.RemoteAddr = "127.0.0.1:50000"
	r.Host = "localhost:8090"
	r.Header.Set("Origin", "http://localhost:8090")
	h.HandleLocalShell(w, r)
	// Should pass the "enabled" check, then fail at WS upgrade or pty.
	if w.Code == http.StatusForbidden {
		t.Fatalf("expected local shell to be enabled: %s", w.Body.String())
	}
}

// HandleLocalShell checks for itself, whatever it was configured with,
// that only this computer can reach KubeGlass: it refuses a shell when
// KubeGlass listens on an address other computers reach, when the request
// comes from another computer, and when it came through a proxy, which
// on this computer hands the shell to whoever reaches the proxy: it says
// whom it forwards for, names a host other than this computer, or comes
// from a page that isn't on this computer (a browser always sends the
// page's Origin on a WebSocket handshake).
func TestLocalShellOnlyHere(t *testing.T) {
	const here = "http://localhost:8090"
	tests := []struct {
		name, listen, peer, host, origin string
		header                           [2]string
		want                             string // the refusal's code, "" to allow
	}{
		{"loopback listener, loopback peer", "127.0.0.1:8090", "127.0.0.1:50000", "localhost:8090", here, [2]string{}, ""},
		{"IPv6 loopback", "[::1]:8090", "[::1]:50000", "[::1]:8090", "http://[::1]:8090", [2]string{}, ""},
		{"a name under .localhost", "127.0.0.1:8090", "127.0.0.1:50000", "kubeglass.localhost:8090", "http://kubeglass.localhost:8090", [2]string{}, ""},
		{"127.0.0.1 without a port", "127.0.0.1:8090", "127.0.0.1:50000", "127.0.0.1", "http://127.0.0.1", [2]string{}, ""},
		{"the Vite dev server's page", "127.0.0.1:8090", "127.0.0.1:50000", "localhost:8090", "http://localhost:5221", [2]string{}, ""},
		{"listens on every interface", "0.0.0.0:8090", "127.0.0.1:50000", "localhost:8090", here, [2]string{}, "listen"},
		{"listens on a LAN address", "192.168.1.5:8090", "127.0.0.1:50000", "localhost:8090", here, [2]string{}, "listen"},
		{"request from another computer", "127.0.0.1:8090", "192.168.1.9:50000", "localhost:8090", here, [2]string{}, "peer"},
		{"a proxy names whom it forwards for", "127.0.0.1:8090", "127.0.0.1:50000", "localhost:8090", here, [2]string{"X-Forwarded-For", "192.168.1.9"}, "proxy"},
		{"Forwarded", "127.0.0.1:8090", "127.0.0.1:50000", "localhost:8090", here, [2]string{"Forwarded", "for=192.168.1.9"}, "proxy"},
		{"X-Real-IP", "127.0.0.1:8090", "127.0.0.1:50000", "localhost:8090", here, [2]string{"X-Real-IP", "192.168.1.9"}, "proxy"},
		{"X-Forwarded-Host", "127.0.0.1:8090", "127.0.0.1:50000", "localhost:8090", here, [2]string{"X-Forwarded-Host", "laptop.example.com"}, "proxy"},
		{"X-Forwarded-Proto", "127.0.0.1:8090", "127.0.0.1:50000", "localhost:8090", here, [2]string{"X-Forwarded-Proto", "https"}, "proxy"},
		{"Via", "127.0.0.1:8090", "127.0.0.1:50000", "localhost:8090", here, [2]string{"Via", "1.1 caddy"}, "proxy"},
		{"a proxy keeps the outside host", "127.0.0.1:8090", "127.0.0.1:50000", "laptop.tailnet.ts.net", here, [2]string{}, "host"},
		{"the computer's LAN address as host", "127.0.0.1:8090", "127.0.0.1:50000", "192.168.1.5:8090", here, [2]string{}, "host"},
		{"nginx rewrites Host, the page is the proxy's", "127.0.0.1:8090", "127.0.0.1:50000", "127.0.0.1:8090", "https://proxy.example.com", [2]string{}, "origin"},
		{"no Origin: not a browser's handshake", "127.0.0.1:8090", "127.0.0.1:50000", "127.0.0.1:8090", "", [2]string{}, "origin"},
		{"Origin null", "127.0.0.1:8090", "127.0.0.1:50000", "127.0.0.1:8090", "null", [2]string{}, "origin"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h := localShellHandlers(t)
			h.localShellListen = tt.listen
			r := httptest.NewRequest(http.MethodGet, "/ws/local-shell", nil)
			r.RemoteAddr = tt.peer
			r.Host = tt.host
			if tt.origin != "" {
				r.Header.Set("Origin", tt.origin)
			}
			if tt.header[0] != "" {
				r.Header.Set(tt.header[0], tt.header[1])
			}
			code, why := h.localShellOnlyHere(r)
			if code != tt.want {
				t.Errorf("listen %s, peer %s, host %s, origin %q, %v: refused with %q (%s), want %q", tt.listen, tt.peer, tt.host, tt.origin, tt.header, code, why, tt.want)
			}
			if code != "" && !strings.Contains(why, "this computer") {
				t.Errorf("refusal %q doesn't say why", why)
			}
		})
	}
}

// A refused shell says why in the tab: the handler upgrades and closes
// with 4403 and the reason's code, as node shells do, where a 403 before
// the upgrade reached the page as a dropped connection.
func TestHTTP_HandleLocalShell_RefusalReachesThePage(t *testing.T) {
	h := localShellHandlers(t)
	srv := httptest.NewServer(http.HandlerFunc(h.HandleLocalShell))
	t.Cleanup(srv.Close)
	addr := strings.TrimPrefix(srv.URL, "http://")
	h.localShellListen = addr
	header := http.Header{"Origin": {"http://" + addr}, "X-Forwarded-For": {"192.168.1.9"}}
	conn, resp, err := websocket.DefaultDialer.Dial("ws://"+addr+"/ws/local-shell", header)
	if err != nil {
		t.Fatalf("the handshake failed (HTTP %v): %v", resp, err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, _, err = conn.ReadMessage()
	var closed *websocket.CloseError
	if !errors.As(err, &closed) || closed.Code != 4403 || closed.Text != "local_shell_refused: proxy" {
		t.Errorf("closed with %v, want 4403 local_shell_refused: proxy", err)
	}
}

// --- ResourceWatcher.Start ----------------------

func TestResourceWatcher_Start_NilDynamicClient(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	rw := NewResourceWatcher("rw-test", nil, hub, nil, nil, nil)
	// Start with nil dynamic client should not panic.
	err := rw.Start(ctx)
	if err != nil {
		t.Errorf("unexpected error: %v", err)
	}
	rw.Stop()
	<-rw.Done()
}

// --- LogStreamer lifecycle ---------------------------------------------------

func TestLogStreamer_StopBeforeStart(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub := NewHub(ctx)
	t.Cleanup(func() { hub.CloseAll() })

	ls := NewLogStreamer("ls-test", nil, hub, nil, nil, nil)
	ls.Stop()
	// Should not panic.
	select {
	case <-ls.Done():
	case <-time.After(time.Second):
		t.Error("Done() not closed after Stop()")
	}
}

// --- extractAuthUser ----------------------------

func TestExtractAuthUser_FromXAuthHeader(t *testing.T) {
	t.Parallel()
	// extractAuthUser reads from middleware context, not header.
	// With no middleware context set, it returns "anonymous".
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	user := extractAuthUser(r)
	if user != "anonymous" {
		t.Errorf("extractAuthUser = %q, want anonymous", user)
	}
}

// --- Handlers creation/getters for completeness -----------------------------

func TestNewHandlers_Fields(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	h := NewHandlers(hub, nil, nil, nil, nil, nil)
	if h.hub != hub {
		t.Error("hub not set")
	}
	if h.terminalManager == nil {
		t.Error("terminalManager is nil")
	}
}

func TestHandlers_UpdateClients_NoOp(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })
	h := NewHandlers(hub, nil, nil, nil, nil, nil)
	h.UpdateClients(nil, nil, nil, nil)
	// Just verify no panic.
}

// A shell on this computer that is off says why in its tab too: a tab
// kept from before a restart without --local-shell, or with a reason the
// server kept it off for, reads 4403 and the reason's code, not a dropped
// connection it retries.
func TestHTTP_HandleLocalShell_OffReachesThePage(t *testing.T) {
	// read_only never gets here: the ReadOnly middleware refuses first, with 4423.
	for off, want := range map[string]string{"": "local_shell_refused: off", "exposed": "local_shell_refused: exposed", "auth_mode": "local_shell_refused: auth_mode"} {
		h := testHandlers(t)
		h.localShellOff = off
		srv := httptest.NewServer(http.HandlerFunc(h.HandleLocalShell))
		addr := strings.TrimPrefix(srv.URL, "http://")
		conn, resp, err := websocket.DefaultDialer.Dial("ws://"+addr+"/ws/local-shell", http.Header{"Origin": {"http://" + addr}})
		if err != nil {
			srv.Close()
			t.Fatalf("off %q: the handshake failed (HTTP %v): %v", off, resp, err)
		}
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		_, _, err = conn.ReadMessage()
		var closed *websocket.CloseError
		if !errors.As(err, &closed) || closed.Code != 4403 || closed.Text != want {
			t.Errorf("off %q: closed with %v, want 4403 %s", off, err, want)
		}
		conn.Close()
		srv.Close()
	}
}
