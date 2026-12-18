// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"compress/gzip"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// getClientIP tests

func TestGetClientIP(t *testing.T) {
	t.Parallel()

	// Parse a broad trusted proxy CIDR that covers test RemoteAddr values.
	_, trustedCIDR, _ := net.ParseCIDR("10.0.0.0/8")
	trustedProxies := []*net.IPNet{trustedCIDR}

	tests := []struct {
		name          string
		remoteAddr    string
		xForwardedFor string
		proxies       []*net.IPNet
		want          string
	}{
		{name: "RemoteAddr without port", remoteAddr: "192.168.1.1", want: "192.168.1.1"},
		{name: "RemoteAddr with port", remoteAddr: "192.168.1.1:12345", want: "192.168.1.1"},
		{name: "X-Forwarded-For trusted proxy", xForwardedFor: "203.0.113.50", remoteAddr: "10.0.0.1:5000", proxies: trustedProxies, want: "203.0.113.50"},
		{name: "X-Forwarded-For multiple IPs takes last", xForwardedFor: "203.0.113.50, 70.41.3.18, 150.172.238.178", remoteAddr: "10.0.0.1:5000", proxies: trustedProxies, want: "150.172.238.178"},
		{name: "X-Forwarded-For with port strips port", xForwardedFor: "203.0.113.50:8080", remoteAddr: "10.0.0.1:5000", proxies: trustedProxies, want: "203.0.113.50"},
		{name: "IPv6 RemoteAddr", remoteAddr: "[::1]:12345", want: "::1"},
		{name: "X-Forwarded-For with whitespace", xForwardedFor: "  203.0.113.50  , 70.41.3.18", remoteAddr: "10.0.0.1:5000", proxies: trustedProxies, want: "70.41.3.18"},
		{name: "empty X-Forwarded-For falls back to RemoteAddr", xForwardedFor: "", remoteAddr: "192.168.1.1:12345", want: "192.168.1.1"},
		{name: "X-Forwarded-For ignored without trusted proxies", xForwardedFor: "203.0.113.50", remoteAddr: "10.0.0.1:5000", proxies: nil, want: "10.0.0.1"},
		{name: "X-Forwarded-For ignored from untrusted peer", xForwardedFor: "203.0.113.50", remoteAddr: "192.168.1.1:5000", proxies: trustedProxies, want: "192.168.1.1"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			r := &http.Request{
				RemoteAddr: tt.remoteAddr,
				Header:     http.Header{},
			}
			if tt.xForwardedFor != "" {
				r.Header.Set("X-Forwarded-For", tt.xForwardedFor)
			}
			got := getClientIP(r, tt.proxies)
			if got != tt.want {
				t.Errorf("getClientIP() = %q, want %q", got, tt.want)
			}
		})
	}
}

// RequestID middleware tests

func TestRequestID_GeneratesUniqueIDs(t *testing.T) {
	t.Parallel()
	handler := RequestID(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	ids := make(map[string]bool)
	for i := 0; i < 100; i++ {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		handler.ServeHTTP(rec, req)

		id := rec.Header().Get("X-Request-ID")
		if id == "" {
			t.Fatal("X-Request-ID header should not be empty")
		}
		if ids[id] {
			t.Errorf("duplicate request ID generated: %s", id)
		}
		ids[id] = true
	}
}

func TestRequestID_ReusesUpstreamID(t *testing.T) {
	t.Parallel()
	upstreamID := "upstream-correlation-id-123"
	var capturedID string

	handler := RequestID(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedID = GetRequestID(r.Context())
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("X-Request-ID", upstreamID)
	handler.ServeHTTP(rec, req)

	if capturedID != upstreamID {
		t.Errorf("expected upstream ID %q in context, got %q", upstreamID, capturedID)
	}
	if rec.Header().Get("X-Request-ID") != upstreamID {
		t.Errorf("expected upstream ID %q in response header, got %q",
			upstreamID, rec.Header().Get("X-Request-ID"))
	}
}

func TestRequestID_NonEmpty(t *testing.T) {
	t.Parallel()
	handler := RequestID(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := GetRequestID(r.Context())
		if id == "" {
			t.Error("request ID in context should not be empty")
		}
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	handler.ServeHTTP(rec, req)
}

func TestGetRequestID_EmptyContext(t *testing.T) {
	t.Parallel()
	id := GetRequestID(context.Background())
	if id != "" {
		t.Errorf("expected empty string from context without request ID, got %q", id)
	}
}

// RateLimiter middleware tests

func TestRateLimiter_AllowsRequestsUnderLimit(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})
	defer close(done)
	limiterMiddleware := RateLimiter(100, 10, done, nil)

	handler := limiterMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	for i := 0; i < 5; i++ {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.RemoteAddr = "192.168.1.1:12345"
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Errorf("request %d: expected 200, got %d", i, rec.Code)
		}
	}
}

