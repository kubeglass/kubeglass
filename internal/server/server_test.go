// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/api"
	"github.com/kubeglass/kubeglass/internal/config"
)

// testServer creates a minimal Server with a test configuration and registers
// only the health/readiness endpoints (no Kubernetes dependencies). This allows
// us to smoke-test the infrastructure routes in isolation.
func testServer(t *testing.T) *Server {
	t.Helper()

	cfg := &config.AppConfig{
		Environment: "development",
		Port:        0,
		LogLevel:    "info",
		AuthMode:    "local",
	}

	router := http.NewServeMux()
	s := &Server{
		mux:    router,
		router: router,
		config: cfg,
		stopCh: make(chan struct{}),
	}

	router.HandleFunc("GET /healthz", s.handleHealthz)
	router.HandleFunc("GET /readyz", s.handleReadyz)

	return s
}

// TestHandleHealthz verifies the liveness probe endpoint returns a 200 OK JSON
// response with {"status":"ok"}.
func TestHandleHealthz(t *testing.T) {
	t.Parallel()

	s := testServer(t)

	tests := []struct {
		name       string
		method     string
		wantStatus int
		wantBody   string
	}{
		{
			name:       "GET returns 200",
			method:     http.MethodGet,
			wantStatus: http.StatusOK,
			wantBody:   `{"status":"ok"}`,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			req := httptest.NewRequest(tt.method, "/healthz", nil)
			rec := httptest.NewRecorder()

			s.router.ServeHTTP(rec, req)

			if rec.Code != tt.wantStatus {
				t.Errorf("status = %d, want %d", rec.Code, tt.wantStatus)
			}

			ct := rec.Header().Get("Content-Type")
			if ct != "application/json; charset=utf-8" {
				t.Errorf("Content-Type = %q, want %q", ct, "application/json; charset=utf-8")
			}

			if nosniff := rec.Header().Get("X-Content-Type-Options"); nosniff != "nosniff" {
				t.Errorf("X-Content-Type-Options = %q, want %q", nosniff, "nosniff")
			}

			var body map[string]string
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("failed to parse response body: %v", err)
			}
			if body["status"] != "ok" {
				t.Errorf("body status = %q, want %q", body["status"], "ok")
			}
		})
	}
}

// TestHandleReadyz_NoKubeManager verifies the readiness probe behavior when
// no KubeManager is configured (nil). The endpoint should return 503 Service
// Unavailable with a JSON body indicating the kubernetes component is not
// initialized.
func TestHandleReadyz_NoKubeManager(t *testing.T) {
	t.Parallel()

	s := testServer(t)

	req := httptest.NewRequest(http.MethodGet, "/readyz", nil)
	rec := httptest.NewRecorder()

	s.router.ServeHTTP(rec, req)

	if rec.Code != http.StatusServiceUnavailable {
		t.Errorf("status = %d, want %d", rec.Code, http.StatusServiceUnavailable)
	}

	var body map[string]interface{}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("failed to parse response body: %v", err)
	}
	if body["status"] != "not ready" {
		t.Errorf("body status = %q, want %q", body["status"], "not ready")
	}
}

// TestHandleHealthz_MethodNotAllowed verifies that non-GET methods to /healthz
// receive a 405 Method Not Allowed response.
func TestHandleHealthz_MethodNotAllowed(t *testing.T) {
	t.Parallel()

	s := testServer(t)

	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodDelete, http.MethodPatch} {
		t.Run(method, func(t *testing.T) {
			t.Parallel()

			req := httptest.NewRequest(method, "/healthz", nil)
			rec := httptest.NewRecorder()

			s.router.ServeHTTP(rec, req)

			if rec.Code != http.StatusMethodNotAllowed {
				t.Errorf("%s /healthz status = %d, want %d", method, rec.Code, http.StatusMethodNotAllowed)
			}
		})
	}
}

// TestNewServer_SetsDefaults verifies that NewServer correctly initializes
// the HTTP server with production-appropriate defaults.
func TestNewServer_SetsDefaults(t *testing.T) {
	t.Parallel()

	cfg := &config.AppConfig{
		Environment: "development",
		Port:        9090,
		LogLevel:    "info",
		AuthMode:    "local",
	}

	s, err := NewServer(cfg, nil, nil, nil)
	if err != nil {
		t.Fatalf("NewServer returned unexpected error: %v", err)
	}

	if s.router == nil {
		t.Fatal("router should not be nil")
	}

	if s.httpServer == nil {
		t.Fatal("httpServer should not be nil")
	}

	if want := s.config.ListenAddr(); s.httpServer.Addr != want {
		t.Errorf("httpServer.Addr = %q, want %q", s.httpServer.Addr, want)
	}

	if s.httpServer.ReadTimeout != 15*time.Second {
		t.Errorf("ReadTimeout = %v, want 15s", s.httpServer.ReadTimeout)
	}

	if s.httpServer.MaxHeaderBytes != 1<<20 {
		t.Errorf("MaxHeaderBytes = %d, want %d", s.httpServer.MaxHeaderBytes, 1<<20)
	}

	if s.config != cfg {
		t.Error("config reference should match the provided AppConfig")
	}
}

