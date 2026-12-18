// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rs/zerolog"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// helpers

// newTestHub returns a Hub scoped to the test with automatic cleanup.
func newTestHub(t *testing.T) *Hub {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() {
		cancel()
		hub.CloseAll()
	})
	return hub
}

// newTestConnection returns a Connection with nil websocket.Conn (safe for
// channel operations - only nil-unsafe for actual WebSocket writes).
func newTestConnection(id string) *Connection {
	return &Connection{
		ID:          id,
		Channels:    make(map[string]bool),
		lastPong:    time.Now().UnixNano(),
		connectedAt: time.Now(),
		logger:      zerolog.Nop(),
	}
}

// markClosed pre-marks connections as closed so hub.CloseAll() won't try
// to write close frames to nil websocket.Conn during test cleanup.
func markClosed(conns ...*Connection) {
	for _, c := range conns {
		atomic.StoreInt32(&c.closed, 1)
	}
}

// Hub - Register / Unregister / Metrics

func TestHub_RegisterAndUnregister(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)

	conn := newTestConnection("conn-1")
	t.Cleanup(func() { markClosed(conn) })
	if err := hub.Register(conn); err != nil {
		t.Fatalf("Register: %v", err)
	}
	if hub.ConnectionCount() != 1 {
		t.Fatalf("count = %d, want 1", hub.ConnectionCount())
	}
	if hub.GetConnection("conn-1") == nil {
		t.Fatal("GetConnection returned nil for registered conn")
	}

	// Mark closed before Unregister to prevent Close() from writing to nil Conn.
	markClosed(conn)
	hub.Unregister("conn-1")
	if hub.ConnectionCount() != 0 {
		t.Fatalf("count = %d, want 0 after unregister", hub.ConnectionCount())
	}
	if hub.GetConnection("conn-1") != nil {
		t.Fatal("GetConnection returned non-nil for unregistered conn")
	}
}

func TestHub_UnregisterIdempotent(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)

	// Unregistering a non-existent connection should be a no-op.
	hub.Unregister("does-not-exist")
	if hub.ConnectionCount() != 0 {
		t.Fatal("expected 0 connections")
	}
}

func TestHub_RegisterReplacesExisting(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)

	conn1 := newTestConnection("dup-id")
	conn2 := newTestConnection("dup-id")
	t.Cleanup(func() { markClosed(conn1, conn2) })

	if err := hub.Register(conn1); err != nil {
		t.Fatalf("Register conn1: %v", err)
	}
	// Mark conn1 closed before replacement to avoid nil Conn panic.
	markClosed(conn1)
	// Registering again with the same ID replaces the old connection.
	if err := hub.Register(conn2); err != nil {
		t.Fatalf("Register conn2: %v", err)
	}
	if hub.ConnectionCount() != 1 {
		t.Fatalf("count = %d, want 1", hub.ConnectionCount())
	}
}

func TestHub_RegisterMaxConnections(t *testing.T) {
	t.Setenv("KUBEGLASS_MAX_WS_CONNECTIONS", "2")

	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() {
		cancel()
		hub.CloseAll()
	})

	c1 := newTestConnection("c1")
	c2 := newTestConnection("c2")
	c3 := newTestConnection("c3")
	t.Cleanup(func() { markClosed(c1, c2, c3) })

	if err := hub.Register(c1); err != nil {
		t.Fatalf("c1: %v", err)
	}
	if err := hub.Register(c2); err != nil {
		t.Fatalf("c2: %v", err)
	}
	// Third connection should be rejected.
	if err := hub.Register(c3); err == nil {
		t.Fatal("expected error for exceeding max connections")
	}
}

func TestHub_RegisterPerUserLimit(t *testing.T) {
	t.Setenv("KUBEGLASS_MAX_WS_CONNECTIONS_PER_USER", "1")

	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() {
		cancel()
		hub.CloseAll()
	})

	c1 := newTestConnection("u1-c1")
	c1.UserID = "alice"
	c2 := newTestConnection("u1-c2")
	c2.UserID = "alice"
	c3 := newTestConnection("u2-c1")
	c3.UserID = "bob"
	t.Cleanup(func() { markClosed(c1, c2, c3) })

	if err := hub.Register(c1); err != nil {
		t.Fatalf("c1: %v", err)
	}
	// Second connection for alice should be rejected.
	if err := hub.Register(c2); err == nil {
		t.Fatal("expected per-user limit error for alice")
	}
	// Bob should be fine.
	if err := hub.Register(c3); err != nil {
		t.Fatalf("c3: %v", err)
	}
}