func TestRateLimiter_BlocksOverLimit(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})
	defer close(done)
	// Very restrictive: 1 request/second, burst of 1.
	limiterMiddleware := RateLimiter(1, 1, done, nil)

	handler := limiterMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// First request should succeed (burst allows 1).
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "10.0.0.1:12345"
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("first request should succeed, got %d", rec.Code)
	}

	// Rapid subsequent requests should be rate-limited.
	rateLimited := false
	for i := 0; i < 10; i++ {
		rec = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodGet, "/", nil)
		req.RemoteAddr = "10.0.0.1:12345"
		handler.ServeHTTP(rec, req)
		if rec.Code == http.StatusTooManyRequests {
			rateLimited = true
			break
		}
	}
	if !rateLimited {
		t.Error("expected at least one 429 response after exceeding rate limit")
	}
}

func TestRateLimiter_PerClientIsolation(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})
	defer close(done)
	limiterMiddleware := RateLimiter(1, 1, done, nil)

	handler := limiterMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// Exhaust client A's rate limit.
	for i := 0; i < 5; i++ {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.RemoteAddr = "10.0.0.1:12345"
		handler.ServeHTTP(rec, req)
	}

	// Client B should still be able to make requests.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "10.0.0.2:12345"
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("client B should not be rate-limited, got %d", rec.Code)
	}
}

func TestRateLimiter_RetryAfterHeader(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})
	defer close(done)
	limiterMiddleware := RateLimiter(1, 1, done, nil)

	handler := limiterMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// Exhaust the burst.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "10.0.0.3:1234"
	handler.ServeHTTP(rec, req)

	// Next requests should be limited.
	for i := 0; i < 10; i++ {
		rec = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodGet, "/", nil)
		req.RemoteAddr = "10.0.0.3:1234"
		handler.ServeHTTP(rec, req)
		if rec.Code == http.StatusTooManyRequests {
			if rec.Header().Get("Retry-After") == "" {
				t.Error("rate-limited response should have Retry-After header")
			}
			return
		}
	}
	t.Error("expected to hit rate limit")
}

// responseWriter wrapper tests

func TestResponseWriter_CapturesStatusCode(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name       string
		statusCode int
	}{
		{name: "200 OK", statusCode: http.StatusOK},
		{name: "404 Not Found", statusCode: http.StatusNotFound},
		{name: "500 Internal Server Error", statusCode: http.StatusInternalServerError},
		{name: "201 Created", statusCode: http.StatusCreated},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			rec := httptest.NewRecorder()
			rw := newResponseWriter(rec)
			rw.WriteHeader(tt.statusCode)
			if rw.statusCode != tt.statusCode {
				t.Errorf("statusCode = %d, want %d", rw.statusCode, tt.statusCode)
			}
		})
	}
}

