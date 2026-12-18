// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/gorilla/websocket"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/store"
)

// testUI has the shape of the web UI's build.
var testUI = fstest.MapFS{
	"index.html": {Data: []byte(`<!doctype html><html><head><link rel="icon" type="image/svg+xml" href="/favicon.svg" />` +
		`<link rel="manifest" href="/manifest.webmanifest" /><script type="module" crossorigin src="/assets/index-abc.js"></script>` +
		`<link rel="stylesheet" crossorigin href="/assets/index-abc.css"></head><body><div id="root"></div></body></html>`)},
	"assets/index-abc.js":  {Data: []byte(`import("./PodsPage-def.js",import.meta.url)`)},
	"assets/index-abc.css": {Data: []byte(`@font-face{src:url(./inter-latin-400-normal-ghi.woff2)}`)},
	"favicon.svg":          {Data: []byte(`<svg xmlns="http://www.w3.org/2000/svg"/>`)},
}

// basePathServer is the whole server, routes registered, with fake
// clients, the base path /kubeglass and testUI, listening on a loopback
// port. edit changes its configuration first.
func basePathServer(t *testing.T, edit ...func(*config.AppConfig)) *httptest.Server {
	t.Helper()
	cs := fake.NewSimpleClientset()
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.RegisterTestClusterClient(km, "", cs, nil)
	cfg := &config.AppConfig{
		Port: 0, AuthMode: "local", Environment: "development", DataDir: t.TempDir(),
		RateLimit: 1000, RateBurst: 1000, MaxRequestBodySize: 1 << 20, MaxDynamicBodySize: 5 << 20,
		BasePath: "/kubeglass", MetricsEnabled: true,
	}
	for _, e := range edit {
		e(cfg)
	}
	st, err := store.Open(cfg.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	s, err := NewServer(cfg, km, nil, st)
	if err != nil {
		_ = st.Close()
		t.Fatalf("NewServer: %v", err)
	}
	s.ui = testUI
	s.RegisterRoutes()
	srv := httptest.NewServer(s.router)
	t.Cleanup(func() {
		srv.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = s.Shutdown(ctx)
	})
	return srv
}

func noRedirects() *http.Client {
	return &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func TestBasePath_ServesEverythingUnderIt(t *testing.T) {
	srv := basePathServer(t)
	client := noRedirects()
	get := func(t *testing.T, path string) (*http.Response, string) {
		t.Helper()
		resp, err := client.Get(srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		return resp, string(body)
	}

	t.Run("the page names its files and the base path", func(t *testing.T) {
		for _, path := range []string{"/kubeglass/", "/kubeglass/resources/pods/default", "/kubeglass/index.html"} {
			resp, body := get(t, path)
			if resp.StatusCode != http.StatusOK || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/html") {
				t.Fatalf("%s: HTTP %d %s", path, resp.StatusCode, resp.Header.Get("Content-Type"))
			}
			for _, want := range []string{
				`<meta name="kubeglass-base-path" content="/kubeglass">`,
				`<meta name="kubeglass-mode" content="live">`,
				`src="/kubeglass/assets/index-abc.js"`,
				`href="/kubeglass/assets/index-abc.css"`,
				`href="/kubeglass/favicon.svg"`,
				`href="/kubeglass/manifest.webmanifest"`,
			} {
				if !strings.Contains(body, want) {
					t.Errorf("%s lacks %s:\n%s", path, want, body)
				}
			}
			if csp := resp.Header.Get("Content-Security-Policy"); !strings.Contains(csp, "script-src 'self';") || !strings.Contains(csp, "base-uri 'none'") {
				t.Errorf("CSP = %q, want the UI's policy", csp)
			}
		}
	})

	t.Run("static files", func(t *testing.T) {
		resp, body := get(t, "/kubeglass/assets/index-abc.js")
		if resp.StatusCode != http.StatusOK || !strings.Contains(body, "import.meta.url") || !strings.Contains(resp.Header.Get("Cache-Control"), "immutable") {
			t.Errorf("an asset: HTTP %d %q, Cache-Control %q", resp.StatusCode, body, resp.Header.Get("Cache-Control"))
		}
		if resp, _ := get(t, "/kubeglass/favicon.svg"); resp.StatusCode != http.StatusOK {
			t.Errorf("the icon: HTTP %d", resp.StatusCode)
		}
	})

	t.Run("the API, sign-in and their cookies", func(t *testing.T) {
		resp, body := get(t, "/kubeglass/api/v1/authz/whoami")
		if resp.StatusCode != http.StatusOK || !strings.HasPrefix(resp.Header.Get("Content-Type"), "application/json") {
			t.Fatalf("whoami: HTTP %d %s", resp.StatusCode, body)
		}
		// The tab's session cookie is for the host, named for the base path.
		want := "kubeglass-session-id" + config.CookieSuffix("/kubeglass")
		var found *http.Cookie
		for _, c := range resp.Cookies() {
			if c.Name == want {
				found = c
			}
		}
		if found == nil || found.Path != "/" {
			t.Errorf("cookies %v, want %s with Path=/", resp.Cookies(), want)
		}
		if resp, body := get(t, "/kubeglass/auth/session"); resp.StatusCode != http.StatusOK || !strings.Contains(body, `"mode":"local"`) {
			t.Errorf("/kubeglass/auth/session: HTTP %d %s", resp.StatusCode, body)
		}
		if resp, body := get(t, "/kubeglass/api/v1/nope"); resp.StatusCode != http.StatusNotFound || !strings.Contains(body, "No API route for GET /api/v1/nope") {
			t.Errorf("an unknown API path: HTTP %d %s", resp.StatusCode, body)
		}
	})

	t.Run("probes at the root and under the base path, metrics at the root only", func(t *testing.T) {
		for _, path := range []string{"/healthz", "/livez", "/readyz", "/kubeglass/healthz", "/kubeglass/livez", "/kubeglass/readyz"} {
			if resp, body := get(t, path); resp.StatusCode == http.StatusNotFound {
				t.Errorf("%s: HTTP %d %s", path, resp.StatusCode, body)
			}
		}
		if resp, body := get(t, "/metrics"); resp.StatusCode != http.StatusOK || !strings.Contains(body, "# TYPE go_goroutines") {
			t.Errorf("/metrics: HTTP %d %.200s", resp.StatusCode, body)
		}
		// The ingress routes the base path: under it, /metrics would answer anyone who reaches the host.
		if resp, body := get(t, "/kubeglass/metrics"); resp.StatusCode != http.StatusNotFound || strings.Contains(body, "go_goroutines") || !strings.Contains(body, "root of the pod only") {
			t.Errorf("/kubeglass/metrics: HTTP %d %.200s, want a 404", resp.StatusCode, body)
		}
		// A path the server cleans to it goes there, and gets the 404 too.
		for _, path := range []string{"/kubeglass//metrics", "/kubeglass/./metrics", "/kubeglass/x/../metrics"} {
			resp, _ := get(t, path)
			if resp.StatusCode < 300 || resp.StatusCode > 399 || resp.Header.Get("Location") != "/kubeglass/metrics" {
				t.Errorf("%s: HTTP %d to %q, want a redirect to /kubeglass/metrics", path, resp.StatusCode, resp.Header.Get("Location"))
			}
		}
	})

	t.Run("redirects into the base path", func(t *testing.T) {
		for path, want := range map[string]string{"/": "/kubeglass/", "/kubeglass": "/kubeglass/", "/kubeglass/api": "/kubeglass/api/"} {
			resp, _ := get(t, path)
			if resp.StatusCode < 300 || resp.StatusCode > 399 || resp.Header.Get("Location") != want {
				t.Errorf("%s: HTTP %d to %q, want a redirect to %s", path, resp.StatusCode, resp.Header.Get("Location"), want)
			}
		}
	})

	t.Run("nothing else outside it", func(t *testing.T) {
		for _, path := range []string{"/api/v1/authz/whoami", "/auth/session", "/resources/pods", "/assets/index-abc.js", "/favicon.svg"} {
			if resp, body := get(t, path); resp.StatusCode != http.StatusNotFound || !strings.Contains(body, "/kubeglass/") {
				t.Errorf("%s: HTTP %d %s, want a 404 that names /kubeglass/", path, resp.StatusCode, body)
			}
		}
	})

	t.Run("WebSockets", func(t *testing.T) {
		ws := "ws" + strings.TrimPrefix(srv.URL, "http")
		conn, resp, err := websocket.DefaultDialer.Dial(ws+"/kubeglass/ws/watch?resource=pods&namespace=default&sid=basepath-test", nil)
		if err != nil {
			status := 0
			if resp != nil {
				status = resp.StatusCode
			}
			t.Fatalf("/kubeglass/ws/watch: %v (HTTP %d)", err, status)
		}
		_ = conn.Close()
		_, resp, err = websocket.DefaultDialer.Dial(ws+"/ws/watch?resource=pods&namespace=default&sid=basepath-test", nil)
		if err == nil || resp == nil || resp.StatusCode != http.StatusNotFound {
			t.Errorf("/ws/watch at the root: %v, want a 404", err)
		}
	})
}

// metrics_enabled: false served /metrics all the same, with the Go,
// process and WebSocket collectors.
func TestMetrics_TurnedOff(t *testing.T) {
	for _, base := range []string{"", "/kubeglass"} {
		t.Run("base path "+base, func(t *testing.T) {
			srv := basePathServer(t, func(cfg *config.AppConfig) {
				cfg.BasePath = base
				cfg.MetricsEnabled = false
			})
			resp, err := noRedirects().Get(srv.URL + "/metrics")
			if err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			// Not metrics, and not the web app's page, which other unknown paths get.
			if resp.StatusCode != http.StatusNotFound || !strings.Contains(string(body), "Metrics are turned off") {
				t.Errorf("/metrics: HTTP %d %.200s, want a 404", resp.StatusCode, body)
			}
			resp, err = noRedirects().Get(srv.URL + base + "/healthz")
			if err != nil {
				t.Fatal(err)
			}
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusNotFound {
				t.Errorf("%s/healthz: HTTP %d", base, resp.StatusCode)
			}
		})
	}
}
