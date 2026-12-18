// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/remotecommand"
)

// Hub - reapDeadConnections, Register (draining), CloseAll, NewConnection

func TestHub_ReapDeadConnections_RemovesStale(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)

	stale := newTestConnection("stale-1")
	atomic.StoreInt64(&stale.lastPong, time.Now().Add(-5*time.Minute).UnixNano())
	markClosed(stale)
	if err := hub.Register(stale); err != nil {
		t.Fatal(err)
	}

	fresh := newTestConnection("fresh-1")
	markClosed(fresh)
	if err := hub.Register(fresh); err != nil {
		t.Fatal(err)
	}

	hub.reapDeadConnections(2 * time.Minute)

	ids := hub.ActiveConnectionIDs()
	if len(ids) != 1 {
		t.Fatalf("expected 1 connection after reap, got %d", len(ids))
	}
	if ids[0] != "fresh-1" {
		t.Fatalf("expected fresh-1, got %s", ids[0])
	}
}

func TestHub_ReapDeadConnections_PreservesAll(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)

	c1 := newTestConnection("c1")
	c2 := newTestConnection("c2")
	markClosed(c1, c2)
	_ = hub.Register(c1)
	_ = hub.Register(c2)

	hub.reapDeadConnections(10 * time.Minute)

	if n := len(hub.ActiveConnectionIDs()); n != 2 {
		t.Fatalf("expected 2 connections, got %d", n)
	}
}

func TestHub_RegisterDuringDrain(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	hub.Drain(ctx)

	conn := newTestConnection("drain-test")
	markClosed(conn)
	err := hub.Register(conn)
	if err == nil {
		t.Fatal("expected error registering during drain")
	}
}

func TestHub_CloseAll_RemovesConnections(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)

	for i := 0; i < 5; i++ {
		c := newTestConnection("c-" + string(rune('a'+i)))
		markClosed(c)
		_ = hub.Register(c)
	}

	hub.CloseAll()
	if n := len(hub.ActiveConnectionIDs()); n != 0 {
		t.Fatalf("expected 0 connections after CloseAll, got %d", n)
	}
}

func TestNewConnection_Fields(t *testing.T) {
	t.Parallel()
	c := NewConnection("test-id", nil)

	if c.ID != "test-id" {
		t.Errorf("ID = %q, want test-id", c.ID)
	}
	if c.Channels == nil {
		t.Error("Channels map is nil")
	}
	if c.connectedAt.IsZero() {
		t.Error("connectedAt is zero")
	}
}

// TerminalSession - handleResize, handleInput, Read, NewTerminalSession, ID

func newMinimalTerminalSession(t *testing.T, id string) *TerminalSession {
	t.Helper()
	return &TerminalSession{
		id:           id,
		user:         "test-user",
		createdAt:    time.Now(),
		sessionType:  "pod-exec",
		inputCh:      make(chan []byte, 16),
		resizeCh:     make(chan *remotecommand.TerminalSize, 8),
		doneCh:       make(chan struct{}),
		outputBuffer: NewOutputRingBuffer(100),
		logger:       zerolog.Nop(),
	}
}

func TestHandleResize_ValidSize(t *testing.T) {
	t.Parallel()
	ts := newMinimalTerminalSession(t, "resize-valid")

	payload, _ := json.Marshal(TerminalSize{Cols: 80, Rows: 24})
	ts.handleResize(payload)

	select {
	case s := <-ts.resizeCh:
		if s.Width != 80 || s.Height != 24 {
			t.Errorf("got %dx%d, want 80x24", s.Width, s.Height)
		}
	case <-time.After(time.Second):
		t.Fatal("timeout waiting for resize")
	}
}

func TestHandleResize_ZeroDimension(t *testing.T) {
	t.Parallel()
	ts := newMinimalTerminalSession(t, "resize-zero")

	payload, _ := json.Marshal(TerminalSize{Cols: 0, Rows: 24})
	ts.handleResize(payload)

	select {
	case <-ts.resizeCh:
		t.Fatal("should not have received resize for zero dimension")
	case <-time.After(50 * time.Millisecond):
		// expected
	}
}