func TestResponseWriter_DefaultStatusCode(t *testing.T) {
	t.Parallel()
	rec := httptest.NewRecorder()
	rw := newResponseWriter(rec)
	// Without calling WriteHeader, default should be 200.
	if rw.statusCode != http.StatusOK {
		t.Errorf("default statusCode = %d, want %d", rw.statusCode, http.StatusOK)
	}
}

func TestResponseWriter_TracksBytesWritten(t *testing.T) {
	t.Parallel()
	rec := httptest.NewRecorder()
	rw := newResponseWriter(rec)
	data := []byte("hello world")

	n, err := rw.Write(data)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if n != len(data) {
		t.Errorf("Write returned %d, want %d", n, len(data))
	}
	if rw.bytesWritten != len(data) {
		t.Errorf("bytesWritten = %d, want %d", rw.bytesWritten, len(data))
	}

	// Write more data.
	n2, _ := rw.Write([]byte("!!"))
	if rw.bytesWritten != len(data)+n2 {
		t.Errorf("accumulated bytesWritten = %d, want %d", rw.bytesWritten, len(data)+n2)
	}
}

func TestResponseWriter_Flush(t *testing.T) {
	t.Parallel()
	rec := httptest.NewRecorder()
	rw := newResponseWriter(rec)
	// Flush should not panic.
	rw.Flush()
	// Verify httptest.ResponseRecorder is flushed.
	if !rec.Flushed {
		t.Error("expected underlying recorder to be flushed")
	}
}

// CSRF protection tests

func TestCSRFProtection(t *testing.T) {
	t.Parallel()
	handler := CSRFProtection(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	tests := []struct {
		name       string
		method     string
		headers    map[string]string
		wantStatus int
	}{
		// Safe methods - always pass.
		{name: "GET is exempt", method: http.MethodGet, wantStatus: http.StatusOK},
		{name: "HEAD is exempt", method: http.MethodHead, wantStatus: http.StatusOK},
		{name: "OPTIONS is exempt", method: http.MethodOptions, wantStatus: http.StatusOK},

		// Mutating methods without non-simple headers - blocked.
		{name: "POST without any CSRF header is blocked", method: http.MethodPost, wantStatus: http.StatusForbidden},
		{name: "PUT without any CSRF header is blocked", method: http.MethodPut, wantStatus: http.StatusForbidden},
		{name: "DELETE without any CSRF header is blocked", method: http.MethodDelete, wantStatus: http.StatusForbidden},
		{name: "PATCH without any CSRF header is blocked", method: http.MethodPatch, wantStatus: http.StatusForbidden},

		// Mutating methods with valid non-simple headers - pass.
		{name: "POST with Authorization header passes", method: http.MethodPost, headers: map[string]string{"Authorization": "Bearer token"}, wantStatus: http.StatusOK},
		{name: "POST with X-Requested-With header passes", method: http.MethodPost, headers: map[string]string{"X-Requested-With": "XMLHttpRequest"}, wantStatus: http.StatusOK},
		{name: "POST with X-CSRF-Token header passes", method: http.MethodPost, headers: map[string]string{"X-CSRF-Token": "some-token"}, wantStatus: http.StatusOK},
		{name: "POST with application/json Content-Type passes", method: http.MethodPost, headers: map[string]string{"Content-Type": "application/json"}, wantStatus: http.StatusOK},
		{name: "POST with application/json; charset=utf-8 passes", method: http.MethodPost, headers: map[string]string{"Content-Type": "application/json; charset=utf-8"}, wantStatus: http.StatusOK},

		// Mutating methods with wrong content type - blocked.
		{name: "POST with text/plain content-type is blocked", method: http.MethodPost, headers: map[string]string{"Content-Type": "text/plain"}, wantStatus: http.StatusForbidden},
		{name: "POST with multipart/form-data content-type is blocked", method: http.MethodPost, headers: map[string]string{"Content-Type": "multipart/form-data"}, wantStatus: http.StatusForbidden},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(tt.method, "/api/v1/resource", nil)
			for k, v := range tt.headers {
				req.Header.Set(k, v)
			}
			handler.ServeHTTP(rec, req)
			if rec.Code != tt.wantStatus {
				t.Errorf("status = %d, want %d", rec.Code, tt.wantStatus)
			}
		})
	}
}