// An application's page keeps eleven lists live and streams its logs, a
// socket each; with a few such tabs open, the default limit still lets
// the logs in.
func TestHub_DefaultPerUserLimitFitsAFewApplicationPages(t *testing.T) {
	hub := NewHub(t.Context())
	t.Cleanup(hub.CloseAll)
	var conns []*Connection
	t.Cleanup(func() { markClosed(conns...) })
	for i := range 4 * 12 {
		c := newTestConnection(fmt.Sprintf("tab-%d", i))
		c.UserID = "alice"
		conns = append(conns, c)
		if err := hub.Register(c); err != nil {
			t.Fatalf("connection %d: %v", i+1, err)
		}
	}
}

func TestHub_Metrics(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)

	c := newTestConnection("m1")
	t.Cleanup(func() { markClosed(c) })
	_ = hub.Register(c)
	hub.RecordMessageReceived()

	m := hub.Metrics()
	if m.ActiveConnections != 1 {
		t.Errorf("ActiveConnections = %d, want 1", m.ActiveConnections)
	}
	if m.TotalConnections != 1 {
		t.Errorf("TotalConnections = %d, want 1", m.TotalConnections)
	}
	if m.MessagesReceived != 1 {
		t.Errorf("MessagesReceived = %d, want 1", m.MessagesReceived)
	}
}

func TestHub_ConnectionsByChannel(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)

	c1 := newTestConnection("ch1")
	c1.SubscribeChannel("logs")
	c2 := newTestConnection("ch2")
	c2.SubscribeChannel("watch")
	t.Cleanup(func() { markClosed(c1, c2) })

	_ = hub.Register(c1)
	_ = hub.Register(c2)

	got := hub.ConnectionsByChannel("logs")
	if len(got) != 1 || got[0].ID != "ch1" {
		t.Errorf("ConnectionsByChannel(logs) = %v, want [ch1]", got)
	}
}

func TestHub_Drain(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)

	c := newTestConnection("drain1")
	_ = hub.Register(c)

	// Mark closed before Drain to avoid nil Conn panic when sending close frames.
	markClosed(c)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	hub.Drain(ctx)

	// After drain, new registrations should fail.
	c2 := newTestConnection("drain2")
	if err := hub.Register(c2); err == nil {
		t.Fatal("expected error registering after drain")
	}
}

// Connection - pong, close, IsClosed

func TestConnection_PongAndClose(t *testing.T) {
	t.Parallel()
	c := newTestConnection("pong1")

	before := c.LastPong()
	time.Sleep(2 * time.Millisecond)
	c.RecordPong()
	after := c.LastPong()

	if !after.After(before) {
		t.Errorf("LastPong did not advance: before=%v, after=%v", before, after)
	}

	if c.IsClosed() {
		t.Fatal("expected not closed")
	}
	// Close with nil Conn panics - only test the atomic flag.
	atomic.StoreInt32(&c.closed, 1)
	if !c.IsClosed() {
		t.Fatal("expected closed")
	}
}

// TerminalSessionManager

func TestTerminalSessionManager_AddRemoveGet(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	mgr := NewTerminalSessionManager(hub, 5, 100)

	ts := &TerminalSession{
		id:          "ts-1",
		user:        "alice",
		createdAt:   time.Now(),
		sessionType: "pod-exec",
		config:      TerminalSessionConfig{Namespace: "default", PodName: "web-0"},
		doneCh:      make(chan struct{}),
	}

	if err := mgr.Add(ts); err != nil {
		t.Fatalf("Add: %v", err)
	}
	if mgr.ActiveCount() != 1 {
		t.Fatalf("ActiveCount = %d, want 1", mgr.ActiveCount())
	}
	if mgr.Get("ts-1") == nil {
		t.Fatal("Get returned nil")
	}
	if mgr.Get("no-such") != nil {
		t.Fatal("Get returned non-nil for unknown ID")
	}

	mgr.Remove("ts-1")
	if mgr.ActiveCount() != 0 {
		t.Fatalf("ActiveCount = %d, want 0", mgr.ActiveCount())
	}
}

func TestTerminalSessionManager_PerUserLimit(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	mgr := NewTerminalSessionManager(hub, 1, 100)

	ts1 := &TerminalSession{id: "a1", user: "alice", doneCh: make(chan struct{})}
	ts2 := &TerminalSession{id: "a2", user: "alice", doneCh: make(chan struct{})}
	ts3 := &TerminalSession{id: "b1", user: "bob", doneCh: make(chan struct{})}

	if err := mgr.Add(ts1); err != nil {
		t.Fatalf("ts1: %v", err)
	}
	if err := mgr.Add(ts2); err == nil {
		t.Fatal("expected per-user limit error for alice")
	}
	// Bob should be fine.
	if err := mgr.Add(ts3); err != nil {
		t.Fatalf("ts3: %v", err)
	}
}