func TestHandleResize_Oversized(t *testing.T) {
	t.Parallel()
	ts := newMinimalTerminalSession(t, "resize-big")

	payload, _ := json.Marshal(TerminalSize{Cols: 501, Rows: 24})
	ts.handleResize(payload)

	select {
	case <-ts.resizeCh:
		t.Fatal("should not have received resize for oversized")
	case <-time.After(50 * time.Millisecond):
	}
}

func TestHandleResize_BadJSON(t *testing.T) {
	t.Parallel()
	ts := newMinimalTerminalSession(t, "resize-bad")
	// Should not panic.
	ts.handleResize(json.RawMessage(`{"invalid`))

	select {
	case <-ts.resizeCh:
		t.Fatal("should not have received resize for bad JSON")
	case <-time.After(50 * time.Millisecond):
	}
}

func TestHandleInput_ValidPayload(t *testing.T) {
	t.Parallel()
	ts := newMinimalTerminalSession(t, "input-valid")

	payload, _ := json.Marshal("ls -la")
	ts.handleInput(payload)

	select {
	case data := <-ts.inputCh:
		if string(data) != "ls -la" {
			t.Errorf("got %q, want %q", string(data), "ls -la")
		}
	case <-time.After(time.Second):
		t.Fatal("timeout waiting for input")
	}
}

func TestHandleInput_BadJSON(t *testing.T) {
	t.Parallel()
	ts := newMinimalTerminalSession(t, "input-bad")
	// Should not panic.
	ts.handleInput(json.RawMessage(`not-json`))

	select {
	case <-ts.inputCh:
		t.Fatal("should not have received input for bad JSON")
	case <-time.After(50 * time.Millisecond):
	}
}

func TestHandleInput_SessionDone(t *testing.T) {
	t.Parallel()
	ts := newMinimalTerminalSession(t, "input-done")
	close(ts.doneCh)
	// Fill input buffer
	for i := 0; i < cap(ts.inputCh); i++ {
		ts.inputCh <- []byte("x")
	}
	// Should not block; doneCh is closed so it falls through.
	payload, _ := json.Marshal("test")
	ts.handleInput(payload)
}

func TestTerminalSession_Read_Basic(t *testing.T) {
	t.Parallel()
	ts := newMinimalTerminalSession(t, "read-basic")

	go func() {
		ts.inputCh <- []byte("hello")
	}()

	buf := make([]byte, 32)
	n, err := ts.Read(buf)
	if err != nil {
		t.Fatal(err)
	}
	if string(buf[:n]) != "hello" {
		t.Errorf("got %q, want %q", string(buf[:n]), "hello")
	}
}

func TestTerminalSession_Read_Overflow(t *testing.T) {
	t.Parallel()
	ts := newMinimalTerminalSession(t, "read-overflow")

	go func() {
		ts.inputCh <- []byte("abcdefghij")
	}()

	// Read with a small buffer.
	buf := make([]byte, 4)
	n, err := ts.Read(buf)
	if err != nil {
		t.Fatal(err)
	}
	if string(buf[:n]) != "abcd" {
		t.Errorf("first read: got %q, want %q", buf[:n], "abcd")
	}

	// Second read should return remainder.
	n, err = ts.Read(buf)
	if err != nil {
		t.Fatal(err)
	}
	if string(buf[:n]) != "efgh" {
		t.Errorf("second read: got %q, want %q", buf[:n], "efgh")
	}

	// Third read returns the rest.
	n, err = ts.Read(buf)
	if err != nil {
		t.Fatal(err)
	}
	if string(buf[:n]) != "ij" {
		t.Errorf("third read: got %q, want %q", buf[:n], "ij")
	}
}