// SecurityHeaders middleware tests

func TestSecurityHeaders(t *testing.T) {
	t.Parallel()

	// Parse a trusted proxy CIDR that includes the default httptest remote addr (192.0.2.1).
	_, trustedCIDR, _ := net.ParseCIDR("192.0.2.0/24")
	proxies := []*net.IPNet{trustedCIDR}

	handler := SecurityHeaders(proxies)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// Test without TLS - HSTS should NOT be set.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	handler.ServeHTTP(rec, req)

	expectedHeaders := map[string]string{
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options":        "DENY",
		"Referrer-Policy":        "strict-origin-when-cross-origin",
		"X-XSS-Protection":       "0",
	}
	for header, want := range expectedHeaders {
		got := rec.Header().Get(header)
		if got != want {
			t.Errorf("header %q = %q, want %q", header, got, want)
		}
	}

	// HSTS should NOT be set on plain HTTP requests.
	if hsts := rec.Header().Get("Strict-Transport-Security"); hsts != "" {
		t.Errorf("HSTS should not be set on plain HTTP, got %q", hsts)
	}

	// Test with X-Forwarded-Proto: https from a trusted proxy - HSTS SHOULD be set.
	rec2 := httptest.NewRecorder()
	req2 := httptest.NewRequest(http.MethodGet, "/", nil)
	req2.Header.Set("X-Forwarded-Proto", "https")
	handler.ServeHTTP(rec2, req2)

	hsts := rec2.Header().Get("Strict-Transport-Security")
	if !strings.Contains(hsts, "max-age=") {
		t.Errorf("HSTS header missing max-age when X-Forwarded-Proto=https: %q", hsts)
	}
	if !strings.Contains(hsts, "includeSubDomains") {
		t.Errorf("HSTS header missing includeSubDomains: %q", hsts)
	}

	// Test with X-Forwarded-Proto: https but NO trusted proxies - HSTS should NOT be set.
	handlerNoProxy := SecurityHeaders(nil)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	rec3 := httptest.NewRecorder()
	req3 := httptest.NewRequest(http.MethodGet, "/", nil)
	req3.Header.Set("X-Forwarded-Proto", "https")
	handlerNoProxy.ServeHTTP(rec3, req3)

	if hsts3 := rec3.Header().Get("Strict-Transport-Security"); hsts3 != "" {
		t.Errorf("HSTS should not be set when X-Forwarded-Proto=https without trusted proxies, got %q", hsts3)
	}

	// Permissions-Policy should be present.
	pp := rec.Header().Get("Permissions-Policy")
	if pp == "" {
		t.Error("Permissions-Policy header should not be empty")
	}
}

// RecoveryMiddleware tests

func TestRecoveryMiddleware(t *testing.T) {
	t.Parallel()
	handler := RecoveryMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		panic("test panic")
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusInternalServerError {
		t.Errorf("expected 500 after panic, got %d", rec.Code)
	}
}

func TestRecoveryMiddleware_NoPanic(t *testing.T) {
	t.Parallel()
	handler := RecoveryMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("expected 200, got %d", rec.Code)
	}
}

// AuthMiddleware tests

func TestAuthMiddleware_LocalMode(t *testing.T) {
	t.Parallel()
	handler := AuthMiddleware(context.Background(), AuthConfig{AuthMode: "local"})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		userID := GetUserID(r.Context())
		if userID != "local-user" {
			t.Errorf("expected user_id 'local-user', got %q", userID)
		}
		// The kubeconfig's identity acts; its groups aren't known here.
		if groups := GetUserGroups(r.Context()); len(groups) != 0 {
			t.Errorf("local-user has groups %v", groups)
		}
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("local mode should allow all requests, got %d", rec.Code)
	}
}

