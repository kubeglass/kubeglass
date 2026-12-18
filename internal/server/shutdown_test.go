// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/store"
)

// waitRecorder stands in for the Helm handler: it notes what shutdown had
// done when it was asked to wait, and how long it was given.
type waitRecorder struct {
	s                   *Server
	readyz              int
	storeOpen           bool
	stopAt, ctxDeadline time.Time
}

func (w *waitRecorder) Wait(ctx context.Context, stopAt time.Time) int {
	rec := httptest.NewRecorder()
	w.s.handleReadyz(rec, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	w.readyz = rec.Code
	_, err := w.s.store.ListDriftPolicies()
	w.storeOpen = err == nil
	w.stopAt = stopAt
	w.ctxDeadline, _ = ctx.Deadline()
	return 0
}

// Shutdown fails readiness first and serves on for its delay, requests
// included, then stops serving, waits for running Helm operations,
// stopping them a few seconds before its deadline, and closes the store
// last. The delay is part of the deadline.
func TestShutdownOrder(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	const delay = 600 * time.Millisecond
	// What requests rely on, as the list cache, stops with them.
	stoppedServing := make(chan time.Time, 1)
	s, err := NewServer(&config.AppConfig{AuthMode: "local", DataDir: dir}, nil, nil, st,
		WithShutdownDelay(delay), WithOnStopServing(func() { stoppedServing <- time.Now() }))
	if err != nil {
		t.Fatal(err)
	}
	waiter := &waitRecorder{s: s}
	s.helm = waiter
	// A request that runs until its context ends, as a long list does.
	inFlight := make(chan struct{})
	ended := make(chan time.Time, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /readyz", s.handleReadyz)
	mux.HandleFunc("GET /slow", func(w http.ResponseWriter, r *http.Request) {
		close(inFlight)
		<-r.Context().Done()
		ended <- time.Now()
	})
	s.httpServer.Handler = mux
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	url := "http://" + ln.Addr().String()
	// main serves with the signal's context, which ends at SIGTERM.
	signaled, signal := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() { served <- s.Serve(signaled, ln) }()
	go func() {
		if resp, err := http.Get(url + "/slow"); err == nil {
			_ = resp.Body.Close()
		}
	}()
	<-inFlight

	signal()
	deadline := time.Now().Add(20 * time.Second)
	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()
	began := time.Now()
	shut := make(chan error, 1)
	go func() { shut <- s.Shutdown(ctx) }()

	// During the delay: not ready, and still serving.
	time.Sleep(delay / 3)
	resp, err := http.Get(url + "/readyz")
	if err != nil {
		t.Fatalf("not serving during the delay: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable || !strings.Contains(string(body), "shutting down") {
		t.Errorf("readyz during the delay = %d %s, want 503, shutting down", resp.StatusCode, body)
	}
	select {
	case <-ended:
		t.Error("the request in flight ended with the signal, before the delay did")
	case <-stoppedServing:
		t.Error("what requests rely on stopped before the delay ended")
	default:
	}

	if err := <-shut; err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
	if at := <-ended; at.Sub(began) < delay {
		t.Errorf("the request in flight ended %s into shutdown, before the %s delay", at.Sub(began), delay)
	}
	select {
	case at := <-stoppedServing:
		if at.Sub(began) < delay {
			t.Errorf("what requests rely on stopped %s into shutdown, before the %s delay", at.Sub(began), delay)
		}
	default:
		t.Error("shutdown didn't stop what requests rely on")
	}
	if waiter.readyz != http.StatusServiceUnavailable {
		t.Errorf("readyz while waiting for Helm = %d, want 503", waiter.readyz)
	}
	if !waiter.storeOpen {
		t.Error("the store was closed before Helm operations ended")
	}
	if !waiter.stopAt.Equal(deadline.Add(-helmStopReserve)) || !waiter.ctxDeadline.Equal(deadline.Add(-shutdownStoreReserve)) {
		t.Errorf("Helm stop at %v and wait until %v; deadline %v", waiter.stopAt, waiter.ctxDeadline, deadline)
	}
	if _, err := st.ListDriftPolicies(); err == nil {
		t.Error("the store is still open after shutdown")
	}
	if _, err := http.Get(url + "/readyz"); err == nil || !strings.Contains(err.Error(), "refused") {
		t.Errorf("still serving after shutdown: %v", err)
	}
	if err := <-served; err != nil {
		t.Errorf("Serve: %v", err)
	}
}

// blockingWaiter is Helm operations that don't end before Wait's context does.
type blockingWaiter struct{}

func (blockingWaiter) Wait(ctx context.Context, _ time.Time) int {
	<-ctx.Done()
	return 1
}

// The shutdown's context ending, as on a second Ctrl-C, ends the delay
// and the wait for Helm operations, whatever the deadline.
func TestShutdownStopsWaitingWhenItsContextEnds(t *testing.T) {
	t.Parallel()
	s, err := NewServer(&config.AppConfig{AuthMode: "local", DataDir: t.TempDir()}, nil, nil, nil, WithShutdownDelay(10*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	s.helm = blockingWaiter{}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	time.AfterFunc(200*time.Millisecond, cancel)
	began := time.Now()
	_ = s.Shutdown(ctx)
	if took := time.Since(began); took > 3*time.Second {
		t.Errorf("shutdown took %s after its context ended", took)
	}
}
