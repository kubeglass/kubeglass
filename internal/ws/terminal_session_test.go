// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/rs/zerolog"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"

	"github.com/kubeglass/kubeglass/internal/status"
)

// === Terminal Write via WS pair ==============================================

func TestTerminalSession_Write_ViaPair(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub := NewHub(ctx)
	t.Cleanup(func() { hub.CloseAll() })

	var wg sync.WaitGroup
	wg.Add(1)
	var writeErr error

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		ts := NewTerminalSession("write-test", c, hub, TerminalSessionConfig{
			Namespace: "default", PodName: "p",
		}, nil, "anon", "pod-exec")
		_, writeErr = ts.Write([]byte("hello world"))
		wg.Done()
		// Keep open for client read.
		time.Sleep(100 * time.Millisecond)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	wg.Wait()
	if writeErr != nil {
		t.Fatalf("Write returned error: %v", writeErr)
	}

	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	kind, msg, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("ReadMessage: %v", err)
	}
	// Output is a binary message of the bytes as they are.
	if kind != websocket.BinaryMessage || string(msg) != "hello world" {
		t.Errorf("message = %d %q, want binary %q", kind, msg, "hello world")
	}
}

// === Terminal sendError via WS pair ==========================================

func TestTerminalSession_SendError_ViaPair(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub := NewHub(ctx)
	t.Cleanup(func() { hub.CloseAll() })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		ts := NewTerminalSession("err-test", c, hub, TerminalSessionConfig{
			Namespace: "default", PodName: "p",
		}, nil, "anon", "pod-exec")
		ts.sendNotice(MessageTypeError, terminalNotice{Code: noticeExecFailed, Message: "something went wrong"})
		time.Sleep(50 * time.Millisecond)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, msg, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("ReadMessage: %v", err)
	}
	var m Message
	json.Unmarshal(msg, &m)
	if m.Type != MessageTypeError {
		t.Errorf("type=%q, want %q", m.Type, MessageTypeError)
	}
	var notice terminalNotice
	_ = json.Unmarshal(m.Payload, &notice)
	if notice.Code != noticeExecFailed || notice.Message != "something went wrong" {
		t.Errorf("payload = %s, want the code and the message", m.Payload)
	}
}

// === Terminal sendIdleWarning via WS pair =====================================

func TestTerminalSession_SendIdleWarning_ViaPair(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub := NewHub(ctx)
	t.Cleanup(func() { hub.CloseAll() })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		ts := NewTerminalSession("idle-test", c, hub, TerminalSessionConfig{
			Namespace: "default", PodName: "p",
		}, nil, "anon", "pod-exec")
		ts.sendNotice(MessageTypeTerminalIdleWarning, idleCloseNotice(6*time.Minute, 30*time.Minute))
		time.Sleep(50 * time.Millisecond)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, msg, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("ReadMessage: %v", err)
	}
	var m Message
	json.Unmarshal(msg, &m)
	if m.Type != MessageTypeTerminalIdleWarning {
		t.Errorf("type=%q, want %q", m.Type, MessageTypeTerminalIdleWarning)
	}
	// The browser words the warning from the code and the seconds left.
	var notice terminalNotice
	_ = json.Unmarshal(m.Payload, &notice)
	if notice.Code != noticeIdleClose || notice.Seconds != 360 || notice.LimitSeconds != 1800 {
		t.Errorf("payload = %s, want idle_close with 360 of 1800 seconds", m.Payload)
	}
}

// === Terminal readPump via WS pair ===========================================