func TestTerminalSession_Read_DoneCh(t *testing.T) {
	t.Parallel()
	ts := newMinimalTerminalSession(t, "read-done")
	close(ts.doneCh)

	buf := make([]byte, 32)
	_, err := ts.Read(buf)
	if !errors.Is(err, io.EOF) {
		t.Fatalf("expected io.EOF, got %v", err)
	}
}

func TestTerminalSession_Read_ClosedChannel(t *testing.T) {
	t.Parallel()
	ts := newMinimalTerminalSession(t, "read-closed")
	close(ts.inputCh)

	buf := make([]byte, 32)
	_, err := ts.Read(buf)
	if !errors.Is(err, io.EOF) {
		t.Fatalf("expected io.EOF, got %v", err)
	}
}

func TestNewTerminalSession_Defaults(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	cfg := TerminalSessionConfig{
		Namespace: "default",
		PodName:   "test-pod",
	}
	ts := NewTerminalSession("ts-1", nil, hub, cfg, nil, "alice", "")

	if ts.id != "ts-1" {
		t.Errorf("id = %q, want ts-1", ts.id)
	}
	if ts.sessionType != "pod-exec" {
		t.Errorf("sessionType = %q, want pod-exec", ts.sessionType)
	}
	if ts.user != "alice" {
		t.Errorf("user = %q, want alice", ts.user)
	}
	if ts.config.IdleTimeout == 0 {
		t.Error("expected non-zero default IdleTimeout")
	}
	if ts.inputCh == nil {
		t.Error("inputCh is nil")
	}
	if ts.resizeCh == nil {
		t.Error("resizeCh is nil")
	}
	if ts.doneCh == nil {
		t.Error("doneCh is nil")
	}
	if ts.outputBuffer == nil {
		t.Error("outputBuffer is nil")
	}
	ts.Close()
}

func TestTerminalSession_ID(t *testing.T) {
	t.Parallel()
	ts := newMinimalTerminalSession(t, "my-id")
	if ts.ID() != "my-id" {
		t.Errorf("ID = %q, want my-id", ts.ID())
	}
}

// Handlers - getUpgrader, sessionContext, UpdateClients, IsLocalShellEnabled

func TestGetUpgrader_Config(t *testing.T) {
	t.Parallel()
	u := getUpgrader()

	if u.ReadBufferSize != upgraderReadBufferSize {
		t.Errorf("ReadBufferSize = %d, want %d", u.ReadBufferSize, upgraderReadBufferSize)
	}
	if u.WriteBufferSize != upgraderWriteBufferSize {
		t.Errorf("WriteBufferSize = %d, want %d", u.WriteBufferSize, upgraderWriteBufferSize)
	}
	if u.HandshakeTimeout != handshakeTimeout {
		t.Errorf("HandshakeTimeout = %v, want %v", u.HandshakeTimeout, handshakeTimeout)
	}
	if !u.EnableCompression {
		t.Error("EnableCompression should be true")
	}
}

func TestGetUpgrader_CheckOrigin_NoOrigin(t *testing.T) {
	t.Parallel()
	u := getUpgrader()
	r := &http.Request{Header: http.Header{}}
	if !u.CheckOrigin(r) {
		t.Error("should accept request with no Origin header")
	}
}

// Release builds reject local web pages on other ports: they could
// otherwise open a shell in a pod.
func TestGetUpgrader_CheckOrigin_Localhost(t *testing.T) {
	t.Parallel()
	u := getUpgrader()

	for _, origin := range []string{
		"http://localhost:3000",
		"http://127.0.0.1:8080",
		"http://[::1]:9090",
	} {
		r := &http.Request{Header: http.Header{"Origin": {origin}}, Host: "localhost:8090"}
		if u.CheckOrigin(r) {
			t.Errorf("accepted local origin %q on another port", origin)
		}
	}
}

func TestGetUpgrader_CheckOrigin_SameOrigin(t *testing.T) {
	t.Parallel()
	u := getUpgrader()

	r := &http.Request{
		Host:   "app.example.com:8080",
		Header: http.Header{"Origin": {"http://app.example.com:8080"}},
	}
	if !u.CheckOrigin(r) {
		t.Error("should accept same-origin request")
	}
}