func TestAuthMiddleware_MissingAuthHeader(t *testing.T) {
	t.Parallel()
	handler := AuthMiddleware(context.Background(), AuthConfig{AuthMode: "oidc"})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("expected 401 without auth header, got %d", rec.Code)
	}
}

func TestAuthMiddleware_InvalidFormat(t *testing.T) {
	t.Parallel()
	handler := AuthMiddleware(context.Background(), AuthConfig{AuthMode: "oidc"})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Authorization", "Basic dXNlcjpwYXNz")
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("expected 401 for non-Bearer auth, got %d", rec.Code)
	}
}

func TestAuthMiddleware_EmptyBearerToken(t *testing.T) {
	t.Parallel()
	handler := AuthMiddleware(context.Background(), AuthConfig{AuthMode: "oidc"})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Authorization", "Bearer ")
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("expected 401 for empty bearer token, got %d", rec.Code)
	}
}

func TestAuthMiddleware_ValidBearerToken(t *testing.T) {
	t.Parallel()
	// With a nil OIDC validator, the middleware returns 500 (service unavailable)
	// because OIDC mode requires a configured validator.
	handler := AuthMiddleware(context.Background(), AuthConfig{AuthMode: "oidc"})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Authorization", "Bearer valid-test-token")
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusInternalServerError {
		t.Errorf("expected 500 for OIDC mode with nil validator, got %d", rec.Code)
	}
}

func TestAuthMiddleware_NonPrintableCharInToken(t *testing.T) {
	t.Parallel()
	handler := AuthMiddleware(context.Background(), AuthConfig{AuthMode: "oidc"})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Authorization", "Bearer token-with-\x01-control-char")
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("expected 401 for token with non-printable chars, got %d", rec.Code)
	}
}

// ImpersonationMiddleware tests

func TestImpersonationMiddleware_NoActAs(t *testing.T) {
	t.Parallel()
	handler := ImpersonationMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if info := GetImpersonation(r.Context()); info != nil {
			t.Errorf("expected no Act As without the header, got %+v", info)
		}
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	ctx := context.WithValue(req.Context(), ContextKeyUserID, "jane")
	ctx = context.WithValue(ctx, ContextKeyUserGroups, []string{"developers"})
	req = req.WithContext(ctx)
	handler.ServeHTTP(rec, req)
}

func TestImpersonationMiddleware_QueryParams(t *testing.T) {
	t.Parallel()
	var user string
	var groups []string
	handler := ImpersonationMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, groups = ActAs(r.Context())
	}))

	req := httptest.NewRequest(http.MethodGet, "/ws/watch?resource=pods&as=bob&asGroup=viewers&asGroup=ops,qa", nil)
	req = req.WithContext(context.WithValue(req.Context(), ContextKeyUserID, "jane"))
	handler.ServeHTTP(httptest.NewRecorder(), req)
	if user != "bob" || len(groups) != 3 || groups[0] != "viewers" || groups[2] != "qa" {
		t.Errorf("ActAs = %q %v, want bob [viewers ops qa]", user, groups)
	}
}

func TestImpersonationMiddleware_SkipsLocalUser(t *testing.T) {
	t.Parallel()
	handler := ImpersonationMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		info := GetImpersonation(r.Context())
		if info != nil {
			t.Error("should not set impersonation for local-user")
		}
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	ctx := context.WithValue(req.Context(), ContextKeyUserID, "local-user")
	req = req.WithContext(ctx)
	handler.ServeHTTP(rec, req)
}

// CompressionMiddleware tests