func TestTerminalSession_ReadPump_Input(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	gotInput := make(chan string, 1)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		ts := NewTerminalSession("rp-test", c, hub, TerminalSessionConfig{
			Namespace: "default", PodName: "p",
		}, nil, "anon", "pod-exec")
		go ts.readPump(ctx)
		select {
		case data := <-ts.inputCh:
			gotInput <- string(data)
		case <-time.After(2 * time.Second):
			gotInput <- ""
		}
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	// Send terminal_input message.
	msg := Message{Type: MessageTypeTerminalInput, Payload: json.RawMessage(`"ls -la"`)}
	data, _ := json.Marshal(msg)
	conn.WriteMessage(websocket.TextMessage, data)

	select {
	case input := <-gotInput:
		if input != "ls -la" {
			t.Errorf("got input %q, want %q", input, "ls -la")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for input")
	}
}

func TestTerminalSession_ReadPump_Resize(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	resized := make(chan [2]uint16, 1)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		ts := NewTerminalSession("resize-test", c, hub, TerminalSessionConfig{
			Namespace: "default", PodName: "p",
		}, nil, "anon", "pod-exec")
		go ts.readPump(ctx)
		select {
		case sz := <-ts.resizeCh:
			resized <- [2]uint16{sz.Width, sz.Height}
		case <-time.After(2 * time.Second):
			resized <- [2]uint16{0, 0}
		}
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	msg := Message{Type: MessageTypeTerminalResize, Payload: json.RawMessage(`{"cols":120,"rows":40}`)}
	data, _ := json.Marshal(msg)
	conn.WriteMessage(websocket.TextMessage, data)

	select {
	case sz := <-resized:
		if sz[0] != 120 || sz[1] != 40 {
			t.Errorf("resize=%v, want [120,40]", sz)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for resize")
	}
}

// A message of a type the session doesn't know, or one that isn't JSON, is
// skipped: the read loop goes on, and the input after it reaches the pod.
func TestTerminalSession_ReadPump_SkipsBadMessages(t *testing.T) {
	t.Parallel()
	unknown, _ := json.Marshal(Message{Type: "unknown_type", Payload: json.RawMessage(`"data"`)})
	for name, bad := range map[string][]byte{
		"unknown type": unknown,
		"not JSON":     []byte(`{invalid json`),
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithCancel(context.Background())
			hub := NewHub(ctx)
			t.Cleanup(func() { cancel(); hub.CloseAll() })

			gotInput := make(chan string, 1)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
				c, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer c.Close()
				ts := NewTerminalSession("skip-test", c, hub, TerminalSessionConfig{
					Namespace: "default", PodName: "p",
				}, nil, "anon", "pod-exec")
				go ts.readPump(ctx)
				select {
				case data := <-ts.inputCh:
					gotInput <- string(data)
				case <-time.After(5 * time.Second):
					gotInput <- ""
				}
			}))
			defer srv.Close()

			conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
			if err != nil {
				t.Fatalf("dial: %v", err)
			}
			defer conn.Close()

			input, _ := json.Marshal(Message{Type: MessageTypeTerminalInput, Payload: json.RawMessage(`"ls"`)})
			for _, m := range [][]byte{bad, input} {
				if err := conn.WriteMessage(websocket.TextMessage, m); err != nil {
					t.Fatalf("write: %v", err)
				}
			}
			if got := <-gotInput; got != "ls" {
				t.Errorf("input after the bad message = %q, want %q", got, "ls")
			}
		})
	}
}

func TestTerminalSession_HandleResize_ZeroDimension(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	ts := NewTerminalSession("resize-zero", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p",
	}, nil, "anon", "pod-exec")

	ts.handleResize(json.RawMessage(`{"cols":0,"rows":40}`))
	// Should be dropped — nothing in resizeCh.
	select {
	case <-ts.resizeCh:
		t.Error("expected zero-dimension resize to be ignored")
	default:
	}
}

func TestTerminalSession_HandleResize_Oversized(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	ts := NewTerminalSession("resize-big", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p",
	}, nil, "anon", "pod-exec")

	ts.handleResize(json.RawMessage(`{"cols":9999,"rows":9999}`))
	select {
	case <-ts.resizeCh:
		t.Error("expected oversized resize to be ignored")
	default:
	}
}

func TestTerminalSession_HandleResize_BadJSON(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	ts := NewTerminalSession("resize-bad", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p",
	}, nil, "anon", "pod-exec")

	ts.handleResize(json.RawMessage(`not-json`))
	select {
	case <-ts.resizeCh:
		t.Error("expected bad JSON to be ignored")
	default:
	}
}

// === Terminal handleInput edge cases =========================================

func TestTerminalSession_HandleInput_BadJSON(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	ts := NewTerminalSession("input-bad", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p",
	}, nil, "anon", "pod-exec")

	ts.handleInput(json.RawMessage(`{bad}`))
	select {
	case <-ts.inputCh:
		t.Error("expected bad JSON to produce no input")
	default:
	}
}

// === Terminal Close  =========================================================

func TestTerminalSession_Close_Idempotent(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	ts := NewTerminalSession("close-idem", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p",
	}, nil, "anon", "pod-exec")

	ts.Close()
	ts.Close() // second call should not panic
	select {
	case <-ts.doneCh:
	default:
		t.Error("doneCh not closed after Close()")
	}
}