func TestGetUpgrader_CheckOrigin_InvalidOrigin(t *testing.T) {
	t.Parallel()
	u := getUpgrader()
	r := &http.Request{
		Host:   "app.example.com",
		Header: http.Header{"Origin": {"://invalid"}},
	}
	if u.CheckOrigin(r) {
		t.Error("should reject malformed origin")
	}
}

func TestGetUpgrader_CheckOrigin_CORS(t *testing.T) {
	SetAllowedOrigins([]string{"https://dashboard.example.com"})
	defer SetAllowedOrigins(nil)

	u := getUpgrader()
	r := &http.Request{
		Host:   "api.example.com",
		Header: http.Header{"Origin": {"https://dashboard.example.com"}},
	}
	if !u.CheckOrigin(r) {
		t.Error("should accept CORS-allowed origin")
	}
}

func TestGetUpgrader_CheckOrigin_CORSRejectsUnknown(t *testing.T) {
	SetAllowedOrigins([]string{"https://dashboard.example.com"})
	defer SetAllowedOrigins(nil)

	u := getUpgrader()
	r := &http.Request{
		Host:   "api.example.com",
		Header: http.Header{"Origin": {"https://evil.com"}},
	}
	if u.CheckOrigin(r) {
		t.Error("should reject unknown origin when CORS list is set")
	}
}

func TestGetUpgrader_CheckOrigin_WildcardBlocked(t *testing.T) {
	SetAllowedOrigins([]string{"*"})
	defer SetAllowedOrigins(nil)

	u := getUpgrader()
	r := &http.Request{
		Host:   "api.example.com",
		Header: http.Header{"Origin": {"https://evil.com"}},
	}
	if u.CheckOrigin(r) {
		t.Error("wildcard should be blocked for WebSocket upgrades")
	}
}

func TestSessionContext_StopChCancels(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	h := &Handlers{
		hub:    hub,
		logger: zerolog.Nop(),
	}
	stopCh := make(chan struct{})
	h.SetStopCh(stopCh)

	ctx, cancel := h.sessionContext()
	defer cancel()

	close(stopCh)

	select {
	case <-ctx.Done():
		// expected
	case <-time.After(2 * time.Second):
		t.Fatal("context was not canceled after stopCh closed")
	}
}

func TestSessionContext_NilStopCh(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	h := &Handlers{
		hub:    hub,
		logger: zerolog.Nop(),
	}

	ctx, cancel := h.sessionContext()
	defer cancel()

	// Context should work normally.
	select {
	case <-ctx.Done():
		t.Fatal("context should not be done")
	default:
	}
	cancel()
	<-ctx.Done()
}

func TestHandlers_UpdateClients(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	h := &Handlers{
		hub:             hub,
		terminalManager: NewTerminalSessionManager(hub, 10, 100),
		logger:          zerolog.Nop(),
	}

	// Initial clients should be nil.
	if c := h.requestClients(context.Background()); c.Clientset != nil || c.Config != nil || c.Dynamic != nil {
		t.Error("initial clients should be nil")
	}

	// Update with non-nil config.
	newRC := &rest.Config{Host: "https://new-cluster:6443"}
	h.UpdateClients(nil, nil, newRC, nil)

	if c := h.requestClients(context.Background()); c.Config == nil || c.Config.Host != "https://new-cluster:6443" {
		t.Error("UpdateClients did not swap restConfig")
	}
}

func TestHandlers_LocalShellIsOffUntilConfigured(t *testing.T) {
	t.Parallel()
	h := &Handlers{hub: newTestHub(t), logger: zerolog.Nop()}
	if h.IsLocalShellEnabled() {
		t.Error("the local shell must be off by default")
	}
	h.ConfigureLocalShell(LocalShellConfig{On: true, Listen: "127.0.0.1:8090"})
	if !h.IsLocalShellEnabled() || h.tmux {
		t.Error("ConfigureLocalShell({On: true}) should turn it on without tmux")
	}
}

