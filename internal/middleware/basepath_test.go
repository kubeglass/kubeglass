// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"bufio"
	"crypto/tls"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// echoPath answers with the path it was asked for, and redirects
// /go?to=X to X.
func echoPath() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/go" {
			http.Redirect(w, r, r.URL.Query().Get("to"), http.StatusSeeOther)
			return
		}
		_, _ = io.WriteString(w, r.URL.Path+" "+r.URL.RawPath)
	})
}

func TestBasePath_AtTheRootChangesNothing(t *testing.T) {
	t.Parallel()
	next := echoPath()
	h := BasePath("", RootPaths{Probes: []string{"/healthz"}, RootOnly: []string{"/metrics"}})(next)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil))
	if rec.Body.String() != "/api/v1/pods " {
		t.Errorf("served %q", rec.Body.String())
	}
}

func TestBasePath_Routes(t *testing.T) {
	t.Parallel()
	h := BasePath("/kubeglass", RootPaths{Probes: []string{"/healthz"}, RootOnly: []string{"/metrics"}})(echoPath())
	tests := []struct {
		name, method, target string
		status               int
		body, location       string
	}{
		{name: "the API under the prefix", target: "/kubeglass/api/v1/pods?watch=1", status: 200, body: "/api/v1/pods "},
		{name: "a WebSocket path", target: "/kubeglass/ws/logs", status: 200, body: "/ws/logs "},
		{name: "the UI's root", target: "/kubeglass/", status: 200, body: "/ "},
		{name: "an asset", target: "/kubeglass/assets/index-abc.js", status: 200, body: "/assets/index-abc.js "},
		{name: "an escaped slash", target: "/kubeglass/api/v1/files/a%2Fb", status: 200, body: "/api/v1/files/a/b /api/v1/files/a%2Fb"},
		{name: "a probe at the root", target: "/healthz", status: 200, body: "/healthz "},
		{name: "a probe under the prefix", target: "/kubeglass/healthz", status: 200, body: "/healthz "},
		{name: "metrics at the root", target: "/metrics", status: 200, body: "/metrics "},
		{name: "metrics under the prefix", target: "/kubeglass/metrics", status: 404},
		{name: "a path under metrics", target: "/kubeglass/metrics/x", status: 200, body: "/metrics/x "},
		{name: "the prefix without its slash", target: "/kubeglass?theme=dark", status: 302, location: "/kubeglass/?theme=dark"},
		{name: "the root", target: "/", status: 302, location: "/kubeglass/"},
		{name: "a post to the root", method: http.MethodPost, target: "/", status: 404},
		{name: "the API at the root", target: "/api/v1/pods", status: 404},
		{name: "a page at the root", target: "/pods", status: 404},
		{name: "a path that only starts like the prefix", target: "/kubeglassy/", status: 404},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			method := tt.method
			if method == "" {
				method = http.MethodGet
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, httptest.NewRequest(method, tt.target, nil))
			if rec.Code != tt.status {
				t.Fatalf("HTTP %d, want %d (%s)", rec.Code, tt.status, rec.Body.String())
			}
			if tt.body != "" && rec.Body.String() != tt.body {
				t.Errorf("served %q, want %q", rec.Body.String(), tt.body)
			}
			if got := rec.Header().Get("Location"); got != tt.location {
				t.Errorf("Location = %q, want %q", got, tt.location)
			}
			if tt.status == 404 && !strings.Contains(rec.Body.String(), "/kubeglass/") {
				t.Errorf("the 404 doesn't say where KubeGlass is: %s", rec.Body.String())
			}
		})
	}
}

// Handlers redirect to app paths; the browser gets them under the prefix.
func TestBasePath_PrefixesRedirectsToThisServer(t *testing.T) {
	t.Parallel()
	h := BasePath("/kubeglass", RootPaths{})(echoPath())
	for to, want := range map[string]string{
		"/sign-in?error=state":        "/kubeglass/sign-in?error=state",
		"/":                           "/kubeglass/",
		"https://idp.example.com/a?b": "https://idp.example.com/a?b",
		"//evil.example.com/":         "//evil.example.com/",
	} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/kubeglass/go?to="+to, nil))
		if got := rec.Header().Get("Location"); got != want {
			t.Errorf("redirect to %q: Location = %q, want %q", to, got, want)
		}
	}

	// The mux's own redirects too: /kubeglass/api to /kubeglass/api/.
	mux := http.NewServeMux()
	mux.Handle("/api/", echoPath())
	rec := httptest.NewRecorder()
	BasePath("/kubeglass", RootPaths{})(mux).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/kubeglass/api", nil))
	if got := rec.Header().Get("Location"); got != "/kubeglass/api/" {
		t.Errorf("the mux's redirect went to %q, want /kubeglass/api/", got)
	}
}

// WebSocket upgrades hijack the connection through the wrapper.
func TestBasePath_Hijack(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(BasePath("/kubeglass", RootPaths{})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		conn, rw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		defer conn.Close()
		_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
		_ = rw.Flush()
	})))
	defer srv.Close()
	resp, err := http.Get(srv.URL + "/kubeglass/ws/logs")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusSwitchingProtocols {
		b, _ := io.ReadAll(bufio.NewReader(resp.Body))
		t.Fatalf("HTTP %d %s, want 101 from a hijacked connection", resp.StatusCode, b)
	}
}

// Under a base path the host has other sites, so HSTS doesn't speak for
// its subdomains; at the root it does, as before.
func TestSecurityHeaders_HSTSUnderABasePath(t *testing.T) {
	t.Parallel()
	ok := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	for base, want := range map[string]string{
		"":           "max-age=63072000; includeSubDomains",
		"/kubeglass": "max-age=63072000",
	} {
		req := httptest.NewRequest(http.MethodGet, "https://tools.example.com/kubeglass/", nil)
		req.TLS = &tls.ConnectionState{}
		rec := httptest.NewRecorder()
		SecurityHeaders(nil, ForBasePath(base))(ok).ServeHTTP(rec, req)
		if got := rec.Header().Get("Strict-Transport-Security"); got != want {
			t.Errorf("base path %q: HSTS %q, want %q", base, got, want)
		}
	}
}
