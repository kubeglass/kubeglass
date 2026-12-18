// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/rs/zerolog"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"

	kubefake "k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// ---------- helpers ----------------------------------------------------------

// fullHandlers creates Handlers with real kubeManager, rest config, fake clients.
// Suitable for testing handler paths that need kubeManager.CircuitBreaker().
func fullHandlers(t *testing.T) *Handlers {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	hub := NewHub(ctx)
	t.Cleanup(hub.CloseAll)

	cs := kubefake.NewSimpleClientset()
	scheme := runtime.NewScheme()
	dynClient := fake.NewSimpleDynamicClient(scheme)
	km := k8s.NewTestKubeManager(cs, dynClient)

	return &Handlers{
		hub:             hub,
		clientset:       cs,
		streamClientset: cs,
		restConfig:      &rest.Config{Host: "https://localhost:6443"},
		dynamicClient:   dynClient,
		kubeManager:     km,
		terminalManager: NewTerminalSessionManager(hub, 10, 100),
		logger:          zerolog.Nop(),
	}
}

// dialWS dials a WS URL and returns the connection.
func dialWS(t *testing.T, url string) *websocket.Conn {
	t.Helper()
	conn, _, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { conn.Close() })
	return conn
}

// === watchResource via fake dynamic client ===================================

func TestWatchResource_FakeDynamic_Success(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	scheme := runtime.NewScheme()
	dynClient := fake.NewSimpleDynamicClientWithCustomListKinds(scheme, map[schema.GroupVersionResource]string{{Version: "v1", Resource: "pods"}: "PodList"})

	// Insert a fake watch reactor that returns events.
	fw := watch.NewFake()
	dynClient.PrependWatchReactor("pods", k8stesting.DefaultWatchReactor(fw, nil))

	var mu sync.Mutex
	var received []Message

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()

		cfgs := []WatchConfig{{
			GVR:       schema.GroupVersionResource{Version: "v1", Resource: "pods"},
			Namespace: "default",
		}}
		rw := NewResourceWatcher("rw-fake-dyn", c, hub, dynClient, cfgs, nil)
		rw.Start(ctx)

		go func() {
			time.Sleep(50 * time.Millisecond)
			obj := &unstructured.Unstructured{}
			obj.SetName("nginx")
			obj.SetNamespace("default")
			obj.SetResourceVersion("1")
			fw.Add(obj)

			time.Sleep(50 * time.Millisecond)
			fw.Stop()
		}()

		<-rw.Done()
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			break
		}
		var m Message
		json.Unmarshal(data, &m)
		mu.Lock()
		received = append(received, m)
		mu.Unlock()
	}

	mu.Lock()
	defer mu.Unlock()
	if len(received) == 0 {
		t.Error("expected watch events from fake dynamic client")
	}
}

func TestWatchResource_FakeDynamic_WatchError(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	scheme := runtime.NewScheme()
	dynClient := fake.NewSimpleDynamicClientWithCustomListKinds(scheme, map[schema.GroupVersionResource]string{{Version: "v1", Resource: "pods"}: "PodList"})

	// Return an error from the watch reactor.
	dynClient.PrependWatchReactor("pods", func(action k8stesting.Action) (bool, watch.Interface, error) {
		return true, nil, fmt.Errorf("simulated watch error")
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()

		cfgs := []WatchConfig{{
			GVR:       schema.GroupVersionResource{Version: "v1", Resource: "pods"},
			Namespace: "default",
		}}
		rw := NewResourceWatcher("rw-err", c, hub, dynClient, cfgs, nil)
		rw.Start(ctx)

		// Let it try a few times then cancel.
		time.Sleep(300 * time.Millisecond)
		cancel()
		<-rw.Done()
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	// Read watch error messages.
	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	var gotErr bool
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			break
		}
		var m Message
		json.Unmarshal(data, &m)
		if m.Type == MessageTypeError {
			gotErr = true
		}
	}
	if !gotErr {
		t.Error("expected watch_error messages from failed watch")
	}
}

// === absoluteLifetimeWatchdog ================================================