// === Terminal Next ============================================================

func TestTerminalSession_Next_DoneCh(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	ts := NewTerminalSession("next-done", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p",
	}, nil, "anon", "pod-exec")
	ts.Close()

	sz := ts.Next()
	if sz != nil {
		t.Error("expected nil from Next() after Close")
	}
}

// === sendWatchEvent via WS pair ==============================================

func TestResourceWatcher_SendWatchEvent_ViaPair(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		rw := NewResourceWatcher("rw-evt", c, hub, nil, nil, nil)
		rw.sendWatchEvent(WatchEvent{
			EventType: "ADDED",
			Resource:  "pods",
			Group:     "",
			Version:   "v1",
			Namespace: "default",
			Name:      "nginx-abc",
		})
		time.Sleep(50 * time.Millisecond)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, msg, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("ReadMessage: %v", err)
	}
	var m Message
	json.Unmarshal(msg, &m)
	if m.Type != MessageTypeResourceWatch {
		t.Errorf("type=%q, want %q", m.Type, MessageTypeResourceWatch)
	}
	if !strings.Contains(string(m.Payload), "nginx-abc") {
		t.Errorf("payload missing pod name: %s", m.Payload)
	}
}

// === sendWatchEventBatch via WS pair =========================================

func TestResourceWatcher_SendWatchEventBatch_Single(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		rw := NewResourceWatcher("rw-batch1", c, hub, nil, nil, nil)
		// Single event → should use sendWatchEvent (resource_watch type).
		rw.sendWatchEventBatch([]WatchEvent{{
			EventType: "MODIFIED", Resource: "services", Name: "svc-1",
		}})
		time.Sleep(50 * time.Millisecond)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, msg, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("ReadMessage: %v", err)
	}
	var m Message
	json.Unmarshal(msg, &m)
	if m.Type != MessageTypeResourceWatch {
		t.Errorf("single event batch: type=%q, want %q", m.Type, MessageTypeResourceWatch)
	}
}

func TestResourceWatcher_SendWatchEventBatch_Multi(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		rw := NewResourceWatcher("rw-batchN", c, hub, nil, nil, nil)
		rw.sendWatchEventBatch([]WatchEvent{
			{EventType: "ADDED", Resource: "pods", Name: "a"},
			{EventType: "ADDED", Resource: "pods", Name: "b"},
		})
		time.Sleep(50 * time.Millisecond)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, msg, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("ReadMessage: %v", err)
	}
	var m Message
	json.Unmarshal(msg, &m)
	if m.Type != "resource_watch_batch" {
		t.Errorf("multi batch: type=%q, want resource_watch_batch", m.Type)
	}
}

func TestResourceWatcher_SendWatchEventBatch_Empty(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	rw := NewResourceWatcher("rw-empty", nil, hub, nil, nil, nil)
	rw.sendWatchEventBatch(nil)
	// No panic, no crash = pass.
}

// === sendWatchError via WS pair ==============================================

func TestResourceWatcher_SendWatchError_ViaPair(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		rw := NewResourceWatcher("rw-err", c, hub, nil, nil, nil)
		rw.sendWatchError(WatchConfig{
			GVR:       schema.GroupVersionResource{Resource: "pods", Version: "v1"},
			Namespace: "default",
		}, "watch failed: context deadline exceeded")
		time.Sleep(50 * time.Millisecond)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, msg, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("ReadMessage: %v", err)
	}
	var m Message
	json.Unmarshal(msg, &m)
	if m.Type != MessageTypeError {
		t.Errorf("type=%q, want %q", m.Type, MessageTypeError)
	}
	if !strings.Contains(string(m.Payload), "context deadline exceeded") {
		t.Errorf("payload missing error: %s", m.Payload)
	}
}

// === LogStreamer sendLogEntry via WS pair =====================================

func TestLogStreamer_SendLogEntry_ViaPair(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		ls := NewLogStreamer("ls-entry", c, hub, nil, nil, nil)
		ls.sendLogEntry(LogEntry{
			Line:    "2026-03-13 INFO Starting server",
			Level:   LogLevelInfo,
			PodName: "web-abc",
			IsJSON:  true,
		})
		time.Sleep(50 * time.Millisecond)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, msg, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("ReadMessage: %v", err)
	}
	var m Message
	json.Unmarshal(msg, &m)
	if m.Type != MessageTypeLogStream {
		t.Errorf("type=%q, want %q", m.Type, MessageTypeLogStream)
	}
	if !strings.Contains(string(m.Payload), "web-abc") {
		t.Errorf("payload missing pod name: %s", m.Payload)
	}
}