func TestTerminalSessionManager_GlobalLimit(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	mgr := NewTerminalSessionManager(hub, 0, 2)

	ts1 := &TerminalSession{id: "g1", user: "a", doneCh: make(chan struct{})}
	ts2 := &TerminalSession{id: "g2", user: "b", doneCh: make(chan struct{})}
	ts3 := &TerminalSession{id: "g3", user: "c", doneCh: make(chan struct{})}

	_ = mgr.Add(ts1)
	_ = mgr.Add(ts2)
	if err := mgr.Add(ts3); err == nil {
		t.Fatal("expected global limit error")
	}
}

func TestTerminalSessionManager_CloseAll(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	mgr := NewTerminalSessionManager(hub, 5, 100)

	_ = mgr.Add(&TerminalSession{id: "ca1", user: "a", doneCh: make(chan struct{})})
	_ = mgr.Add(&TerminalSession{id: "ca2", user: "b", doneCh: make(chan struct{})})

	mgr.CloseAll()
	if mgr.ActiveCount() != 0 {
		t.Fatal("expected 0 after CloseAll")
	}
}

func TestTerminalSessionManager_MaxSessionsPerUser(t *testing.T) {
	t.Parallel()
	hub := newTestHub(t)
	mgr := NewTerminalSessionManager(hub, 7, 100)

	if mgr.maxSessionsPerUser != 7 {
		t.Fatalf("maxSessionsPerUser = %d, want 7", mgr.maxSessionsPerUser)
	}
}

// isStaleVersion

func TestIsGoneError(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name string
		err  error
		want bool
	}{
		{"nil", nil, false},
		{"generic", fmt.Errorf("something"), false},
		{
			"gone",
			&apierrors.StatusError{ErrStatus: metav1.Status{
				Reason: metav1.StatusReasonGone,
				Code:   410,
			}},
			true,
		},
		{"expired resource version", apierrors.NewResourceExpired("too old resource version"), true},
		{
			"not found",
			&apierrors.StatusError{ErrStatus: metav1.Status{
				Reason: metav1.StatusReasonNotFound,
				Code:   404,
			}},
			false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := isStaleVersion(tc.err); got != tc.want {
				t.Errorf("isStaleVersion(%v) = %v, want %v", tc.err, got, tc.want)
			}
		})
	}
}

// buildMinimalShellEnv - uses os.Getenv, so cannot be t.Parallel

func TestBuildMinimalShellEnv_BaseVars(t *testing.T) {
	env := buildMinimalShellEnv("/bin/bash", "")
	lookup := make(map[string]string, len(env))
	for _, e := range env {
		parts := strings.SplitN(e, "=", 2)
		if len(parts) == 2 {
			lookup[parts[0]] = parts[1]
		}
	}

	if lookup["TERM"] != "xterm-256color" {
		t.Errorf("TERM = %q", lookup["TERM"])
	}
	if lookup["COLORTERM"] != "truecolor" {
		t.Errorf("COLORTERM = %q", lookup["COLORTERM"])
	}
	if lookup["SHELL"] != "/bin/bash" {
		t.Errorf("SHELL = %q", lookup["SHELL"])
	}
	if lookup["CLICOLOR"] != "1" {
		t.Errorf("CLICOLOR = %q", lookup["CLICOLOR"])
	}
	if lookup["FORCE_COLOR"] != "1" {
		t.Errorf("FORCE_COLOR = %q", lookup["FORCE_COLOR"])
	}
}

func TestBuildMinimalShellEnv_ZshWithInitDir(t *testing.T) {
	env := buildMinimalShellEnv("/bin/zsh", "/tmp/init")
	lookup := make(map[string]string, len(env))
	for _, e := range env {
		parts := strings.SplitN(e, "=", 2)
		if len(parts) == 2 {
			lookup[parts[0]] = parts[1]
		}
	}

	if lookup["ZDOTDIR"] != "/tmp/init/zsh" {
		t.Errorf("ZDOTDIR = %q, want /tmp/init/zsh", lookup["ZDOTDIR"])
	}
}

func TestBuildMinimalShellEnv_ShWithInitDir(t *testing.T) {
	env := buildMinimalShellEnv("/bin/sh", "/tmp/init")
	lookup := make(map[string]string, len(env))
	for _, e := range env {
		parts := strings.SplitN(e, "=", 2)
		if len(parts) == 2 {
			lookup[parts[0]] = parts[1]
		}
	}

	if lookup["ENV"] != "/tmp/init/shell-init.sh" {
		t.Errorf("ENV = %q, want /tmp/init/shell-init.sh", lookup["ENV"])
	}
}