func TestAbsoluteLifetimeWatchdog_ShortLifetime(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	// Use a WS pair because sendIdleWarning writes to ws conn.
	done := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()

		ts := NewTerminalSession("lt-test", c, hub, TerminalSessionConfig{
			Namespace: "default", PodName: "p",
		}, nil, "user", "pod-exec")

		// Set creation time far enough in the past that the watchdog
		// will trigger immediately (past the max absolute lifetime).
		ts.createdAt = time.Now().Add(-25 * time.Hour)

		childCtx, childCancel := context.WithCancel(ctx)
		ts.cancel = childCancel

		ts.absoluteLifetimeWatchdog(childCtx)
		close(done)
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	// Drain messages (warning + close).
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		_, _, err := conn.ReadMessage()
		if err != nil {
			break
		}
	}

	select {
	case <-done:
		// Good.
	case <-time.After(5 * time.Second):
		t.Error("absoluteLifetimeWatchdog did not complete in time")
	}
}

func TestAbsoluteLifetimeWatchdog_ContextCanceledEarly(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	ts := NewTerminalSession("lt-cancel", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p",
	}, nil, "user", "pod-exec")

	childCtx, childCancel := context.WithCancel(ctx)
	ts.cancel = func() {} // no-op cancel.

	go func() {
		time.Sleep(50 * time.Millisecond)
		childCancel()
	}()

	done := make(chan struct{})
	go func() {
		ts.absoluteLifetimeWatchdog(childCtx)
		close(done)
	}()

	select {
	case <-done:
		// Good.
	case <-time.After(3 * time.Second):
		t.Error("absoluteLifetimeWatchdog did not exit on context cancel")
	}
}

// === HandleWatch through full WS upgrade =====================================

func TestHandleWatch_WS_FullUpgrade(t *testing.T) {
	t.Parallel()
	h := fullHandlers(t)

	r := http.NewServeMux()
	r.HandleFunc("/ws/watch", h.HandleWatch)
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws/watch?resource=pods&version=v1&namespace=default"
	conn := dialWS(t, wsURL)
	time.Sleep(100 * time.Millisecond)
	conn.Close()
}

func TestHandleLogs_WS_FullUpgrade(t *testing.T) {
	t.Parallel()
	h := fullHandlers(t)

	r := http.NewServeMux()
	r.HandleFunc("/ws/logs", h.HandleLogs)
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws/logs?namespace=default&pod=nginx&container=main"
	conn := dialWS(t, wsURL)
	time.Sleep(100 * time.Millisecond)
	conn.Close()
}

// === NewHandlers constructor ========================================

func TestNewHandlers_Defaults(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	cs := kubefake.NewSimpleClientset()
	scheme := runtime.NewScheme()
	dynClient := fake.NewSimpleDynamicClient(scheme)
	km := k8s.NewTestKubeManager(cs, dynClient)

	h := NewHandlers(hub, cs, cs, &rest.Config{Host: "https://localhost:6443"}, dynClient, km)
	if h == nil {
		t.Fatal("NewHandlers returned nil")
	}
	if h.terminalManager == nil {
		t.Error("terminalManager should not be nil")
	}
}

// === sessionContext ==========================================================

func TestSessionContext_WithStopCh(t *testing.T) {
	t.Parallel()
	h := fullHandlers(t)
	stopCh := make(chan struct{})
	h.stopCh = stopCh

	ctx, cancel := h.sessionContext()
	defer cancel()

	// Context should not be done yet.
	select {
	case <-ctx.Done():
		t.Error("context should not be done")
	default:
	}

	// Close stop channel — context should be canceled.
	close(stopCh)
	time.Sleep(50 * time.Millisecond)
	select {
	case <-ctx.Done():
		// Expected.
	case <-time.After(time.Second):
		t.Error("context should be done after stopCh closed")
	}
}

func TestSessionContext_NilStopCh_IntegTest(t *testing.T) {
	t.Parallel()
	h := fullHandlers(t)
	h.stopCh = nil

	ctx, cancel := h.sessionContext()
	defer cancel()

	// Should work fine with nil stopCh.
	select {
	case <-ctx.Done():
		t.Error("context should not be done with nil stopCh")
	default:
	}
}