// === LogStreamer sendStreamError via WS pair ==================================

func TestLogStreamer_SendStreamError_ViaPair(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		ls := NewLogStreamer("ls-err", c, hub, nil, nil, nil)
		ls.sendStreamError("web-abc", "main", "container not found")
		time.Sleep(50 * time.Millisecond)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, msg, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("ReadMessage: %v", err)
	}
	var m Message
	json.Unmarshal(msg, &m)
	if m.Type != MessageTypeError {
		t.Errorf("type=%q, want %q", m.Type, MessageTypeError)
	}
}

// === waitForClose via WS pair ================================================

func TestHandlers_WaitForClose_ClientDisconnect(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	h := &Handlers{
		hub:    hub,
		logger: zerolog.Nop(),
	}

	waitDone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		done := make(chan struct{})
		go func() {
			h.waitForClose(c, done)
			close(waitDone)
		}()
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	time.Sleep(50 * time.Millisecond) // Let server start waitForClose.
	conn.Close()                      // Client disconnect triggers return.

	select {
	case <-waitDone:
		// Pass.
	case <-time.After(3 * time.Second):
		t.Fatal("waitForClose didn't return after client disconnect")
	}
}

func TestHandlers_WaitForClose_DoneChan(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	h := &Handlers{
		hub:    hub,
		logger: zerolog.Nop(),
	}

	waitDone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		done := make(chan struct{})
		go func() {
			h.waitForClose(c, done)
			close(waitDone)
		}()
		time.Sleep(50 * time.Millisecond)
		close(done) // Signal done → waitForClose returns.
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	select {
	case <-waitDone:
		// Pass.
	case <-time.After(3 * time.Second):
		t.Fatal("waitForClose didn't return after done channel closed")
	}
}

// === Hub Drain ===============================================================

func TestHub_Drain_ContextTimeout(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel() })

	// Create a real WS connection so CloseAll doesn't panic.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		conn := NewConnection("drain-test", c)
		hub.Register(conn)
		// Hold connection open.
		time.Sleep(5 * time.Second)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	c, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer c.Close()
	time.Sleep(50 * time.Millisecond) // Wait for registration.

	// Drain with very short timeout.
	drainCtx, drainCancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer drainCancel()

	done := make(chan struct{})
	go func() {
		hub.Drain(drainCtx)
		close(done)
	}()

	select {
	case <-done:
		// Drain completed (forced close after timeout).
	case <-time.After(10 * time.Second):
		t.Fatal("Drain didn't return after context timeout")
	}
}

// === Hub ConnectionCount / ActiveConnectionIDs / ConnectionsByChannel ========

func TestHub_ConnectionCount_And_IDs(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		conn := NewConnection("cc-test", c)
		conn.SubscribeChannel("ch:test")
		hub.Register(conn)
		time.Sleep(2 * time.Second) // Hold open.
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	c, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer c.Close()

	deadline := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(deadline) {
		if hub.ConnectionCount() == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	if hub.ConnectionCount() != 1 {
		t.Errorf("ConnectionCount=%d, want 1", hub.ConnectionCount())
	}
	ids := hub.ActiveConnectionIDs()
	if len(ids) != 1 || ids[0] != "cc-test" {
		t.Errorf("ActiveConnectionIDs=%v, want [cc-test]", ids)
	}
	conns := hub.ConnectionsByChannel("ch:test")
	if len(conns) != 1 {
		t.Errorf("ConnectionsByChannel len=%d, want 1", len(conns))
	}
	conns2 := hub.ConnectionsByChannel("ch:other")
	if len(conns2) != 0 {
		t.Errorf("ConnectionsByChannel(other) len=%d, want 0", len(conns2))
	}
}

// === ResourceWatcher double Start ============================================

func TestResourceWatcher_Start_DoubleStart(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	rw := NewResourceWatcher("rw-double", nil, hub, nil, nil, nil)
	if err := rw.Start(ctx); err != nil {
		t.Fatalf("first Start: %v", err)
	}
	rw.Stop()
	<-rw.Done()

	// Second Start on a stopped watcher should error.
	err := rw.Start(ctx)
	if err == nil {
		t.Error("expected error on second Start after Stop")
	}
}

// === Additional HandleWatch validation paths =================================

func TestHTTP_HandleWatch_LabelSelectorTooLong(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	longSelector := strings.Repeat("a", 1025)
	r := httptest.NewRequest(http.MethodGet,
		"/ws/watch?resource=pods&labelSelector="+longSelector, nil)
	h.HandleWatch(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400", w.Code)
	}
}

func TestHTTP_HandleWatch_InvalidFieldSelector(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet,
		"/ws/watch?resource=pods&fieldSelector=|invalid;chars", nil)
	h.HandleWatch(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400", w.Code)
	}
}

