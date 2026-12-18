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

	"github.com/rs/zerolog"
	"k8s.io/client-go/tools/remotecommand"
)

// -- ResourceWatcher debounce tests --

func newBoostTestWatcher() *ResourceWatcher {
	return &ResourceWatcher{
		id:     "test-watcher",
		logger: zerolog.Nop(),
		doneCh: make(chan struct{}),
	}
}

func TestResourceWatcher_Stop_Idempotent(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	rw := newBoostTestWatcher()
	rw.cancel = cancel
	_ = ctx
	rw.Stop()
	rw.Stop()
	select {
	case <-rw.Done():
	default:
		t.Error("Done() should be closed after Stop")
	}
}

// -- HandleExec validation (unique tests) --

func TestHandleExec_PathTraversal(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	req := httptest.NewRequest("GET", "/ws/exec?namespace=../etc&pod=nginx", nil)
	rec := httptest.NewRecorder()
	h.HandleExec(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", rec.Code)
	}
}

// -- HandleLocalShell validation --

func TestHandleLocalShell_ShellDisabled(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	req := httptest.NewRequest("GET", "/ws/local-shell", nil)
	rec := httptest.NewRecorder()
	h.HandleLocalShell(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Errorf("status = %d, want 403", rec.Code)
	}
}

// -- HandleWatch validation (unique tests) --

func TestHandleWatch_SQLInjection(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	req := httptest.NewRequest("GET", "/ws/watch?resource=;DROP+TABLE", nil)
	rec := httptest.NewRecorder()
	h.HandleWatch(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", rec.Code)
	}
}

func TestHandleWatch_InvalidGroupChars(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	req := httptest.NewRequest("GET", "/ws/watch?resource=pods&group=INVALID!", nil)
	rec := httptest.NewRecorder()
	h.HandleWatch(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", rec.Code)
	}
}

func TestHandleWatch_InvalidFieldSelector(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	req := httptest.NewRequest("GET", "/ws/watch?resource=pods&fieldSelector=$(whoami)", nil)
	rec := httptest.NewRecorder()
	h.HandleWatch(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", rec.Code)
	}
}

// -- HandleLogs validation (unique tests) --

func TestHandleLogs_ValidSinceTime(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	req := httptest.NewRequest("GET", "/ws/logs?namespace=default&pod=nginx&sinceTime=2026-01-01T00:00:00Z", nil)
	rec := httptest.NewRecorder()
	h.HandleLogs(rec, req)
	if rec.Code == http.StatusBadRequest {
		body := rec.Body.String()
		if strings.Contains(body, "sinceTime") {
			t.Errorf("valid sinceTime rejected: %s", body)
		}
	}
}

func TestHandleLogs_PreviousParam(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	req := httptest.NewRequest("GET", "/ws/logs?namespace=default&pod=nginx&previous=true", nil)
	rec := httptest.NewRecorder()
	h.HandleLogs(rec, req)
	if rec.Code == http.StatusBadRequest {
		body := rec.Body.String()
		if strings.Contains(body, "previous") {
			t.Error("previous param should be valid")
		}
	}
}

func TestHandleLogs_TailLinesCapped(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	req := httptest.NewRequest("GET", "/ws/logs?namespace=default&pod=nginx&tailLines=99999", nil)
	rec := httptest.NewRecorder()
	h.HandleLogs(rec, req)
	// Large tailLines should be capped, not rejected.
	if rec.Code == http.StatusBadRequest {
		body := rec.Body.String()
		if strings.Contains(body, "tailLines") {
			t.Error("large tailLines should be capped, not rejected")
		}
	}
}

// -- TerminalSession channel tests --

func TestTerminalSession_Next_ClosedChannel(t *testing.T) {
	t.Parallel()
	ts := &TerminalSession{
		id:       "test-next-closed",
		resizeCh: make(chan *remotecommand.TerminalSize, 1),
		doneCh:   make(chan struct{}),
		logger:   zerolog.Nop(),
	}
	close(ts.resizeCh)
	got := ts.Next()
	if got != nil {
		t.Error("expected nil after close")
	}
}

func TestTerminalSession_Read_DoneClosed(t *testing.T) {
	t.Parallel()
	ts := &TerminalSession{
		id:           "test-read-done",
		inputCh:      make(chan []byte, 1),
		doneCh:       make(chan struct{}),
		lastActivity: time.Now().UnixNano(),
		logger:       zerolog.Nop(),
	}
	close(ts.doneCh)
	buf := make([]byte, 10)
	_, err := ts.Read(buf)
	if err == nil {
		t.Error("expected error")
	}
}

func TestTerminalSession_Read_Data(t *testing.T) {
	t.Parallel()
	ts := &TerminalSession{
		id:           "test-read-data",
		inputCh:      make(chan []byte, 1),
		doneCh:       make(chan struct{}),
		lastActivity: time.Now().UnixNano(),
		logger:       zerolog.Nop(),
	}
	ts.inputCh <- []byte("hello")
	buf := make([]byte, 10)
	n, err := ts.Read(buf)
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if string(buf[:n]) != "hello" {
		t.Errorf("Read = %q, want hello", buf[:n])
	}
}

func TestTerminalSession_HandleInput_Push(t *testing.T) {
	t.Parallel()
	ts := &TerminalSession{
		id:           "test-handleinput",
		inputCh:      make(chan []byte, 1),
		doneCh:       make(chan struct{}),
		lastActivity: time.Now().UnixNano(),
		logger:       zerolog.Nop(),
	}
	// handleInput expects a JSON string (json.RawMessage), not a map.
	msg, _ := json.Marshal("whoami\n")
	ts.handleInput(msg)
	select {
	case data := <-ts.inputCh:
		if string(data) != "whoami\n" {
			t.Errorf("got %q, want whoami\\n", data)
		}
	default:
		t.Error("no data pushed")
	}
}

func TestTerminalSession_HandleResize_Valid(t *testing.T) {
	t.Parallel()
	ts := &TerminalSession{
		id:       "test-resize-v",
		resizeCh: make(chan *remotecommand.TerminalSize, 1),
		doneCh:   make(chan struct{}),
		logger:   zerolog.Nop(),
	}
	msg, _ := json.Marshal(map[string]any{"type": "resize", "cols": 80, "rows": 24})
	ts.handleResize(msg)
	select {
	case size := <-ts.resizeCh:
		if size.Width != 80 || size.Height != 24 {
			t.Errorf("resize = %dx%d, want 80x24", size.Width, size.Height)
		}
	default:
		t.Error("no resize")
	}
}

func TestTerminalSession_HandleResize_ZeroDims(t *testing.T) {
	t.Parallel()
	ts := &TerminalSession{
		id:       "test-resize-0",
		resizeCh: make(chan *remotecommand.TerminalSize, 1),
		doneCh:   make(chan struct{}),
		logger:   zerolog.Nop(),
	}
	msg, _ := json.Marshal(map[string]any{"type": "resize", "cols": 0, "rows": 0})
	ts.handleResize(msg)
	select {
	case <-ts.resizeCh:
		t.Error("zero dims should not send")
	default:
	}
}

// -- extractAuthUser --

func TestExtractAuthUser_NoContext(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest("GET", "/ws/test", nil)
	user := extractAuthUser(req)
	if user != "anonymous" {
		t.Errorf("got %q, want anonymous", user)
	}
}
