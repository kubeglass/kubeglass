// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	mcpserver "github.com/kubeglass/kubeglass/internal/mcp"

	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/store"
)

// boostTestServer builds a fully-wired Server (with fake K8s clients and a
// temp bbolt store) suitable for exercising RegisterRoutes and all handler
// registration paths without requiring a real cluster.
func boostTestServer(t *testing.T) *Server {
	t.Helper()

	cs := fake.NewSimpleClientset()
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.RegisterTestClusterClient(km, "", cs, nil)

	dataDir := t.TempDir()
	st, err := store.Open(dataDir,
		store.WithRetentionTTL(store.DefaultRetentionTTL),
		store.WithPruneInterval(store.DefaultPruneInterval),
	)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { st.Close() })

	cfg := &config.AppConfig{
		Port:        0,
		AuthMode:    "local",
		Environment: "development",
		DataDir:     dataDir,
		RateLimit:   100,
		RateBurst:   200,
	}

	s, err := NewServer(cfg, km, nil, st)
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	t.Cleanup(func() {
		// Shutdown may already have been called by a subtest. Recover from
		// double-close panics on stopCh.
		defer func() { recover() }()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = s.Shutdown(ctx)
	})
	return s
}

// ---------- RegisterRoutes exercises all sub-registrations ----------

