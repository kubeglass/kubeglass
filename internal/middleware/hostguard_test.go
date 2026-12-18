// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestHostGuard(t *testing.T) {
	t.Parallel()
	h := HostGuard([]string{"KubeGlass.example.com", " *.corp.example "})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	for host, want := range map[string]int{
		"localhost:8090":                http.StatusNoContent,
		"LOCALHOST":                     http.StatusNoContent,
		"app.localhost:8090":            http.StatusNoContent,
		"127.0.0.1:8090":                http.StatusNoContent,
		"[::1]:8090":                    http.StatusNoContent,
		"10.0.0.7:8090":                 http.StatusNoContent, // a pod IP, as probes use
		"kubeglass.example.com":         http.StatusNoContent,
		"kubeglass.example.com.":        http.StatusNoContent,
		"a.b.corp.example:443":          http.StatusNoContent,
		"evil.example:8090":             http.StatusForbidden, // a DNS rebinding page
		"kubeglass.example.com.evil.co": http.StatusForbidden,
		"localhost.evil.co":             http.StatusForbidden,
		"corp.example":                  http.StatusForbidden, // the wildcard is for subdomains
		"":                              http.StatusForbidden,
		"KUBEGLASS.EXAMPLE.COM:443":     http.StatusNoContent,
		"[fe80::1%en0]:8090":            http.StatusForbidden, // a zone isn't an address net.ParseIP reads, as before
		"[localhost]:8090":              http.StatusForbidden, // brackets go around IPv6 addresses only
		"[[::1]]:8090":                  http.StatusForbidden,
	} {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/namespaces", nil)
		req.Host = host
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Errorf("Host %q: %d, want %d", host, rec.Code, want)
		}
	}
}

func TestSecurityHeadersAndAPIPolicy(t *testing.T) {
	t.Parallel()
	h := SecurityHeaders(nil)(APISecurityHeaders(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})))
	req := httptest.NewRequest(http.MethodGet, "/api/v1/namespaces", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	for name, want := range map[string]string{
		"Content-Security-Policy":      APIContentSecurityPolicy,
		"Cross-Origin-Opener-Policy":   "same-origin",
		"Cross-Origin-Resource-Policy": "same-origin",
		"X-Content-Type-Options":       "nosniff",
		"Referrer-Policy":              "strict-origin-when-cross-origin",
		"X-Powered-By":                 "",
		"Strict-Transport-Security":    "", // not over plain HTTP
	} {
		if got := rec.Header().Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	req.TLS = &tlsState
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if got := rec.Header().Get("Strict-Transport-Security"); got != "max-age=63072000; includeSubDomains" {
		t.Errorf("HSTS over TLS = %q", got)
	}
}

var tlsState tls.ConnectionState