func TestHTTP_HandleWatch_FieldSelectorTooLong(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	longSelector := strings.Repeat("a", 1025)
	r := httptest.NewRequest(http.MethodGet,
		"/ws/watch?resource=pods&fieldSelector="+longSelector, nil)
	h.HandleWatch(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400", w.Code)
	}
}

func TestHTTP_HandleWatch_InvalidGroupName(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet,
		"/ws/watch?resource=pods&group=inv@lid!", nil)
	h.HandleWatch(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400", w.Code)
	}
}

// === Additional HandleLogs validation paths ==================================

func TestHTTP_HandleLogs_BadFollowParam(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet,
		"/ws/logs?namespace=default&pod=nginx&follow=maybe", nil)
	h.HandleLogs(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400 for bad follow param", w.Code)
	}
}

func TestHTTP_HandleLogs_NegativeTailLines(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet,
		"/ws/logs?namespace=default&pod=nginx&tailLines=-5", nil)
	h.HandleLogs(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400 for negative tailLines", w.Code)
	}
}

func TestHTTP_HandleLogs_NonNumericTailLines(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet,
		"/ws/logs?namespace=default&pod=nginx&tailLines=abc", nil)
	h.HandleLogs(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400 for non-numeric tailLines", w.Code)
	}
}

func TestHTTP_HandleLogs_InvalidContainerName(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet,
		"/ws/logs?namespace=default&pod=nginx&container=inv@lid!", nil)
	h.HandleLogs(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400", w.Code)
	}
}

func TestHTTP_HandleLogs_EmptyPodInList(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet,
		"/ws/logs?namespace=default&pod=nginx,,extra", nil)
	h.HandleLogs(w, r)
	// Empty pod name between commas — should either pass or fail validation.
	// The important thing is no panic.
}

func TestHTTP_HandleLogs_MissingNamespace(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "/ws/logs?pod=nginx", nil)
	h.HandleLogs(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400", w.Code)
	}
}

func TestHTTP_HandleLogs_MissingPod(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "/ws/logs?namespace=default", nil)
	h.HandleLogs(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400", w.Code)
	}
}

func TestHTTP_HandleLogs_InvalidPodName(t *testing.T) {
	t.Parallel()
	h := testHandlers(t)
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet,
		"/ws/logs?namespace=default&pod=inv@lid!", nil)
	h.HandleLogs(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d, want 400", w.Code)
	}
}

// === Log parsing functions ===================================================

func TestExtractJSONLogLevel_Variations(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name   string
		fields map[string]any
		want   LogLevel
	}{
		{"level_error", map[string]any{"level": "error"}, LogLevelError},
		{"severity_warn", map[string]any{"severity": "WARNING"}, LogLevelWarn},
		{"lvl_info", map[string]any{"lvl": "info"}, LogLevelInfo},
		{"loglevel_debug", map[string]any{"loglevel": "debug"}, LogLevelDebug},
		{"log.level_fatal", map[string]any{"log.level": "fatal"}, LogLevelError},
		{"numeric_50", map[string]any{"level": float64(50)}, LogLevelError},
		{"numeric_40", map[string]any{"level": float64(40)}, LogLevelWarn},
		{"numeric_30", map[string]any{"level": float64(30)}, LogLevelInfo},
		{"numeric_10", map[string]any{"level": float64(10)}, LogLevelDebug},
		{"numeric_5", map[string]any{"level": float64(5)}, LogLevelUnknown},
		{"no_level_key", map[string]any{"message": "hello"}, LogLevelUnknown},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := extractJSONLogLevel(tt.fields)
			if got != tt.want {
				t.Errorf("extractJSONLogLevel=%v, want %v", got, tt.want)
			}
		})
	}
}