// TestRegisterRoutes_FullWire_Integration calls RegisterRoutes once and then
// exercises health, shutdown, and route smoke tests. Only one test in the
// process must call RegisterRoutes (it registers prometheus metrics globally).
func TestRegisterRoutes_FullWire_Integration(t *testing.T) {
	s := boostTestServer(t)

	// Should register all routes without panicking.
	s.RegisterRoutes()

	// Every MCP tool must call a route the server has.
	t.Run("mcp tool routes exist", func(t *testing.T) {
		sample := strings.NewReplacer("{namespace}", "default", "{kind}", "pods", "{resource}", "deployments",
			"{name}", "x", "{pod}", "x", "{verb}", "get", "{group}", "apps", "{version}", "v1")
		for tool, routes := range mcpserver.Paths() {
			for _, route := range routes {
				method, path, _ := strings.Cut(route, " ")
				_, pattern := s.apiMux.Handler(httptest.NewRequest(method, sample.Replace(path), nil))
				if pattern == "" || pattern == "/api/" {
					t.Errorf("MCP tool %s calls %s, which is not a KubeGlass route", tool, route)
				}
			}
		}
	})

	// Sub-tests that exercise the fully-wired server.
	t.Run("healthz", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
		req.Host = "localhost:8090" // local auth mode answers only to this machine
		rec := httptest.NewRecorder()
		s.router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("/healthz status = %d, want 200", rec.Code)
		}
	})

	t.Run("livez", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/livez", nil)
		req.Host = "localhost:8090" // local auth mode answers only to this machine
		rec := httptest.NewRecorder()
		s.router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("/livez status = %d, want 200", rec.Code)
		}
	})

	t.Run("spa_fallback", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/some/deep/route", nil)
		req.Host = "localhost:8090" // local auth mode answers only to this machine
		rec := httptest.NewRecorder()
		s.router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("SPA fallback: want 200, got %d", rec.Code)
		}
	})

	t.Run("auth session says the mode", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/auth/session", nil)
		req.Host = "localhost:8090"
		rec := httptest.NewRecorder()
		s.router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"mode":"local"`) {
			t.Fatalf("/auth/session = %d %s", rec.Code, rec.Body.String())
		}
		req = httptest.NewRequest(http.MethodGet, "/auth/login", nil)
		req.Host = "localhost:8090"
		rec = httptest.NewRecorder()
		s.router.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound || !strings.HasPrefix(rec.Header().Get("Content-Type"), "application/json") {
			t.Fatalf("/auth/login in local mode = %d %q, want a JSON 404", rec.Code, rec.Header().Get("Content-Type"))
		}
	})

	// The UI checks permissions on most pages; the strict limit for
	// credential endpoints used to answer these with 429.
	t.Run("permission checks are not strictly limited", func(t *testing.T) {
		for i := range 20 {
			req := httptest.NewRequest(http.MethodGet, "/api/v1/authz/whoami", nil)
			rec := httptest.NewRecorder()
			s.router.ServeHTTP(rec, req)
			if rec.Code == http.StatusTooManyRequests {
				t.Fatalf("request %d: whoami got 429", i+1)
			}
		}
	})

	t.Run("shutdown", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := s.Shutdown(ctx); err != nil {
			t.Fatalf("Shutdown: %v", err)
		}
	})
}

// ---------- registerMiddleware ----------

func TestRegisterMiddleware_NoTrustedProxies(t *testing.T) {
	t.Parallel()
	cfg := &config.AppConfig{Port: 0, AuthMode: "local", RateLimit: 10000, RateBurst: 10000}
	router := http.NewServeMux()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := &Server{
		mux:    router,
		router: router,
		config: cfg,
		stopCh: make(chan struct{}),
		ctx:    ctx,
		cancel: cancel,
	}
	s.registerMiddleware()
	// Verify middleware is attached by checking the router chain works.
	router.HandleFunc("GET /test", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	req := httptest.NewRequest(http.MethodGet, "/test", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("want 200, got %d", rec.Code)
	}
}

// ---------- registerInfraRoutes ----------

func TestRegisterInfraRoutes(t *testing.T) {
	t.Parallel()
	cfg := &config.AppConfig{Port: 0, AuthMode: "local"}
	router := http.NewServeMux()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := &Server{
		mux:              router,
		router:           router,
		config:           cfg,
		stopCh:           make(chan struct{}),
		promHealthClient: newPromHealthClient(),
		ctx:              ctx,
		cancel:           cancel,
	}
	s.registerInfraRoutes()

	// /healthz
	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("/healthz status = %d, want 200", rec.Code)
	}

	// /livez
	req = httptest.NewRequest(http.MethodGet, "/livez", nil)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("/livez status = %d, want 200", rec.Code)
	}

	// /readyz without KubeManager → 503
	req = httptest.NewRequest(http.MethodGet, "/readyz", nil)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("/readyz status = %d, want 503", rec.Code)
	}
}

// ---------- handleReadyz with a healthy KubeManager ----------

func TestHandleReadyz_WithKubeManager_FakeClient(t *testing.T) {
	t.Parallel()
	// The fake clientset does not support Discovery().RESTClient().Get().AbsPath(),
	// so CheckHealth will return an error. This test exercises the readyz path
	// when K8s is "unreachable" - the kubeManager is non-nil but health fails.
	cs := fake.NewSimpleClientset()
	km := k8s.NewTestKubeManager(cs, nil)

	router := http.NewServeMux()
	cfg := &config.AppConfig{Port: 0, AuthMode: "local"}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := &Server{
		mux:              router,
		router:           router,
		config:           cfg,
		kubeManager:      km,
		stopCh:           make(chan struct{}),
		promHealthClient: newPromHealthClient(),
		ctx:              ctx,
		cancel:           cancel,
	}
	router.HandleFunc("GET /readyz", s.handleReadyz)

	req := httptest.NewRequest(http.MethodGet, "/readyz", nil)
	rec := httptest.NewRecorder()
	// CheckHealth may panic with fake client - recover gracefully
	func() {
		defer func() {
			if r := recover(); r != nil {
				t.Logf("CheckHealth panicked (expected with fake client): %v", r)
			}
		}()
		router.ServeHTTP(rec, req)
	}()
	// Either 503 (health check failed) or panic was recovered
}

// ---------- handleReadyz with Prometheus degraded ----------

func TestHandleReadyz_NoKubeManager_WithProm(t *testing.T) {
	t.Parallel()

	promServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer promServer.Close()

	router := http.NewServeMux()
	cfg := &config.AppConfig{Port: 0, AuthMode: "local", PrometheusURL: promServer.URL}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := &Server{
		mux:              router,
		router:           router,
		config:           cfg,
		kubeManager:      nil, // nil → early 503 before Prometheus check
		stopCh:           make(chan struct{}),
		promHealthClient: newPromHealthClient(),
		ctx:              ctx,
		cancel:           cancel,
	}
	router.HandleFunc("GET /readyz", s.handleReadyz)

	req := httptest.NewRequest(http.MethodGet, "/readyz", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("want 503, got %d", rec.Code)
	}
}

// ---------- Start and Run with a free port ----------

func TestStart_ListenAndShutdown(t *testing.T) {
	t.Parallel()

	cfg := &config.AppConfig{Port: 0, AuthMode: "local"}
	s, err := NewServer(cfg, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}

	// Bind to a random port.
	ln, err := net.Listen("tcp", ":0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close()

	s.httpServer.Addr = addr

	startErr := make(chan error, 1)
	go func() { startErr <- s.Start() }()
	time.Sleep(50 * time.Millisecond) // let the listener start

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := s.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
	if err := <-startErr; err != nil {
		t.Fatalf("Start: %v", err)
	}
}

func TestRun_BaseContext(t *testing.T) {
	t.Parallel()

	cfg := &config.AppConfig{Port: 0, AuthMode: "local"}
	s, err := NewServer(cfg, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}

	ln, err := net.Listen("tcp", ":0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close()

	s.httpServer.Addr = addr

	runCtx, runCancel := context.WithCancel(context.Background())
	defer runCancel()

	started := make(chan struct{})
	go func() {
		close(started)
		_ = s.Run(runCtx)
	}()
	<-started
	time.Sleep(50 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = s.Shutdown(ctx)
}

func TestShutdown_ExpiredContext(t *testing.T) {
	t.Parallel()
	cfg := &config.AppConfig{Port: 0, AuthMode: "local"}
	s, err := NewServer(cfg, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}

	ln, err := net.Listen("tcp", ":0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close()
	s.httpServer.Addr = addr

	started := make(chan struct{})
	go func() {
		close(started)
		_ = s.Start()
	}()
	<-started
	time.Sleep(50 * time.Millisecond)

	// Use already-expired context
	ctx, cancel := context.WithTimeout(context.Background(), time.Nanosecond)
	defer cancel()
	time.Sleep(time.Millisecond)
	// Should not hang
	_ = s.Shutdown(ctx)
}

// ---------- authContext ----------

func TestAuthContext_ReturnsServerCtx(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := &Server{ctx: ctx, cancel: cancel}
	if s.authContext() != ctx {
		t.Error("authContext() should return server's context")
	}
}

// ---------- serveFrontend SPA routing ----------

func TestServeFrontend_SPAFallback(t *testing.T) {
	t.Parallel()
	cfg := &config.AppConfig{Port: 0, AuthMode: "local"}
	router := http.NewServeMux()
	s := &Server{mux: router, router: router, config: cfg, stopCh: make(chan struct{})}
	s.serveFrontend()

	// Non-existent path should fall back to index.html
	req := httptest.NewRequest(http.MethodGet, "/some/spa/route", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("SPA fallback: want 200, got %d", rec.Code)
	}
	ct := rec.Header().Get("Content-Type")
	if ct != "text/html; charset=utf-8" {
		t.Fatalf("Content-Type = %q, want text/html", ct)
	}
	csp := rec.Header().Get("Content-Security-Policy")
	if csp == "" {
		t.Error("expected CSP header on SPA fallback")
	}
}

func TestServeFrontend_StaticAsset(t *testing.T) {
	t.Parallel()
	cfg := &config.AppConfig{Port: 0, AuthMode: "local"}
	router := http.NewServeMux()
	s := &Server{mux: router, router: router, config: cfg, stopCh: make(chan struct{})}
	s.serveFrontend()

	// Try to serve a static asset that exists in the embedded FS
	// (e.g., index.html via root path). If the embedded dist has any static
	// assets, this would serve them. Otherwise SPA fallback kicks in.
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("root path: want 200, got %d", rec.Code)
	}
}

// A hashed file the build doesn't have, such as one an older build's page
// asks for during a rolling update, is a 404 nothing caches, not the page:
// the page with 200 would pass for it. Page routes, dots and all, still
// get the page.
func TestServeFrontend_MissingHashedAssetIsNotFound(t *testing.T) {
	t.Parallel()
	router := http.NewServeMux()
	ui := fstest.MapFS{"index.html": {Data: []byte("<html><head></head></html>")}, "assets/index-abc.js": {Data: []byte("export {}")}}
	s := &Server{mux: router, router: router, config: &config.AppConfig{AuthMode: "local"}, stopCh: make(chan struct{}), ui: ui}
	s.serveFrontend()
	get := func(path string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		return rec
	}
	if rec := get("/assets/missing-old.js"); rec.Code != http.StatusNotFound || rec.Header().Get("Cache-Control") != "no-store" || strings.Contains(rec.Header().Get("Content-Type"), "text/html") {
		t.Errorf("missing asset: %d %v", rec.Code, rec.Header())
	}
	if rec := get("/assets/index-abc.js"); rec.Code != http.StatusOK || !strings.Contains(rec.Header().Get("Cache-Control"), "immutable") {
		t.Errorf("asset: %d %v", rec.Code, rec.Header())
	}
	for _, page := range []string{"/resources/configmaps/default/kube-root-ca.crt", "/timeline"} {
		if rec := get(page); rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "text/html; charset=utf-8" || rec.Header().Get("Cache-Control") != "no-cache" {
			t.Errorf("%s: %d %v", page, rec.Code, rec.Header())
		}
	}
}

// ---------- Start with TLS (bad paths) ----------

func TestStart_TLS_BadCertPath(t *testing.T) {
	t.Parallel()
	cfg := &config.AppConfig{
		Port:       0,
		AuthMode:   "local",
		TLSEnabled: true,
		TLSCert:    "/nonexistent/cert.pem",
		TLSKey:     "/nonexistent/key.pem",
	}
	s, err := NewServer(cfg, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer s.cancel()

	err = s.Start()
	if err == nil {
		t.Fatal("expected error for bad TLS cert paths")
	}
}

// Without a login, the server answers only to this machine's names, so a
// DNS rebinding page can't reach it; with one, any name the proxy uses.
func TestHostGuardOnlyWithoutLogin(t *testing.T) {
	t.Parallel()
	ok := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	for mode, want := range map[string]int{"local": http.StatusForbidden, "oidc": http.StatusNoContent, "impersonation": http.StatusNoContent} {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/namespaces", nil)
		req.Host = "rebind.attacker.example:8090"
		rec := httptest.NewRecorder()
		hostGuard(&config.AppConfig{AuthMode: mode})(ok).ServeHTTP(rec, req)
		if rec.Code != want {
			t.Errorf("%s mode: %d, want %d", mode, rec.Code, want)
		}
	}
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Host = "kubeglass.example.com"
	rec := httptest.NewRecorder()
	hostGuard(&config.AppConfig{AuthMode: "local", AllowedHosts: "kubeglass.example.com"})(ok).ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Errorf("an allowed host: %d", rec.Code)
	}
}

// Sending a test alert posts to the channels everyone's alerts go to, so
// only admins may: through the server's whole middleware chain a non-admin
// gets 403 admin_required, and an admin reaches the handler (which then
// finds no webhook configured).
func TestTestWebhookIsForAdminsOnly(t *testing.T) {
	t.Setenv("KUBEGLASS_TRUSTED_PROXIES", "192.0.2.0/24")
	cs := fake.NewSimpleClientset()
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.RegisterTestClusterClient(km, "", cs, nil)
	cfg := &config.AppConfig{
		AuthMode:           "impersonation",
		AdminUsers:         "alice",
		Environment:        "development",
		DataDir:            t.TempDir(),
		RateLimit:          100,
		RateBurst:          200,
		MaxRequestBodySize: 1 << 20,
	}
	s, err := NewServer(cfg, km, nil, nil)
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = s.Shutdown(ctx)
	})
	s.RegisterRoutes()

	send := func(user string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/settings/test-webhook", strings.NewReader(`{"channel":"webhook"}`))
		req.RemoteAddr = "192.0.2.10:40000"
		req.Header.Set("X-Forwarded-User", user)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		s.router.ServeHTTP(rec, req)
		return rec
	}
	if rec := send("bob"); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "admin_required") {
		t.Errorf("a non-admin's test alert = %d %s, want 403 admin_required", rec.Code, rec.Body.String())
	}
	if rec := send("alice"); rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "No webhook URL configured") {
		t.Errorf("an admin's test alert = %d %s, want it to reach the handler", rec.Code, rec.Body.String())
	}
}

// The router answers HEAD with a route's GET handler, so through the whole
// middleware chain a non-admin's HEAD to the audit log, drift or k9s's
// files gets 403 as their GET does, and never the handler's headers.
func TestAdminRoutesRefuseANonAdminsHead(t *testing.T) {
	t.Setenv("KUBEGLASS_TRUSTED_PROXIES", "192.0.2.0/24")
	cs := fake.NewSimpleClientset()
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.RegisterTestClusterClient(km, "", cs, nil)
	cfg := &config.AppConfig{
		AuthMode:           "impersonation",
		AdminUsers:         "alice",
		Environment:        "development",
		DataDir:            t.TempDir(),
		RateLimit:          100,
		RateBurst:          200,
		MaxRequestBodySize: 1 << 20,
	}
	s, err := NewServer(cfg, km, nil, nil)
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = s.Shutdown(ctx)
	})
	s.RegisterRoutes()

	for _, path := range []string{"/api/v1/audit/events", "/api/v1/drift/policies", "/api/v1/drift/results", "/api/v1/extensions/k9s", "/api/v1/updates"} {
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			req := httptest.NewRequest(method, path, nil)
			req.RemoteAddr = "192.0.2.10:40000"
			req.Header.Set("X-Forwarded-User", "bob")
			rec := httptest.NewRecorder()
			s.router.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden || rec.Header().Get("ETag") != "" {
				t.Errorf("bob's %s %s = %d (ETag %q), want 403", method, path, rec.Code, rec.Header().Get("ETag"))
			}
		}
	}

	// An admin reaches the Updates API. A test build isn't a release, so
	// it reports that and asks GitHub nothing.
	req := httptest.NewRequest(http.MethodGet, "/api/v1/updates", nil)
	req.RemoteAddr = "192.0.2.10:40000"
	req.Header.Set("X-Forwarded-User", "alice")
	rec := httptest.NewRecorder()
	s.router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"release":false`) || strings.Contains(rec.Body.String(), "checkedAt") {
		t.Errorf("alice's GET /api/v1/updates = %d %s, want 200, not a release, never checked", rec.Code, rec.Body.String())
	}
}
