// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/config"
)

// newPromHealthClient - constructor tests

func TestNewPromHealthClient(t *testing.T) {
	t.Parallel()
	c := newPromHealthClient()
	if c == nil {
		t.Fatal("expected non-nil client")
	}
	if c.Timeout != promHealthClientTimeout {
		t.Fatalf("expected timeout %v, got %v", promHealthClientTimeout, c.Timeout)
	}
}

// NewServer - error paths

func TestNewServer_Default(t *testing.T) {
	t.Parallel()
	cfg := &config.AppConfig{
		Port:     0,
		AuthMode: "local",
	}
	s, err := NewServer(cfg, nil, nil, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if s == nil {
		t.Fatal("expected non-nil server")
	}
	if s.router == nil {
		t.Fatal("expected non-nil router")
	}
	if s.httpServer == nil {
		t.Fatal("expected non-nil httpServer")
	}
	if s.promHealthClient == nil {
		t.Fatal("expected non-nil promHealthClient")
	}
	// Clean up
	s.cancel()
}

func TestNewServer_ImpersonationWithoutTrustedProxies(t *testing.T) {
	t.Parallel()
	cfg := &config.AppConfig{
		Port:     0,
		AuthMode: "impersonation",
	}
	// Should fail because KUBEGLASS_TRUSTED_PROXIES is not set
	s, err := NewServer(cfg, nil, nil, nil)
	if err == nil {
		s.cancel()
		t.Fatal("expected error for impersonation without trusted proxies")
	}
}

// A KUBEGLASS_TRUSTED_PROXIES entry that isn't a CIDR stops the server:
// skipped, a list of typos left impersonation mode believing
// X-Forwarded-User from any address.
func TestNewServer_RefusesMalformedTrustedProxies(t *testing.T) {
	t.Setenv("KUBEGLASS_TRUSTED_PROXIES", "10.0.0.0/88")
	s, err := NewServer(&config.AppConfig{Port: 0, AuthMode: "impersonation"}, nil, nil, nil)
	if err == nil {
		s.cancel()
		t.Fatal("want the server refused")
	}
	if !strings.Contains(err.Error(), "KUBEGLASS_TRUSTED_PROXIES") || !strings.Contains(err.Error(), "10.0.0.0/88") {
		t.Errorf("error %q should name the variable and the entry", err)
	}
}

func TestNewServer_OIDC_NoIssuer(t *testing.T) {
	t.Parallel()
	cfg := &config.AppConfig{
		Port:     0,
		AuthMode: "oidc",
		// No IssuerURL - should fail OIDC init
	}
	s, err := NewServer(cfg, nil, nil, nil)
	if err == nil {
		s.cancel()
		t.Fatal("expected error for OIDC with empty issuer")
	}
}

// handleReadyz - with Prometheus health check

func TestHandleReadyz_WithPrometheus_OK(t *testing.T) {
	t.Parallel()

	promServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		fmt.Fprint(w, "Prometheus is healthy")
	}))
	defer promServer.Close()

	cfg := &config.AppConfig{
		Port:          0,
		AuthMode:      "local",
		PrometheusURL: promServer.URL,
	}

	router := http.NewServeMux()
	s := &Server{
		mux:              router,
		router:           router,
		config:           cfg,
		stopCh:           make(chan struct{}),
		promHealthClient: newPromHealthClient(),
		// kubeManager nil -> will return 503 for k8s check
	}
	router.HandleFunc("GET /readyz", s.handleReadyz)

	req := httptest.NewRequest(http.MethodGet, "/readyz", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)

	// Without KubeManager -> 503
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("want 503 (no KubeManager), got %d", rec.Code)
	}
}

func TestHandleReadyz_WithPrometheus_Unavailable(t *testing.T) {
	t.Parallel()

	// Mock Prometheus that returns 500
	promServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer promServer.Close()

	cfg := &config.AppConfig{
		Port:          0,
		AuthMode:      "local",
		PrometheusURL: promServer.URL,
	}

	router := http.NewServeMux()
	s := &Server{
		mux:              router,
		router:           router,
		config:           cfg,
		stopCh:           make(chan struct{}),
		promHealthClient: newPromHealthClient(),
	}
	router.HandleFunc("GET /readyz", s.handleReadyz)

	req := httptest.NewRequest(http.MethodGet, "/readyz", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("want 503, got %d", rec.Code)
	}
}

// Shutdown - test with minimal server

func TestShutdown_MinimalServer(t *testing.T) {
	t.Parallel()

	cfg := &config.AppConfig{
		Port:     0,
		AuthMode: "local",
	}

	s, err := NewServer(cfg, nil, nil, nil)
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Shutdown should succeed even without any subsystems
	if err := s.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
}

// serveFrontend - exercises the SPA fallback

func TestServeFrontend_Registers(t *testing.T) {
	t.Parallel()
	cfg := &config.AppConfig{
		Port:     0,
		AuthMode: "local",
	}
	router := http.NewServeMux()
	s := &Server{
		mux:    router,
		router: router,
		config: cfg,
		stopCh: make(chan struct{}),
	}

	// Should not panic
	s.serveFrontend()

	// Try root path - should serve index.html (from embedded FS)
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)

	// Should return 200 with HTML content
	if rec.Code != http.StatusOK {
		t.Fatalf("want 200, got %d", rec.Code)
	}
}

// Server fields

func TestServer_HTTPServerTimeouts(t *testing.T) {
	t.Parallel()
	cfg := &config.AppConfig{
		Port:     8090,
		AuthMode: "local",
	}
	s, err := NewServer(cfg, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer s.cancel()

	if s.httpServer.ReadTimeout != serverReadTimeout {
		t.Fatalf("ReadTimeout = %v, want %v", s.httpServer.ReadTimeout, serverReadTimeout)
	}
	if s.httpServer.ReadHeaderTimeout != serverReadHeaderTimeout {
		t.Fatalf("ReadHeaderTimeout = %v, want %v", s.httpServer.ReadHeaderTimeout, serverReadHeaderTimeout)
	}
	if s.httpServer.WriteTimeout != 0 {
		t.Fatalf("WriteTimeout = %v, want 0", s.httpServer.WriteTimeout)
	}
	if s.httpServer.IdleTimeout != serverIdleTimeout {
		t.Fatalf("IdleTimeout = %v, want %v", s.httpServer.IdleTimeout, serverIdleTimeout)
	}
	if s.httpServer.MaxHeaderBytes != serverMaxHeaderBytes {
		t.Fatalf("MaxHeaderBytes = %d, want %d", s.httpServer.MaxHeaderBytes, serverMaxHeaderBytes)
	}
	if want := s.config.ListenAddr(); s.httpServer.Addr != want {
		t.Fatalf("Addr = %s, want %s", s.httpServer.Addr, want)
	}
}