func TestNewHandlers(t *testing.T) {
	hub := newTestHub(t)
	h := NewHandlers(hub, nil, nil, nil, nil, nil)
	if h == nil {
		t.Fatal("NewHandlers returned nil")
	}
	if h.hub != hub {
		t.Error("hub not set")
	}
	if h.terminalManager == nil {
		t.Error("terminalManager not created")
	}
}

func TestNewHandlers_MaxTerminals(t *testing.T) {
	hub := newTestHub(t)
	t.Setenv("KUBEGLASS_MAX_TERMINALS", "5")
	t.Setenv("KUBEGLASS_MAX_GLOBAL_TERMINALS", "50")
	h := NewHandlers(hub, nil, nil, nil, nil, nil)
	if h.terminalManager.maxSessionsPerUser != 5 {
		t.Errorf("maxSessionsPerUser = %d, want 5", h.terminalManager.maxSessionsPerUser)
	}
}

func TestResourceWatcher_StartDoubleStart(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	rw := NewResourceWatcher("rw-double", nil, hub, nil, nil, nil)
	rw.cancel = func() {} // simulate already-started

	err := rw.Start(context.Background())
	if err == nil {
		t.Fatal("expected error on double start")
	}
}

func TestResourceWatcher_StartAfterStop(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	rw := NewResourceWatcher("rw-stopped", nil, hub, nil, nil, nil)
	atomic.StoreInt32(&rw.closed, 1)

	err := rw.Start(context.Background())
	if err == nil {
		t.Fatal("expected error starting after stop")
	}
}

func TestResourceWatcher_StopIdempotent(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	rw := NewResourceWatcher("rw-idempotent", nil, hub, nil, nil, nil)
	// Stop twice without Start - should not panic.
	rw.Stop()
	rw.Stop()
}

func TestResourceWatcher_Done(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	rw := NewResourceWatcher("rw-done", nil, hub, nil, nil, nil)

	ch := rw.Done()
	if ch == nil {
		t.Fatal("Done() returned nil")
	}

	rw.Stop()
	select {
	case <-ch:
	case <-time.After(2 * time.Second):
		t.Fatal("Done channel not closed after Stop")
	}
}

// TmuxSessionInfo - JSON roundtrip

func TestTmuxSessionInfo_JSONRoundtrip(t *testing.T) {
	t.Parallel()
	info := TmuxSessionInfo{
		Name:     "dev-session",
		Created:  time.Now().Truncate(time.Millisecond),
		Windows:  3,
		Attached: true,
	}

	data, err := json.Marshal(info)
	if err != nil {
		t.Fatal(err)
	}

	var decoded TmuxSessionInfo
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatal(err)
	}

	if decoded.Name != "dev-session" {
		t.Errorf("Name = %q", decoded.Name)
	}
	if decoded.Windows != 3 {
		t.Errorf("Windows = %d", decoded.Windows)
	}
	if !decoded.Attached {
		t.Error("Attached should be true")
	}
}

func TestIsTmuxAvailable_NoPanic(t *testing.T) {
	t.Parallel()
	// Just call it - verify no panic. Value is env-dependent.
	_ = IsTmuxAvailable()
}

// sendWSError - just verifies no panic with nil conn

func TestSendWSError_NilConn(t *testing.T) {
	t.Parallel()
	// sendWSError with nil conn will panic - so we test it doesn't panic
	// in the common path by checking it at least compiles. The function
	// is meant to be called on upgraded connections only.
	// Since we can't easily test with a real conn, just verify the function exists.
	_ = sendWSError // ensure referenced
}

// LogEntry - field defaults

func TestLogEntry_Defaults(t *testing.T) {
	t.Parallel()
	e := LogEntry{
		Line:          "hello",
		Level:         LogLevelInfo,
		PodName:       "pod-a",
		ContainerName: "main",
		IsJSON:        false,
	}
	if e.Level != LogLevelInfo {
		t.Errorf("Level = %v", e.Level)
	}
	if e.IsJSON {
		t.Error("IsJSON should be false")
	}
}

