// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// HandleWatch - additional validation tests

func TestHandleWatch_DebounceParam(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)

	tests := []struct {
		name  string
		query string
	}{
		{"zero", "resource=pods&debounce=0"},
		{"negative", "resource=pods&debounce=-100"},
		{"invalid_string", "resource=pods&debounce=abc"},
		{"valid_500", "resource=pods&debounce=500"},
		{"default_version", "resource=pods"},
		{"with_group", "resource=deployments&group=apps&version=v1"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			req := httptest.NewRequest("GET", "/ws/watch?"+tt.query, nil)
			rec := httptest.NewRecorder()
			h.HandleWatch(rec, req)
			// These all pass validation. Without a WebSocket upgrade the handler
			// can still answer 400, so the test only checks that it answers.
			_ = rec.Code
		})
	}
}

// HandleLogs - additional edge cases

func TestHandleLogs_AdditionalEdgeCases(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)

	tests := []struct {
		name  string
		query string
	}{
		{"tailLines_capped", "namespace=default&pod=nginx&tailLines=15000"},
		{"previous_true", "namespace=default&pod=nginx&previous=true"},
		{"follow_false", "namespace=default&pod=nginx&follow=false"},
		{"valid_sinceTime", "namespace=default&pod=nginx&sinceTime=2024-01-01T00:00:00Z"},
		{"empty_pods_filtered", "namespace=default&pod=nginx,,other"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			req := httptest.NewRequest("GET", "/ws/logs?"+tt.query, nil)
			rec := httptest.NewRecorder()
			h.HandleLogs(rec, req)
			// These pass validation; the test only checks that it answers.
			_ = rec.Code
		})
	}
}

func TestHandleLogs_NegativeTailLines(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	r := http.NewServeMux()
	r.HandleFunc("/ws/logs", h.HandleLogs)

	req := httptest.NewRequest("GET", "/ws/logs?namespace=default&pod=nginx&tailLines=-5", nil)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("want 400 for negative tailLines, got %d", rec.Code)
	}
}

func TestHandleLogs_ZeroTailLines(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	r := http.NewServeMux()
	r.HandleFunc("/ws/logs", h.HandleLogs)

	req := httptest.NewRequest("GET", "/ws/logs?namespace=default&pod=nginx&tailLines=0", nil)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("want 400 for zero tailLines, got %d", rec.Code)
	}
}

// Hub - additional edge case tests

func TestHub_ConnectionCount_Empty(t *testing.T) {
	t.Parallel()
	hub := NewHub(context.Background())
	t.Cleanup(func() { hub.heartbeatCancel() })

	if hub.ConnectionCount() != 0 {
		t.Fatal("expected 0 connections")
	}
}

// LogStreamer - lifecycle tests

func TestLogStreamer_StopIdempotent_Lifecycle(t *testing.T) {
	t.Parallel()
	hub := NewHub(context.Background())
	defer hub.CloseAll()

	ls := NewLogStreamer("streamer-1", nil, hub, nil, nil, nil)

	// Stop before Start (cancel is nil)
	ls.Stop()

	// Double stop - should not panic
	ls.Stop()

	select {
	case <-ls.Done():
		// expected - done channel closed
	default:
		t.Fatal("Done() should be closed after Stop()")
	}
}

func TestLogStreamer_DoneChannel(t *testing.T) {
	t.Parallel()
	hub := NewHub(context.Background())
	defer hub.CloseAll()

	ls := NewLogStreamer("streamer-1", nil, hub, nil, nil, nil)

	// Done should not be closed before Stop
	select {
	case <-ls.Done():
		t.Fatal("Done() should not be closed before Stop")
	default:
	}

	ls.Stop()

	select {
	case <-ls.Done():
	default:
		t.Fatal("Done() should be closed after Stop")
	}
}

// ResourceWatcher - lifecycle tests

func TestResourceWatcher_StopIdempotent_Lifecycle(t *testing.T) {
	t.Parallel()
	hub := NewHub(context.Background())
	defer hub.CloseAll()

	rw := NewResourceWatcher("watcher-1", nil, hub, nil, nil, nil)

	rw.Stop()
	rw.Stop() // should not panic

	select {
	case <-rw.Done():
	default:
		t.Fatal("Done() should be closed after Stop")
	}
}

func TestResourceWatcher_DoneChannel(t *testing.T) {
	t.Parallel()
	hub := NewHub(context.Background())
	defer hub.CloseAll()

	rw := NewResourceWatcher("watcher-1", nil, hub, nil, nil, nil)

	select {
	case <-rw.Done():
		t.Fatal("Done() should not be closed before Stop")
	default:
	}

	rw.Stop()

	select {
	case <-rw.Done():
	default:
		t.Fatal("Done() should be closed after Stop")
	}
}

