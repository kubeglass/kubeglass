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

	"github.com/rs/zerolog"
)

// testHTTPHandlers creates Handlers with a hub and a terminal manager for HTTP tests.
func testHTTPHandlers(t *testing.T) *Handlers {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() {
		cancel()
		hub.CloseAll()
	})
	return &Handlers{
		hub:             hub,
		terminalManager: NewTerminalSessionManager(hub, 10, 100),
		logger:          zerolog.Nop(),
	}
}

func TestHub_ActiveConnectionIDs_Empty(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	hub := NewHub(ctx)
	ids := hub.ActiveConnectionIDs()
	if len(ids) != 0 {
		t.Errorf("expected 0 IDs, got %d", len(ids))
	}
}

func TestTerminalSessionManager_MaxPerUser(t *testing.T) {
	t.Parallel()
	h := testHTTPHandlers(t)
	got := h.terminalManager.maxSessionsPerUser
	if got != 10 {
		t.Errorf("maxSessionsPerUser=%d want=10", got)
	}
}

func TestTerminalSessionManager_CloseAll_Empty(t *testing.T) {
	t.Parallel()
	h := testHTTPHandlers(t)
	h.terminalManager.CloseAll() // should not panic
}

func TestTerminalSessionManager_ActiveCount_Empty(t *testing.T) {
	t.Parallel()
	h := testHTTPHandlers(t)
	if got := h.terminalManager.ActiveCount(); got != 0 {
		t.Errorf("ActiveCount()=%d want=0", got)
	}
}

func TestTerminalSessionManager_Get_Missing(t *testing.T) {
	t.Parallel()
	h := testHTTPHandlers(t)
	if got := h.terminalManager.Get("nope"); got != nil {
		t.Errorf("Get(nope)=%v want=nil", got)
	}
}

func TestLogStreamer_NewStop(t *testing.T) {
	t.Parallel()
	ls := NewLogStreamer("test-id", nil, nil, nil, nil, nil)
	if ls == nil {
		t.Fatal("nil LogStreamer")
	}
	ls.Stop()
}

func TestResourceWatcher_StopBeforeStart(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	hub := NewHub(ctx)
	rw := NewResourceWatcher("test-watcher", nil, hub, nil, nil, nil)
	rw.Stop() // should not panic
}

func TestExtractAuthUser_Anonymous(t *testing.T) {
	t.Parallel()
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	user := extractAuthUser(r)
	if user != "anonymous" {
		t.Errorf("got %q want anonymous", user)
	}
}

func TestMessage_JSON(t *testing.T) {
	t.Parallel()
	msg := &Message{
		Type:    "test",
		Channel: "default:pods",
		Payload: json.RawMessage(`{"key":"value"}`),
	}
	b, err := json.Marshal(msg)
	if err != nil {
		t.Fatal(err)
	}
	var decoded Message
	if err := json.Unmarshal(b, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Type != "test" {
		t.Errorf("Type=%s want=test", decoded.Type)
	}
	if decoded.Channel != "default:pods" {
		t.Errorf("Channel=%s want=default:pods", decoded.Channel)
	}
}

func TestOutputRingBuffer_Overflow_Wrap(t *testing.T) {
	t.Parallel()
	rb := NewOutputRingBuffer(3)
	rb.Push("a")
	rb.Push("b")
	rb.Push("c")
	rb.Push("d") // overwrites "a"
	lines := rb.Lines()
	if len(lines) != 3 {
		t.Fatalf("len=%d want=3", len(lines))
	}
	if lines[0] != "b" || lines[1] != "c" || lines[2] != "d" {
		t.Errorf("got %v want [b c d]", lines)
	}
}

func TestOutputRingBuffer_PushBytes_Multi(t *testing.T) {
	t.Parallel()
	rb := NewOutputRingBuffer(10)
	rb.PushBytes([]byte("line1\nline2\nline3"))
	if rb.Len() < 1 {
		t.Errorf("no lines pushed")
	}
}

func TestOutputRingBuffer_String_Content(t *testing.T) {
	t.Parallel()
	rb := NewOutputRingBuffer(10)
	rb.Push("hello")
	rb.Push("world")
	s := rb.String()
	if !strings.Contains(s, "hello") || !strings.Contains(s, "world") {
		t.Errorf("String()=%q missing content", s)
	}
}

func TestTerminalSize_JSON(t *testing.T) {
	t.Parallel()
	ts := TerminalSize{Cols: 80, Rows: 24}
	b, _ := json.Marshal(ts)
	var decoded TerminalSize
	json.Unmarshal(b, &decoded)
	if decoded.Cols != 80 || decoded.Rows != 24 {
		t.Errorf("got %+v want 80x24", decoded)
	}
}