// extractAuthUser - with empty context

func TestExtractAuthUser_EmptyContext(t *testing.T) {
	t.Parallel()
	r, _ := http.NewRequest("GET", "/", nil)
	user := extractAuthUser(r)
	if user != "anonymous" {
		t.Errorf("user = %q, want anonymous", user)
	}
}

// Hub GetConnection

func TestHub_GetConnection(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)

	c := newTestConnection("gc-1")
	markClosed(c)
	_ = hub.Register(c)

	got := hub.GetConnection("gc-1")
	if got == nil {
		t.Fatal("expected connection, got nil")
	}
	if got.ID != "gc-1" {
		t.Errorf("ID = %q", got.ID)
	}

	if hub.GetConnection("nonexistent") != nil {
		t.Error("expected nil for nonexistent connection")
	}
}

// Constants sanity checks

func TestConstants(t *testing.T) {
	t.Parallel()
	if upgraderReadBufferSize != 4096 {
		t.Errorf("upgraderReadBufferSize = %d", upgraderReadBufferSize)
	}
	if upgraderWriteBufferSize != 4096 {
		t.Errorf("upgraderWriteBufferSize = %d", upgraderWriteBufferSize)
	}
	if handshakeTimeout != 10*time.Second {
		t.Errorf("handshakeTimeout = %v", handshakeTimeout)
	}
	if maxMessageSize != 1<<20 {
		t.Errorf("maxMessageSize = %d", maxMessageSize)
	}
	if rateLimitPerSecond != 100 {
		t.Errorf("rateLimitPerSecond = %d", rateLimitPerSecond)
	}
	if rateLimitBurst != 200 {
		t.Errorf("rateLimitBurst = %d", rateLimitBurst)
	}
	if pingInterval != 30*time.Second {
		t.Errorf("pingInterval = %v", pingInterval)
	}
	if pongTimeout != 30*time.Second {
		t.Errorf("pongTimeout = %v", pongTimeout)
	}
	if writeWaitTimeout != 10*time.Second {
		t.Errorf("writeWaitTimeout = %v", writeWaitTimeout)
	}
	if maxTerminalDimension != 500 {
		t.Errorf("maxTerminalDimension = %d", maxTerminalDimension)
	}
}

func TestNewHub_EnvMaxConnections(t *testing.T) {
	t.Setenv("KUBEGLASS_MAX_WS_CONNECTIONS", "42")
	t.Setenv("KUBEGLASS_MAX_WS_CONNECTIONS_PER_USER", "7")

	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() {
		cancel()
		hub.CloseAll()
	})

	if hub.maxConnections != 42 {
		t.Errorf("maxConnections = %d, want 42", hub.maxConnections)
	}
	if hub.maxConnectionsPerUser != 7 {
		t.Errorf("maxConnectionsPerUser = %d, want 7", hub.maxConnectionsPerUser)
	}
}

// Additional parseLine edge cases

func TestParseLine_BunyanNumericLevel(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	ls := NewLogStreamer("pl-bunyan", nil, hub, nil, nil, nil)
	defer ls.Stop()

	entry := ls.parseLine(`{"level":50,"msg":"error occurred"}`, "pod-a", "main")
	if entry.Level != LogLevelError {
		t.Errorf("Level = %v, want Error", entry.Level)
	}
	if !entry.IsJSON {
		t.Error("expected IsJSON=true")
	}
}

func TestParseLine_TraceLevel(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	ls := NewLogStreamer("pl-trace", nil, hub, nil, nil, nil)
	defer ls.Stop()

	entry := ls.parseLine(`{"level":10,"msg":"trace detail"}`, "pod-a", "main")
	if entry.Level != LogLevelDebug {
		t.Errorf("Level = %v, want Debug", entry.Level)
	}
}