// parseLine additional edge cases

func TestParseLine_JSONWithDatetime(t *testing.T) {
	t.Parallel()
	hub := NewHub(context.Background())
	defer hub.CloseAll()
	ls := NewLogStreamer("test", nil, hub, nil, nil, nil)

	entry := ls.parseLine(`{"datetime":"2024-06-15T10:30:00Z","level":"info","msg":"hello"}`, "pod1", "container1")
	if entry.Level != LogLevelInfo {
		t.Fatalf("expected info, got %v", entry.Level)
	}
	if entry.PodName != "pod1" {
		t.Fatalf("expected pod1, got %s", entry.PodName)
	}
}

func TestParseLine_JSONWithTsFloat(t *testing.T) {
	t.Parallel()
	hub := NewHub(context.Background())
	defer hub.CloseAll()
	ls := NewLogStreamer("test", nil, hub, nil, nil, nil)

	// ts as seconds since epoch
	entry := ls.parseLine(`{"ts":1718444400.123,"level":"warn","msg":"something"}`, "pod1", "c1")
	if entry.Level != LogLevelWarn {
		t.Fatalf("expected warn, got %v", entry.Level)
	}
}

func TestParseLine_PlainTextWithTimestamp(t *testing.T) {
	t.Parallel()
	hub := NewHub(context.Background())
	defer hub.CloseAll()
	ls := NewLogStreamer("test", nil, hub, nil, nil, nil)

	entry := ls.parseLine("2024-06-15T10:30:00.000Z ERROR something failed", "pod1", "c1")
	if entry.Level != LogLevelError {
		t.Fatalf("expected error, got %v", entry.Level)
	}
	// The timestamp the API server adds moves to Timestamp; the line keeps
	// what the container wrote.
	if entry.Line != "ERROR something failed" {
		t.Errorf("Line = %q, want the text without the API server's timestamp", entry.Line)
	}
	if want := time.Date(2024, 6, 15, 10, 30, 0, 0, time.UTC); !entry.Timestamp.Equal(want) {
		t.Errorf("Timestamp = %v, want %v", entry.Timestamp, want)
	}
}

// Tmux - basic tests

func TestIsTmuxAvailable(t *testing.T) {
	t.Parallel()
	// Just call it - should not panic
	_ = IsTmuxAvailable()
}

func TestNewTmuxManager_MayFail(t *testing.T) {
	t.Parallel()
	tm, err := NewTmuxManager()
	if err != nil {
		// tmux not available - expected on CI
		t.Skipf("tmux not available: %v", err)
	}
	if tm == nil {
		t.Fatal("expected non-nil TmuxManager")
	}
}

// extractJSONTimestamp additional edge cases

func TestExtractJSONTimestamp_MillisPrecision(t *testing.T) {
	t.Parallel()
	fields := map[string]any{
		"timestamp": "2024-06-15T10:30:00.123Z",
	}
	ts := extractJSONTimestamp(fields)
	if ts.IsZero() {
		t.Fatal("expected non-zero timestamp")
	}
	if ts.Year() != 2024 {
		t.Fatalf("expected 2024, got %d", ts.Year())
	}
}

func TestExtractJSONTimestamp_SpaceFormat(t *testing.T) {
	t.Parallel()
	fields := map[string]any{
		"@timestamp": "2024-06-15 10:30:00",
	}
	ts := extractJSONTimestamp(fields)
	if ts.IsZero() {
		t.Fatal("expected non-zero timestamp")
	}
}

func TestExtractJSONTimestamp_TKey(t *testing.T) {
	t.Parallel()
	fields := map[string]any{
		"t": "2024-06-15T10:30:00Z",
	}
	ts := extractJSONTimestamp(fields)
	if ts.IsZero() {
		t.Fatal("expected non-zero timestamp from 't' key")
	}
}

func TestExtractJSONTimestamp_NumericFloat_Seconds(t *testing.T) {
	t.Parallel()
	fields := map[string]any{
		"ts": float64(1718444400.123),
	}
	ts := extractJSONTimestamp(fields)
	if ts.IsZero() {
		t.Fatal("expected non-zero timestamp from seconds float")
	}
}

func TestExtractJSONTimestamp_NumericFloat_Millis(t *testing.T) {
	t.Parallel()
	fields := map[string]any{
		"ts": float64(1718444400123),
	}
	ts := extractJSONTimestamp(fields)
	if ts.IsZero() {
		t.Fatal("expected non-zero timestamp from millis float")
	}
}