func TestExtractJSONTimestamp_Variations(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name   string
		fields map[string]any
		empty  bool
	}{
		{"rfc3339", map[string]any{"time": "2026-03-13T14:00:00Z"}, false},
		{"rfc3339nano", map[string]any{"timestamp": "2026-03-13T14:00:00.123456789Z"}, false},
		{"unix_seconds", map[string]any{"ts": float64(1773590400)}, false},
		{"unix_millis", map[string]any{"ts": float64(1773590400000)}, false},
		{"unix_micros", map[string]any{"ts": float64(1773590400000000)}, false},
		{"unix_nanos", map[string]any{"ts": float64(1773590400000000000)}, false},
		{"no_timestamp", map[string]any{"message": "hello"}, true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := extractJSONTimestamp(tt.fields)
			if tt.empty && !got.IsZero() {
				t.Error("expected zero time")
			}
			if !tt.empty && got.IsZero() {
				t.Error("expected non-zero time")
			}
		})
	}
}

func TestDetectUnstructuredLogLevel_Variations(t *testing.T) {
	t.Parallel()
	tests := []struct {
		line string
		want LogLevel
	}{
		{"E0101 12:00:00.000000 1 main.go:42] Error occurred", LogLevelError},
		{"W0101 12:00:00.000000 1 main.go:42] Warning", LogLevelWarn},
		{"I0101 12:00:00.000000 1 main.go:42] Starting", LogLevelInfo},
		{"2026-03-13 ERROR something failed", LogLevelError},
		{"2026-03-13 WARN deprecation notice", LogLevelWarn},
		{"2026-03-13 INFO server started", LogLevelInfo},
		{"2026-03-13 DEBUG verbose message", LogLevelDebug},
		{"FATAL: unrecoverable", LogLevelError},
		{"PANIC: stack trace", LogLevelError},
		{"some random log line", LogLevelUnknown},
	}
	for _, tt := range tests {
		name := tt.line
		if len(name) > 20 {
			name = name[:20]
		}
		t.Run(name, func(t *testing.T) {
			got := detectUnstructuredLogLevel(tt.line)
			if got != tt.want {
				t.Errorf("detectUnstructuredLogLevel(%q)=%v, want %v", tt.line, got, tt.want)
			}
		})
	}
}

func TestNormalizeLogLevel_Variations(t *testing.T) {
	t.Parallel()
	tests := []struct {
		input string
		want  LogLevel
	}{
		{"ERROR", LogLevelError},
		{"err", LogLevelError},
		{"FATAL", LogLevelError},
		{"CRITICAL", LogLevelError},
		{"CRIT", LogLevelError},
		{"PANIC", LogLevelError},
		{"WARN", LogLevelWarn},
		{"WARNING", LogLevelWarn},
		{"INFO", LogLevelInfo},
		{"INFORMATION", LogLevelInfo},
		{"NOTICE", LogLevelInfo},
		{"DEBUG", LogLevelDebug},
		{"TRACE", LogLevelDebug},
		{"VERBOSE", LogLevelDebug},
		{"unknown_level", LogLevelUnknown},
	}
	for _, tt := range tests {
		t.Run(tt.input, func(t *testing.T) {
			got := normalizeLogLevel(tt.input)
			if got != tt.want {
				t.Errorf("normalizeLogLevel(%q)=%v, want %v", tt.input, got, tt.want)
			}
		})
	}
}

// === TerminalSessionManager edge cases =======================================

func TestTerminalSessionManager_AddLimit(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	mgr := NewTerminalSessionManager(hub, 1, 10) // max 1 per user.
	ts1 := NewTerminalSession("s1", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p",
	}, nil, "user-a", "pod-exec")
	if err := mgr.Add(ts1); err != nil {
		t.Fatalf("first Add: %v", err)
	}

	ts2 := NewTerminalSession("s2", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p2",
	}, nil, "user-a", "pod-exec")
	err := mgr.Add(ts2)
	if err == nil {
		t.Error("expected error for exceeding per-user limit")
	}
}

func TestResourceWatcher_ProcessEvents_ContextCancel(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { hub.CloseAll() })

	rw := NewResourceWatcher("rw-ctx", nil, hub, nil, nil, nil)
	fw := watch.NewFake()
	cfg := WatchConfig{
		GVR: schema.GroupVersionResource{Resource: "pods", Version: "v1"},
	}

	// Cancel immediately.
	cancel()
	rv := rw.processEvents(ctx, fw, cfg, 0, "", status.Env{}, nil)
	if rv != "" {
		t.Errorf("expected empty rv after cancel, got %q", rv)
	}
}