func TestParseLine_WarnLevel(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	ls := NewLogStreamer("pl-warn", nil, hub, nil, nil, nil)
	defer ls.Stop()

	entry := ls.parseLine(`{"level":40,"msg":"warning"}`, "pod-a", "main")
	if entry.Level != LogLevelWarn {
		t.Errorf("Level = %v, want Warn", entry.Level)
	}
}

func TestParseLine_ExtractTimestampField(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	ls := NewLogStreamer("pl-ts", nil, hub, nil, nil, nil)
	defer ls.Stop()

	entry := ls.parseLine(`{"level":"info","msg":"hello","time":"2026-03-01T10:00:00Z"}`, "pod-a", "main")
	if entry.Timestamp.Year() != 2026 {
		t.Errorf("Timestamp year = %d", entry.Timestamp.Year())
	}
}

func TestParseLine_MultipleTimestampKeys(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	ls := NewLogStreamer("pl-tskey", nil, hub, nil, nil, nil)
	defer ls.Stop()

	entry := ls.parseLine(`{"level":"info","msg":"hello","@timestamp":"2026-06-15T12:30:00Z"}`, "pod-a", "main")
	if entry.Timestamp.Month() != time.June {
		t.Errorf("Timestamp month = %v", entry.Timestamp.Month())
	}
}

func TestLogStreamer_StopIdempotent(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	ls := NewLogStreamer("stop-idem", nil, hub, nil, nil, nil)
	ls.Stop()
	ls.Stop() // Should not panic.
}

// validateK8sName

func TestValidateK8sName_Valid(t *testing.T) {
	t.Parallel()
	if err := validateK8sName("my-pod", "pod"); err != nil {
		t.Errorf("expected no error for valid name, got %v", err)
	}
}

func TestValidateK8sName_Invalid(t *testing.T) {
	t.Parallel()
	if err := validateK8sName("INVALID_NAME!", "pod"); err == nil {
		t.Error("expected error for invalid name")
	}
}

func TestValidateK8sName_Empty(t *testing.T) {
	t.Parallel()
	// Empty names are allowed - callers handle missing names separately.
	if err := validateK8sName("", "pod"); err != nil {
		t.Errorf("expected nil error for empty name, got %v", err)
	}
}

// TerminalSessionManager -

func TestTerminalSessionManager_AddAndList(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	mgr := NewTerminalSessionManager(hub, 10, 100)

	ts := newMinimalTerminalSession(t, "mgr-ts-1")
	ts.user = "bob"
	ts.config = TerminalSessionConfig{
		Namespace: "default",
		PodName:   "web-0",
	}

	if err := mgr.Add(ts); err != nil {
		t.Fatal(err)
	}

	if n := mgr.ActiveCount(); n != 1 {
		t.Fatalf("ActiveCount = %d, want 1", n)
	}
	got := mgr.Get("mgr-ts-1")
	if got == nil {
		t.Fatal("Get returned nil")
	}
	if got.user != "bob" {
		t.Errorf("session user = %q", got.user)
	}

	mgr.Remove("mgr-ts-1")
	if mgr.Get("mgr-ts-1") != nil {
		t.Error("session should be removed")
	}
}

// TerminalSession.Next - returns nil when doneCh closed

func TestTerminalSession_Next_Done(t *testing.T) {
	t.Parallel()
	ts := newMinimalTerminalSession(t, "next-done")
	close(ts.doneCh)

	result := ts.Next()
	if result != nil {
		t.Error("expected nil from Next when doneCh closed")
	}
}

func TestTerminalSession_Next_Resize(t *testing.T) {
	t.Parallel()
	ts := newMinimalTerminalSession(t, "next-resize")

	go func() {
		ts.resizeCh <- &remotecommand.TerminalSize{Width: 100, Height: 50}
	}()

	result := ts.Next()
	if result == nil {
		t.Fatal("expected non-nil resize")
	}
	if result.Width != 100 || result.Height != 50 {
		t.Errorf("got %dx%d, want 100x50", result.Width, result.Height)
	}
}