func TestCompressionMiddleware_CompressesWhenAccepted(t *testing.T) {
	t.Parallel()
	handler := CompressionMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(strings.Repeat(`{"data":"this is a test response that should be compressed"}`, 50)))
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	handler.ServeHTTP(rec, req)

	if rec.Header().Get("Content-Encoding") != "gzip" {
		t.Error("expected Content-Encoding: gzip")
	}

	// Verify the body is valid gzip.
	reader, err := gzip.NewReader(rec.Body)
	if err != nil {
		t.Fatalf("response body is not valid gzip: %v", err)
	}
	defer reader.Close()
	body, err := io.ReadAll(reader)
	if err != nil {
		t.Fatalf("failed to decompress: %v", err)
	}
	if !strings.Contains(string(body), "test response") {
		t.Errorf("decompressed body = %q, expected to contain 'test response'", string(body))
	}
}

func TestCompressionMiddleware_SetsEncodingWhenHandlerWritesHeaderFirst(t *testing.T) {
	t.Parallel()
	body := strings.Repeat(`{"verb":"list","resource":"pods","allowed":true},`, 100)
	handler := CompressionMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(body))
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Accept-Encoding", "br, gzip")
	handler.ServeHTTP(rec, req)

	if got := rec.Header().Get("Content-Encoding"); got != "gzip" {
		t.Fatalf("Content-Encoding = %q, want gzip", got)
	}
	reader, err := gzip.NewReader(rec.Body)
	if err != nil {
		t.Fatalf("response body is not valid gzip: %v", err)
	}
	defer reader.Close()
	got, err := io.ReadAll(reader)
	if err != nil {
		t.Fatalf("failed to decompress: %v", err)
	}
	if string(got) != body {
		t.Error("decompressed body does not match original")
	}
}

func TestCompressionMiddleware_SkipsWithoutAcceptEncoding(t *testing.T) {
	t.Parallel()
	handler := CompressionMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`plain text`))
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	// No Accept-Encoding header.
	handler.ServeHTTP(rec, req)
	if rec.Header().Get("Content-Encoding") == "gzip" {
		t.Error("should not compress when client doesn't accept gzip")
	}
}

func TestCompressionMiddleware_SkipsWebSocket(t *testing.T) {
	t.Parallel()
	handler := CompressionMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusSwitchingProtocols)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/ws", nil)
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Accept-Encoding", "gzip")
	handler.ServeHTTP(rec, req)
	if rec.Header().Get("Content-Encoding") == "gzip" {
		t.Error("should not compress WebSocket upgrade requests")
	}
}

// MaxBodySize middleware tests

func TestMaxBodySize_LimitsPostBody(t *testing.T) {
	t.Parallel()
	handler := MaxBodySize(10)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, err := io.ReadAll(r.Body)
		if err != nil {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))

	// Body that exceeds the limit.
	body := strings.NewReader(strings.Repeat("x", 100))
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/", body)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Errorf("expected 413, got %d", rec.Code)
	}
}

func TestMaxBodySize_AllowsSmallBody(t *testing.T) {
	t.Parallel()
	handler := MaxBodySize(1024)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, err := io.ReadAll(r.Body)
		if err != nil {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))

	body := strings.NewReader("small body")
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/", body)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("expected 200 for small body, got %d", rec.Code)
	}
}

func TestMaxBodySize_SkipsGET(t *testing.T) {
	t.Parallel()
	handler := MaxBodySize(10)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("GET should not be affected by MaxBodySize, got %d", rec.Code)
	}
}

func TestMaxBodySizeBy_LimitsEachRequestItsWay(t *testing.T) {
	t.Parallel()
	limits := map[string]int64{"/upload": -1, "/apply": 10, "/yaml": 200}
	handler := MaxBodySizeBy(func(r *http.Request) int64 { return limits[r.URL.Path] })(
		http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if _, err := io.ReadAll(r.Body); err != nil {
				w.WriteHeader(http.StatusRequestEntityTooLarge)
				return
			}
			w.WriteHeader(http.StatusOK)
		}))

	for path, want := range map[string]int{"/upload": http.StatusOK, "/apply": http.StatusRequestEntityTooLarge, "/yaml": http.StatusOK} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, path, strings.NewReader(strings.Repeat("x", 100))))
		if rec.Code != want {
			t.Errorf("POST %s: got %d, want %d", path, rec.Code, want)
		}
	}
}