func TestResourceWatcher_ProcessEvents_ChannelClose(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	rw := NewResourceWatcher("rw-close", nil, hub, nil, nil, nil)
	fw := watch.NewFake()
	cfg := WatchConfig{
		GVR: schema.GroupVersionResource{Resource: "pods", Version: "v1"},
	}

	// Stop the fake watcher immediately.
	fw.Stop()
	rv := rw.processEvents(ctx, fw, cfg, 0, "", status.Env{}, nil)
	if rv != "" {
		t.Errorf("expected empty rv after channel close, got %q", rv)
	}
}

func TestResourceWatcher_ProcessEvents_Bookmark(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	rw := NewResourceWatcher("rw-bm", nil, hub, nil, nil, nil)
	fw := watch.NewFake()
	cfg := WatchConfig{
		GVR: schema.GroupVersionResource{Resource: "pods", Version: "v1"},
	}

	go func() {
		time.Sleep(30 * time.Millisecond)
		obj := &unstructured.Unstructured{}
		obj.SetName("test")
		obj.SetResourceVersion("200")
		fw.Action(watch.Bookmark, obj)
		time.Sleep(30 * time.Millisecond)
		fw.Stop()
	}()

	rv := rw.processEvents(ctx, fw, cfg, 0, "", status.Env{}, nil)
	if rv != "200" {
		t.Errorf("expected rv=200 after bookmark, got %q", rv)
	}
}

// === TerminalSessionManager additional methods ===============================

func TestTerminalSessionManager_Remove(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	mgr := NewTerminalSessionManager(hub, 10, 100)
	ts := NewTerminalSession("rm-test", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p",
	}, nil, "user-a", "pod-exec")
	mgr.Add(ts)

	mgr.Remove("rm-test")
	if mgr.Get("rm-test") != nil {
		t.Error("expected nil after Remove")
	}
}

func TestTerminalSessionManager_GlobalLimit_WithRemove(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	mgr := NewTerminalSessionManager(hub, 10, 2) // global limit = 2.
	ts1 := NewTerminalSession("gl-1", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p1",
	}, nil, "user-a", "pod-exec")
	mgr.Add(ts1)

	ts2 := NewTerminalSession("gl-2", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p2",
	}, nil, "user-b", "pod-exec")
	mgr.Add(ts2)

	// Third should fail.
	ts3 := NewTerminalSession("gl-3", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p3",
	}, nil, "user-c", "pod-exec")
	err := mgr.Add(ts3)
	if err == nil {
		t.Error("expected error for global limit")
	}

	// Remove one and add again.
	mgr.Remove("gl-1")
	err = mgr.Add(ts3)
	if err != nil {
		t.Errorf("Add after Remove: %v", err)
	}
}

func TestTerminalSessionManager_CloseAll_ThenAdd(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	mgr := NewTerminalSessionManager(hub, 10, 100)
	mgr.CloseAll() // Should not panic on empty.
	if mgr.ActiveCount() != 0 {
		t.Errorf("ActiveCount=%d after CloseAll, want 0", mgr.ActiveCount())
	}
}

// === OutputRingBuffer ========================================================

func TestOutputRingBuffer_PushAndLines_Unicode(t *testing.T) {
	t.Parallel()
	buf := NewOutputRingBuffer(50)
	buf.PushBytes([]byte("日本語\nemoji: 🎉\nASCII\n"))
	lines := buf.Lines()
	if len(lines) < 3 {
		t.Errorf("Lines()=%d, want >= 3", len(lines))
	}
}

func TestOutputRingBuffer_Overflow(t *testing.T) {
	t.Parallel()
	buf := NewOutputRingBuffer(3)
	for i := 0; i < 10; i++ {
		buf.PushBytes([]byte("line\n"))
	}
	lines := buf.Lines()
	if len(lines) > 3 {
		t.Errorf("Lines()=%d, want <= 3 (capacity)", len(lines))
	}
}

// === isStaleVersion =============================================================

func TestIsGoneError_ContextCanceled(t *testing.T) {
	t.Parallel()
	if isStaleVersion(context.Canceled) {
		t.Error("context.Canceled should not be gone")
	}
}
