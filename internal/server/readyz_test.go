// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
)

// readyzServer is a Server whose API server answers /healthz after
// apiDelay, with promURL as its Prometheus, and its probes registered.
func readyzServer(t *testing.T, apiDelay time.Duration, promURL string) *Server {
	t.Helper()
	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(apiDelay):
		case <-r.Context().Done():
			return
		}
		_, _ = io.WriteString(w, "ok")
	}))
	t.Cleanup(apiServer.Close)
	cs, err := kubernetes.NewForConfig(&rest.Config{Host: apiServer.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	router := http.NewServeMux()
	s := &Server{
		mux:              router,
		router:           router,
		config:           &config.AppConfig{AuthMode: "oidc", PrometheusURL: promURL},
		kubeManager:      k8s.NewTestKubeManager(cs, nil),
		stopCh:           make(chan struct{}),
		promHealthClient: newPromHealthClient(),
		ctx:              ctx,
		cancel:           cancel,
	}
	s.registerInfraRoutes()
	return s
}

// hungListener accepts connections and never answers, as a Prometheus
// that hangs does.
func hungListener(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var conns []net.Conn
	t.Cleanup(func() {
		_ = ln.Close()
		mu.Lock()
		defer mu.Unlock()
		for _, c := range conns {
			_ = c.Close()
		}
	})
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			conns = append(conns, c)
			mu.Unlock()
		}
	}()
	return "http://" + ln.Addr().String()
}

// readyz calls /readyz the way the kubelet does, giving up after timeout.
func readyz(t *testing.T, s *Server, timeout time.Duration) (int, map[string]any, time.Duration) {
	t.Helper()
	srv := httptest.NewServer(s.router)
	defer srv.Close()
	client := &http.Client{Timeout: timeout}
	start := time.Now()
	resp, err := client.Get(srv.URL + "/readyz")
	took := time.Since(start)
	if err != nil {
		t.Fatalf("/readyz after %v: %v", took.Round(time.Millisecond), err)
	}
	defer resp.Body.Close()
	var body map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, body, took
}

func component(body map[string]any, name string) string {
	c, _ := body["components"].(map[string]any)
	v, _ := c[name].(string)
	return v
}

// A Prometheus that hangs, or that a NetworkPolicy keeps out, doesn't
// hold up the readiness probe: the chart's gives it 3 seconds, and a pod
// that misses them leaves the Service.
func TestReadyz_HungPrometheusDoesNotHoldItUp(t *testing.T) {
	t.Parallel()
	s := readyzServer(t, 0, hungListener(t))
	code, body, took := readyz(t, s, 3*time.Second)
	if code != http.StatusOK || took > time.Second {
		t.Fatalf("/readyz answered %d after %v, want 200 within 1s: %v", code, took.Round(time.Millisecond), body)
	}
}

// An API server that doesn't answer fails the probe before the chart's
// 3-second timeout, with a 503 that says what is wrong.
func TestReadyz_SlowAPIServerFailsInsideTheProbeTimeout(t *testing.T) {
	t.Parallel()
	s := readyzServer(t, time.Minute, "")
	code, body, took := readyz(t, s, 3*time.Second)
	if code != http.StatusServiceUnavailable || component(body, "kubernetes") != "unreachable" {
		t.Fatalf("/readyz answered %d %v, want 503 with kubernetes unreachable", code, body)
	}
	if took > 2500*time.Millisecond {
		t.Errorf("/readyz took %v, want about 2s", took.Round(time.Millisecond))
	}
}

// syncBuffer is a log destination tests can read while the server writes.
type syncBuffer struct {
	mu sync.Mutex
	b  strings.Builder
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// /readyz reports the last background check of Prometheus: degraded while
// it doesn't answer, ok once it does. The first failure is logged once,
// with what to change in the chart.
func TestReadyz_ReportsTheLastPrometheusCheck(t *testing.T) {
	var logs syncBuffer
	saved := log.Logger
	log.Logger = zerolog.New(&logs)
	t.Cleanup(func() { log.Logger = saved })

	var healthy sync.Mutex
	up := false
	prom := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		healthy.Lock()
		defer healthy.Unlock()
		if !up {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, _ = io.WriteString(w, "Prometheus Server is Healthy.")
	}))
	t.Cleanup(prom.Close)
	s := readyzServer(t, 0, prom.URL)

	// The first check runs as the routes are registered.
	deadline := time.Now().Add(5 * time.Second)
	for {
		code, body, _ := readyz(t, s, 3*time.Second)
		if component(body, "prometheus") == "unavailable" {
			if code != http.StatusOK || body["status"] != "degraded" {
				t.Fatalf("/readyz answered %d %v, want 200 degraded", code, body)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("/readyz still says %v", body)
		}
		time.Sleep(20 * time.Millisecond)
	}
	s.checkPrometheus(context.Background())
	s.checkPrometheus(context.Background())
	if n := strings.Count(logs.String(), "networkPolicy.additionalEgress"); n != 1 {
		t.Errorf("the failing check was logged %d times, want once naming networkPolicy.additionalEgress:\n%s", n, logs.String())
	}

	healthy.Lock()
	up = true
	healthy.Unlock()
	s.checkPrometheus(context.Background())
	if code, body, _ := readyz(t, s, 3*time.Second); code != http.StatusOK || body["status"] != "ready" || component(body, "prometheus") != "ok" {
		t.Errorf("/readyz answered %d %v, want 200 ready with prometheus ok", code, body)
	}
}