// Context helper tests

func TestGetUserID_EmptyContext(t *testing.T) {
	t.Parallel()
	id := GetUserID(context.Background())
	if id != "" {
		t.Errorf("expected empty string, got %q", id)
	}
}

func TestGetUserGroups_EmptyContext(t *testing.T) {
	t.Parallel()
	groups := GetUserGroups(context.Background())
	if groups != nil {
		t.Errorf("expected nil, got %v", groups)
	}
}

func TestGetImpersonation_EmptyContext(t *testing.T) {
	t.Parallel()
	info := GetImpersonation(context.Background())
	if info != nil {
		t.Errorf("expected nil, got %+v", info)
	}
}

// RequestID concurrency test

func TestRequestID_ConcurrentUniqueness(t *testing.T) {
	t.Parallel()
	handler := RequestID(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	var mu sync.Mutex
	ids := make(map[string]bool)
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/", nil)
			handler.ServeHTTP(rec, req)
			id := rec.Header().Get("X-Request-ID")
			mu.Lock()
			defer mu.Unlock()
			if ids[id] {
				t.Errorf("duplicate request ID in concurrent test: %s", id)
			}
			ids[id] = true
		}()
	}
	wg.Wait()
}

// A handler aborting its response (http.ErrAbortHandler) gets it aborted:
// the panic goes on to net/http, with no 500 written after the bytes sent.
func TestRecoveryMiddleware_LetsAnAbortThrough(t *testing.T) {
	t.Parallel()
	handler := RecoveryMiddleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("partial"))
		panic(http.ErrAbortHandler)
	}))
	rec := httptest.NewRecorder()
	defer func() {
		if got, _ := recover().(error); !errors.Is(got, http.ErrAbortHandler) {
			t.Errorf("recovered %v, want http.ErrAbortHandler to go on", got)
		}
		if rec.Body.String() != "partial" {
			t.Errorf("body %q, want only what the handler wrote", rec.Body.String())
		}
	}()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
}

// A socket names no single cluster only when its header and its cluster
// parameter name different ones. Either alone, or the same one in both,
// names that cluster; the header drops the spaces at its ends as HTTP
// does, but a URL carries them, so " prod\t" in the parameter is another
// cluster than prod. Other requests don't read the parameter.
func TestClusterConflict_OnlyTwoDifferentClusters(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		path, header, query string
		conflict            bool
	}{
		{"/ws/exec", "prod", "", false},
		{"/ws/exec", "", "prod", false},
		{"/ws/exec", "prod", "prod", false},
		{"/ws/exec", " prod\t", "prod", false},
		{"/ws/exec", "prod", "%20prod%09", true},
		{"/ws/exec", "prod", "staging", true},
		{"/ws/exec", "prod", "%20staging", true},
		{"/api/v1/pods", "prod", "staging", false},
	} {
		req := httptest.NewRequest(http.MethodGet, tc.path+"?cluster="+tc.query, nil)
		if tc.header != "" {
			req.Header.Set(HeaderCluster, tc.header)
		}
		if err := ClusterConflict(req); (err != nil) != tc.conflict {
			t.Errorf("%s with header %q and parameter %q: %v, want a conflict %v", tc.path, tc.header, tc.query, err, tc.conflict)
		}
		if want := strings.TrimSpace(tc.header); !tc.conflict && want != "" && RequestedCluster(req) != want {
			t.Errorf("%s with header %q and parameter %q names %q, want %q", tc.path, tc.header, tc.query, RequestedCluster(req), want)
		}
	}
}