// Every API request runs under the timeout, whatever it asks for: a
// request that says it wants an event stream doesn't escape it.
func TestWithAPITimeout_BoundsEveryRequest(t *testing.T) {
	t.Parallel()
	for _, accept := range []string{"text/event-stream", "application/json"} {
		var timed bool
		h := withAPITimeout(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// http.TimeoutHandler's writer can't flush, and the request
			// carries its deadline.
			_, flushes := w.(http.Flusher)
			_, hasDeadline := r.Context().Deadline()
			timed = !flushes && hasDeadline
		}))
		req := httptest.NewRequest(http.MethodGet, "/api/v1/problems", nil)
		req.Header.Set("Accept", accept)
		h.ServeHTTP(httptest.NewRecorder(), req)
		if !timed {
			t.Errorf("Accept %q: the request ran without the API timeout", accept)
		}
	}
}

// A request past the deadline gets a 503 the page can tell from the API
// server's and a proxy's: an error in the API's format, with its code.
func TestTimeoutAfter_AnswersInTheAPIsFormat(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	defer close(release)
	h := timeoutAfter(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}), 10*time.Millisecond)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/problems", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", rec.Code)
	}
	var body struct{ Error, Message string }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("body %q isn't JSON: %v", rec.Body.String(), err)
	}
	if body.Error != api.ErrCodeRequestTimeout || body.Message != "KubeGlass stopped waiting for the request after 10ms" {
		t.Errorf("body = %+v", body)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", ct)
	}
}

// A handler's own answer, a 503 among them, keeps the type it gave it, or
// none, for the server to find.
func TestTimeoutAfter_KeepsTheHandlersType(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, setType, want string
		code                int
	}{
		{"a 503 of its own", "text/plain; charset=utf-8", "text/plain; charset=utf-8", http.StatusServiceUnavailable},
		{"an untyped answer", "", "", http.StatusOK},
	} {
		h := timeoutAfter(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			if tc.setType != "" {
				w.Header().Set("Content-Type", tc.setType)
			}
			w.WriteHeader(tc.code)
			_, _ = w.Write([]byte("busy"))
		}), time.Minute)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/problems", nil))
		if rec.Code != tc.code || rec.Header().Get("Content-Type") != tc.want {
			t.Errorf("%s: %d %q, want %d %q", tc.name, rec.Code, rec.Header().Get("Content-Type"), tc.code, tc.want)
		}
	}
}

// A file upload, whose body can take minutes to arrive, and a download,
// which streams, skip the API timeout, and their handlers can move the
// server's read deadline (as the upload handler does once it has checked
// the request); other requests keep the API timeout.
func TestWithAPITimeouts_FileTransfers(t *testing.T) {
	t.Parallel()
	router := http.NewServeMux()
	received := make(chan string, 1)
	router.HandleFunc(api.FileUploadPattern, func(w http.ResponseWriter, r *http.Request) {
		if _, ok := r.Context().Deadline(); ok {
			t.Error("the upload got the API timeout")
		}
		if err := http.NewResponseController(w).SetReadDeadline(time.Now().Add(time.Minute)); err != nil {
			t.Errorf("the upload handler can't move the read deadline: %v", err)
		}
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("reading the upload: %v", err)
		}
		received <- string(body)
		w.WriteHeader(http.StatusCreated)
	})
	router.HandleFunc(api.FileDownloadPattern, func(w http.ResponseWriter, _ *http.Request) {
		// Streamed as it comes, not held until the end.
		if _, flushes := w.(http.Flusher); !flushes {
			t.Error("a download ran under the API timeout")
		}
		_, _ = w.Write([]byte("file"))
	})
	router.HandleFunc("POST /api/v1/apply", func(w http.ResponseWriter, _ *http.Request) {
		if _, flushes := w.(http.Flusher); flushes {
			t.Error("an apply ran without the API timeout")
		}
	})
	srv := httptest.NewUnstartedServer(withAPITimeouts(router, nil, routedTo(router, api.FileUploadPattern, api.FileDownloadPattern))(router))
	srv.Config.ReadTimeout = 300 * time.Millisecond
	srv.Start()
	defer srv.Close()

	// The body arrives over twice the read timeout.
	pr, pw := io.Pipe()
	go func() {
		for range 4 {
			time.Sleep(150 * time.Millisecond)
			_, _ = pw.Write([]byte("part,"))
		}
		_ = pw.Close()
	}()
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/namespaces/shop/pods/web-1/files/upload", pr)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("upload: status %d, want 201", resp.StatusCode)
	}
	if got := <-received; got != "part,part,part,part," {
		t.Errorf("the handler read %q", got)
	}

	resp, err = srv.Client().Get(srv.URL + "/api/v1/namespaces/shop/pods/web-1/files/download?container=app&path=/tmp/a")
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	_ = resp.Body.Close()

	resp, err = srv.Client().Post(srv.URL+"/api/v1/apply", "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	_ = resp.Body.Close()
}