// === suppressCloseLog ========================================================

func TestSuppressCloseLog_NilConn(t *testing.T) {
	t.Parallel()
	// Should not panic with nil.
	// suppressCloseLog is called with non-nil conn in practice.
	// This verifies it doesn't crash with a valid conn.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		suppressCloseLog(c)
		c.Close()
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	conn.Close()
}

// === HandleExec WS upgrade (gets further into the handler) ===================

func TestHandleExec_WS_FullUpgrade(t *testing.T) {
	t.Parallel()
	h := fullHandlers(t)

	r := http.NewServeMux()
	r.HandleFunc("/ws/exec", h.HandleExec)
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws/exec?namespace=default&pod=nginx&container=main"
	conn := dialWS(t, wsURL)

	// The handler should upgrade, start session setup, and eventually
	// fail on the SPDY exec with a recovered panic.
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	for {
		_, _, err := conn.ReadMessage()
		if err != nil {
			break
		}
	}
}

// === StreamWithReconnect context cancel ======================================

func TestLogStreamer_StartAndStop(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	cs := kubefake.NewSimpleClientset()
	configs := []LogStreamConfig{{
		Namespace:     "default",
		PodName:       "nginx",
		ContainerName: "main",
		Follow:        false,
	}}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()

		ls := NewLogStreamer("ls-start", c, hub, cs, configs, nil)
		ls.Start(ctx)

		// Wait for completion.
		<-ls.Done()
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	// Drain messages.
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	for {
		_, _, err := conn.ReadMessage()
		if err != nil {
			break
		}
	}
}

// === idleTimeoutWatchdog context cancel path =================================

func TestIdleTimeoutWatchdog_ContextCancel(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	ts := NewTerminalSession("idle-ctx", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p",
	}, nil, "user", "pod-exec")

	childCtx, childCancel := context.WithCancel(ctx)

	done := make(chan struct{})
	go func() {
		ts.idleTimeoutWatchdog(childCtx)
		close(done)
	}()

	childCancel()

	select {
	case <-done:
		// Good.
	case <-time.After(3 * time.Second):
		t.Error("idleTimeoutWatchdog did not exit on context cancel")
	}
}

func TestIdleTimeoutWatchdog_DoneCh(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	ts := NewTerminalSession("idle-done", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p",
	}, nil, "user", "pod-exec")

	done := make(chan struct{})
	go func() {
		ts.idleTimeoutWatchdog(ctx)
		close(done)
	}()

	// Close the terminal's done channel.
	close(ts.doneCh)

	select {
	case <-done:
		// Good.
	case <-time.After(3 * time.Second):
		t.Error("idleTimeoutWatchdog did not exit on doneCh close")
	}
}

// === rbacRecheckWatchdog context cancel path =================================

func TestRbacRecheckWatchdog_ContextCancel(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	ts := NewTerminalSession("rbac-ctx", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p",
	}, nil, "user", "pod-exec")

	childCtx, childCancel := context.WithCancel(ctx)
	cs := kubefake.NewSimpleClientset()

	done := make(chan struct{})
	go func() {
		ts.rbacRecheckWatchdog(childCtx, cs)
		close(done)
	}()

	childCancel()

	select {
	case <-done:
		// Good.
	case <-time.After(3 * time.Second):
		t.Error("rbacRecheckWatchdog did not exit on context cancel")
	}
}

func TestRbacRecheckWatchdog_DoneCh(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })

	ts := NewTerminalSession("rbac-done", nil, hub, TerminalSessionConfig{
		Namespace: "default", PodName: "p",
	}, nil, "user", "pod-exec")

	cs := kubefake.NewSimpleClientset()

	done := make(chan struct{})
	go func() {
		ts.rbacRecheckWatchdog(ctx, cs)
		close(done)
	}()

	close(ts.doneCh)

	select {
	case <-done:
		// Good.
	case <-time.After(3 * time.Second):
		t.Error("rbacRecheckWatchdog did not exit on doneCh close")
	}
}