func TestBuildMinimalShellEnv_ForwardsSafeVars(t *testing.T) {
	t.Setenv("KUBECONFIG", "/home/user/.kube/config")
	t.Setenv("EDITOR", "vim")

	env := buildMinimalShellEnv("/bin/bash", "")
	lookup := make(map[string]string, len(env))
	for _, e := range env {
		parts := strings.SplitN(e, "=", 2)
		if len(parts) == 2 {
			lookup[parts[0]] = parts[1]
		}
	}

	if lookup["KUBECONFIG"] != "/home/user/.kube/config" {
		t.Errorf("KUBECONFIG = %q", lookup["KUBECONFIG"])
	}
	if lookup["EDITOR"] != "vim" {
		t.Errorf("EDITOR = %q", lookup["EDITOR"])
	}
}

// parseLine - LogStreamer method with pure logic

func newTestLogStreamer() *LogStreamer {
	return &LogStreamer{
		logger: zerolog.Nop(),
	}
}

func TestParseLine_PlainText(t *testing.T) {
	t.Parallel()
	ls := newTestLogStreamer()

	entry := ls.parseLine("hello world", "pod-1", "container-1")
	if entry.Line != "hello world" {
		t.Errorf("Line = %q", entry.Line)
	}
	if entry.PodName != "pod-1" || entry.ContainerName != "container-1" {
		t.Errorf("names: pod=%q container=%q", entry.PodName, entry.ContainerName)
	}
	if entry.IsJSON {
		t.Error("expected IsJSON=false for plain text")
	}
	if entry.Level != LogLevelUnknown {
		t.Errorf("Level = %q, want unknown", entry.Level)
	}
}

func TestParseLine_WithK8sTimestamp(t *testing.T) {
	t.Parallel()
	ls := newTestLogStreamer()

	line := "2026-03-01T10:30:00.123456789Z hello world"
	entry := ls.parseLine(line, "pod-1", "main")

	if entry.Timestamp.Year() != 2026 {
		t.Errorf("Timestamp.Year = %d, want 2026", entry.Timestamp.Year())
	}
	if entry.Timestamp.Nanosecond() != 123456789 {
		t.Errorf("Timestamp.Nanosecond = %d, want 123456789", entry.Timestamp.Nanosecond())
	}
}

func TestParseLine_JSONStructured(t *testing.T) {
	t.Parallel()
	ls := newTestLogStreamer()

	line := `{"level":"error","msg":"connection failed","time":"2026-03-01T10:30:00Z"}`
	entry := ls.parseLine(line, "pod-1", "app")

	if !entry.IsJSON {
		t.Fatal("expected IsJSON=true")
	}
	if entry.Level != LogLevelError {
		t.Errorf("Level = %q, want error", entry.Level)
	}
	if entry.Structured == nil {
		t.Fatal("Structured should not be nil")
	}
}

func TestParseLine_JSONWithK8sTimestampPrefix(t *testing.T) {
	t.Parallel()
	ls := newTestLogStreamer()

	line := `2026-03-01T10:30:00.000000000Z {"level":"warn","msg":"slow query"}`
	entry := ls.parseLine(line, "pod-1", "db")

	if !entry.IsJSON {
		t.Fatal("expected IsJSON=true")
	}
	if entry.Level != LogLevelWarn {
		t.Errorf("Level = %q, want warn", entry.Level)
	}
	if entry.Timestamp.Year() != 2026 {
		t.Errorf("Timestamp year = %d", entry.Timestamp.Year())
	}
}

func TestParseLine_UnstructuredWithLevel(t *testing.T) {
	t.Parallel()
	ls := newTestLogStreamer()

	tests := []struct {
		line string
		want LogLevel
	}{
		{"[ERROR] something broke", LogLevelError},
		{"2026-01-01 WARNING: disk almost full", LogLevelWarn},
		{"INFO: server started on port 8080", LogLevelInfo},
		{"DEBUG loading config from /etc/app", LogLevelDebug},
	}

	for _, tc := range tests {
		t.Run(tc.line, func(t *testing.T) {
			t.Parallel()
			entry := ls.parseLine(tc.line, "pod", "ctr")
			if entry.Level != tc.want {
				t.Errorf("Level = %q, want %q", entry.Level, tc.want)
			}
		})
	}
}

func TestParseLine_EmptyLine(t *testing.T) {
	t.Parallel()
	ls := newTestLogStreamer()

	entry := ls.parseLine("", "pod", "ctr")
	if entry.Line != "" {
		t.Errorf("Line = %q", entry.Line)
	}
	if entry.Level != LogLevelUnknown {
		t.Errorf("Level = %q", entry.Level)
	}
}

func TestParseLine_InvalidJSON(t *testing.T) {
	t.Parallel()
	ls := newTestLogStreamer()

	// Starts with { but is not valid JSON - should fall back to heuristic.
	entry := ls.parseLine("{not-valid-json", "pod", "ctr")
	if entry.IsJSON {
		t.Error("expected IsJSON=false for invalid JSON")
	}
}