// Startup removes terminal-snapshots.bolt, which can hold local shells'
// scrollback, and a data directory without one is fine.
func TestRemoveTerminalSnapshots(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	path := filepath.Join(dir, terminalSnapshotsFile)
	if err := os.WriteFile(path, []byte("scrollback"), 0o600); err != nil {
		t.Fatal(err)
	}
	keep := filepath.Join(dir, "kubeglass.db")
	if err := os.WriteFile(keep, []byte("store"), 0o600); err != nil {
		t.Fatal(err)
	}

	removeTerminalSnapshots(dir)
	if _, err := os.Stat(path); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("the snapshots file is still there: %v", err)
	}
	if _, err := os.Stat(keep); err != nil {
		t.Errorf("the store went too: %v", err)
	}

	removeTerminalSnapshots(dir) // nothing left to remove
	removeTerminalSnapshots("")  // no data directory
}

// A route with a deadline of its own runs under it, and its 503 names it;
// other routes keep the API's.
func TestWithAPITimeouts_PerRoute(t *testing.T) {
	t.Parallel()
	router := http.NewServeMux()
	deadlines := make(chan time.Duration, 2)
	report := func(_ http.ResponseWriter, r *http.Request) {
		dl, _ := r.Context().Deadline()
		deadlines <- time.Until(dl).Round(time.Second)
	}
	router.HandleFunc("GET /api/v1/helm/charts/values", report)
	router.HandleFunc("GET /api/v1/problems", report)
	h := withAPITimeouts(router, map[string]time.Duration{"GET /api/v1/helm/charts/values": 50 * time.Second}, func(*http.Request) bool { return false })(router)

	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/helm/charts/values?chart=x", nil))
	if got := <-deadlines; got != 50*time.Second {
		t.Errorf("values ran with %s to go, want 50s", got)
	}
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/v1/problems", nil))
	if got := <-deadlines; got != apiRequestTimeout {
		t.Errorf("problems ran with %s to go, want %s", got, apiRequestTimeout)
	}

	release := make(chan struct{})
	defer close(release)
	slow := http.NewServeMux()
	slow.HandleFunc("GET /api/v1/helm/charts/readme", func(http.ResponseWriter, *http.Request) { <-release })
	h = withAPITimeouts(slow, map[string]time.Duration{"GET /api/v1/helm/charts/readme": 20 * time.Millisecond}, func(*http.Request) bool { return false })(slow)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/helm/charts/readme", nil))
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "after 20ms") {
		t.Errorf("a readme past its deadline: %d %s", rec.Code, rec.Body)
	}
}

// Every route in api.RouteTimeouts is one the server has, and each answers
// before a proxy's 60 seconds.
func TestRouteTimeoutsAreRoutes(t *testing.T) {
	t.Parallel()
	s, _, _ := chainServer(t)
	for pattern, d := range api.RouteTimeouts {
		method, path, _ := strings.Cut(pattern, " ")
		path = strings.NewReplacer("{namespace}", "shop", "{name}", "web").Replace(path)
		if _, got := s.apiMux.Handler(httptest.NewRequest(method, path, nil)); got != pattern {
			t.Errorf("%s: %s %s is served by %q", pattern, method, path, got)
		}
		if d <= apiRequestTimeout || d > api.LongestRouteTimeout {
			t.Errorf("%s: %s, want more than %s and at most %s", pattern, d, apiRequestTimeout, api.LongestRouteTimeout)
		}
	}
}
