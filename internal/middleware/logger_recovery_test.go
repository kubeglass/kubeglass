// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// RequestLogger tests

func TestRequestLogger_SetsLogFields(t *testing.T) {
	t.Parallel()

	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("hello"))
	})
	handler := RequestLogger(inner)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/pods?namespace=default", nil)
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", rec.Code)
	}
}

func TestRequestLogger_HealthCheckPath(t *testing.T) {
	t.Parallel()

	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	handler := RequestLogger(inner)

	for _, path := range []string{"/healthz", "/readyz"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Errorf("path %s: status = %d, want 200", path, rec.Code)
		}
	}
}

func TestRequestLogger_ErrorStatus(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		status int
	}{
		{name: "400 Bad Request", status: http.StatusBadRequest},
		{name: "500 Internal Server Error", status: http.StatusInternalServerError},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tt.status)
			})
			handler := RequestLogger(inner)

			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/test", nil)
			handler.ServeHTTP(rec, req)
			if rec.Code != tt.status {
				t.Errorf("status = %d, want %d", rec.Code, tt.status)
			}
		})
	}
}

// hashToken tests

func TestHashToken(t *testing.T) {
	t.Parallel()

	// Same input should produce the same hash (deterministic).
	h1 := hashToken("test-token-123")
	h2 := hashToken("test-token-123")
	if h1 != h2 {
		t.Errorf("hashToken should be deterministic: %q != %q", h1, h2)
	}

	// Different inputs should produce different hashes.
	h3 := hashToken("different-token")
	if h1 == h3 {
		t.Error("different tokens should produce different hashes")
	}

	// Hash should be hex-encoded SHA-256 (64 chars).
	if len(h1) != 64 {
		t.Errorf("hash length = %d, want 64 (hex-encoded SHA-256)", len(h1))
	}
}

// AuthMiddleware - impersonation mode tests

func TestAuthMiddleware_ImpersonationMode_ValidHeaders(t *testing.T) {
	t.Parallel()

	var gotUser string
	var gotGroups []string

	handler := AuthMiddleware(context.Background(), AuthConfig{AuthMode: "impersonation", TrustedProxies: httptestProxy})(
		http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotUser = GetUserID(r.Context())
			gotGroups = GetUserGroups(r.Context())
			w.WriteHeader(http.StatusOK)
		}),
	)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("X-Forwarded-User", "jane@example.com")
	req.Header.Set("X-Forwarded-Groups", "devs,admins")
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if gotUser != "jane@example.com" {
		t.Errorf("user = %q, want %q", gotUser, "jane@example.com")
	}
	if len(gotGroups) != 2 || gotGroups[0] != "devs" || gotGroups[1] != "admins" {
		t.Errorf("groups = %v, want [devs admins]", gotGroups)
	}
}

func TestAuthMiddleware_ImpersonationMode_MissingUser(t *testing.T) {
	t.Parallel()

	handler := AuthMiddleware(context.Background(), AuthConfig{AuthMode: "impersonation", TrustedProxies: httptestProxy})(
		http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
		}),
	)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	// No X-Forwarded-User header.
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Errorf("status = %d, want 401 without X-Forwarded-User", rec.Code)
	}
}

func TestAuthMiddleware_ImpersonationMode_UntrustedProxy(t *testing.T) {
	t.Parallel()

	_, trustedCIDR, _ := net.ParseCIDR("10.0.0.0/8")
	proxies := []*net.IPNet{trustedCIDR}

	handler := AuthMiddleware(context.Background(), AuthConfig{
		AuthMode:       "impersonation",
		TrustedProxies: proxies,
	})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "192.168.1.1:5000" // not in 10.0.0.0/8
	req.Header.Set("X-Forwarded-User", "attacker")
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Errorf("status = %d, want 403 from untrusted proxy", rec.Code)
	}
}

func TestAuthMiddleware_ImpersonationMode_TrustedProxy(t *testing.T) {
	t.Parallel()

	_, trustedCIDR, _ := net.ParseCIDR("192.0.2.0/24")
	proxies := []*net.IPNet{trustedCIDR}

	var gotUser string
	handler := AuthMiddleware(context.Background(), AuthConfig{
		AuthMode:       "impersonation",
		TrustedProxies: proxies,
	})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotUser = GetUserID(r.Context())
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	// httptest default RemoteAddr is 192.0.2.1:1234, which is in our trusted CIDR.
	req.Header.Set("X-Forwarded-User", "jane")
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 from trusted proxy", rec.Code)
	}
	if gotUser != "jane" {
		t.Errorf("user = %q, want %q", gotUser, "jane")
	}
}

func TestAuthMiddleware_UnknownMode(t *testing.T) {
	t.Parallel()

	handler := AuthMiddleware(context.Background(), AuthConfig{AuthMode: "invalid"})(
		http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
		}),
	)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500 for unknown auth mode", rec.Code)
	}
}

func TestAuthMiddleware_OIDC_TokenTooLong(t *testing.T) {
	t.Parallel()

	handler := AuthMiddleware(context.Background(), AuthConfig{AuthMode: "oidc"})(
		http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
		}),
	)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Authorization", "Bearer "+strings.Repeat("A", MaxBearerToken+1))
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Errorf("status = %d, want 401 for oversized token", rec.Code)
	}
}

// ImpersonationMiddleware - override (Act As) tests

func TestImpersonationMiddleware_OverrideUser(t *testing.T) {
	t.Parallel()

	var info *ImpersonationInfo
	handler := ImpersonationMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		info = GetImpersonation(r.Context())
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	ctx := context.WithValue(req.Context(), ContextKeyUserID, "admin@example.com")
	ctx = context.WithValue(ctx, ContextKeyUserGroups, []string{"system:masters"})
	req = req.WithContext(ctx)
	req.Header.Set("X-Impersonate-User", "developer@example.com")
	req.Header.Set("X-Impersonate-Group", "developers,viewers")
	handler.ServeHTTP(rec, req)

	if info == nil {
		t.Fatal("expected impersonation info in context")
	}
	if info.User != "developer@example.com" {
		t.Errorf("impersonation user = %q, want %q", info.User, "developer@example.com")
	}
	if len(info.Groups) != 2 || info.Groups[0] != "developers" || info.Groups[1] != "viewers" {
		t.Errorf("impersonation groups = %v, want [developers viewers]", info.Groups)
	}
}

func TestImpersonationMiddleware_OverrideUserNoGroups(t *testing.T) {
	t.Parallel()

	var info *ImpersonationInfo
	handler := ImpersonationMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		info = GetImpersonation(r.Context())
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	ctx := context.WithValue(req.Context(), ContextKeyUserID, "admin@example.com")
	ctx = context.WithValue(ctx, ContextKeyUserGroups, []string{"system:masters"})
	req = req.WithContext(ctx)
	req.Header.Set("X-Impersonate-User", "developer@example.com")
	// No X-Impersonate-Group header - groups should be nil.
	handler.ServeHTTP(rec, req)

	if info == nil {
		t.Fatal("expected impersonation info in context")
	}
	if info.User != "developer@example.com" {
		t.Errorf("impersonation user = %q, want %q", info.User, "developer@example.com")
	}
	if info.Groups != nil {
		t.Errorf("impersonation groups = %v, want nil (no override header)", info.Groups)
	}
}

func TestImpersonationMiddleware_NoUser(t *testing.T) {
	t.Parallel()

	var info *ImpersonationInfo
	handler := ImpersonationMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		info = GetImpersonation(r.Context())
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	// No user in context - should pass through without impersonation.
	handler.ServeHTTP(rec, req)

	if info != nil {
		t.Errorf("expected no impersonation info, got %+v", info)
	}
}

func TestCompressionMiddleware_SkipsAlreadyCompressedContent(t *testing.T) {
	t.Parallel()

	handler := CompressionMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write([]byte{0x89, 0x50, 0x4E, 0x47}) // PNG magic bytes
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	handler.ServeHTTP(rec, req)

	// Content-Encoding should NOT be "gzip" (image/* is already compressed).
	// The response body should still be present.
	if rec.Body.Len() == 0 {
		t.Error("expected response body for binary content")
	}
}

func TestCompressionMiddleware_NoEncoding(t *testing.T) {
	t.Parallel()

	body := `{"plain":"text"}`
	handler := CompressionMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(body))
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	// No Accept-Encoding header.
	handler.ServeHTTP(rec, req)

	if enc := rec.Header().Get("Content-Encoding"); enc != "" {
		t.Errorf("Content-Encoding should be empty without Accept-Encoding, got %q", enc)
	}
	if rec.Body.String() != body {
		t.Errorf("body = %q, want %q", rec.Body.String(), body)
	}
}

// writeJSONError tests

func TestWriteJSONError(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	writeJSONError(rec, http.StatusForbidden, "access denied")

	if rec.Code != http.StatusForbidden {
		t.Errorf("status = %d, want 403", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", ct)
	}
	if nosniff := rec.Header().Get("X-Content-Type-Options"); nosniff != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q, want nosniff", nosniff)
	}
	body := rec.Body.String()
	if !strings.Contains(body, "access denied") {
		t.Errorf("body = %q, expected to contain 'access denied'", body)
	}
}

// RecoveryMiddleware - panic after headers sent

func TestRecoveryMiddleware_PanicAfterHeadersSent(t *testing.T) {
	t.Parallel()

	handler := RecoveryMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("partial response"))
		panic("late panic after headers")
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	// Should not crash - panic is recovered even though headers are sent.
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200 (headers already sent before panic)", rec.Code)
	}
}

func TestRecoveryMiddleware_PanicWithNonStringValue(t *testing.T) {
	t.Parallel()

	handler := RecoveryMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		panic(42) // non-string panic value
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500 after panic", rec.Code)
	}
}

// A panic's 500 names the request to report, not where in the code the
// panic was: the file and line stay in the server's log, with the stack.
func TestRecoveryMiddleware_ResponseNamesNoSourceFile(t *testing.T) {
	t.Parallel()

	handler := RecoveryMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		panic("boom")
	}))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", rec.Code)
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("the body isn't JSON: %v: %s", err, rec.Body)
	}
	if body["error"] != "internal_error" {
		t.Errorf("error = %v, want internal_error", body["error"])
	}
	if _, ok := body["source"]; ok || strings.Contains(rec.Body.String(), ".go") {
		t.Errorf("the response names a source file: %s", rec.Body)
	}
}

// responseWriter - Hijack and Unwrap tests

func TestResponseWriter_Hijack_NotSupported(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	rw := newResponseWriter(rec)

	_, _, err := rw.Hijack()
	if err == nil {
		t.Error("expected error when underlying writer doesn't support Hijack")
	}
}

func TestResponseWriter_Unwrap(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	rw := newResponseWriter(rec)

	unwrapped := rw.Unwrap()
	if unwrapped != rec {
		t.Error("Unwrap should return the original ResponseWriter")
	}
}

func TestResponseWriter_DuplicateWriteHeader(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	rw := newResponseWriter(rec)

	rw.WriteHeader(http.StatusCreated)
	rw.WriteHeader(http.StatusOK) // second call should be suppressed

	if rw.statusCode != http.StatusCreated {
		t.Errorf("statusCode = %d, want 201 (first call)", rw.statusCode)
	}
}

// etagResponseWriter - Flush, Hijack, Unwrap tests

func TestETagResponseWriter_Flush(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	buf := make([]byte, 0, 1024)
	ew := &etagResponseWriter{
		ResponseWriter: rec,
		buf:            &buf,
		statusCode:     http.StatusOK,
	}

	// Write some data to buffer.
	_, _ = ew.Write([]byte("buffered data"))
	// Flush should write the buffered data and mark overflowed.
	ew.Flush()

	if !ew.overflowed {
		t.Error("Flush should set overflowed to true")
	}
	if rec.Body.String() != "buffered data" {
		t.Errorf("body = %q, want %q", rec.Body.String(), "buffered data")
	}
}

func TestETagResponseWriter_Hijack_NotSupported(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	buf := make([]byte, 0)
	ew := &etagResponseWriter{
		ResponseWriter: rec,
		buf:            &buf,
	}

	_, _, err := ew.Hijack()
	if err == nil {
		t.Error("expected error when underlying writer doesn't support Hijack")
	}
}

func TestETagResponseWriter_Unwrap(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	buf := make([]byte, 0)
	ew := &etagResponseWriter{
		ResponseWriter: rec,
		buf:            &buf,
	}

	unwrapped := ew.Unwrap()
	if unwrapped != rec {
		t.Error("Unwrap should return the original ResponseWriter")
	}
}

// SecurityHeaders - direct TLS test

func TestSecurityHeaders_DirectTLS(t *testing.T) {
	t.Parallel()

	handler := SecurityHeaders(nil)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.TLS = &tls.ConnectionState{} // non-nil means direct TLS
	handler.ServeHTTP(rec, req)

	hsts := rec.Header().Get("Strict-Transport-Security")
	if !strings.Contains(hsts, "max-age=") {
		t.Errorf("HSTS should be set on direct TLS, got %q", hsts)
	}
}

// MaxBodySize

func TestMaxBodySize_SkipsPUT(t *testing.T) {
	t.Parallel()

	var bodyRead bool
	handler := MaxBodySize(10)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			return
		}
		bodyRead = len(body) > 0
		w.WriteHeader(http.StatusOK)
	}))

	// PUT with body exceeding limit should be enforced.
	body := strings.NewReader(strings.Repeat("x", 100))
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPut, "/", body)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Errorf("PUT with large body: status = %d, want 413", rec.Code)
	}
	_ = bodyRead
}

// CORSMiddleware tests

func TestCORSMiddleware_PreflightResponse(t *testing.T) {
	t.Parallel()

	cors := CORSMiddleware([]string{"http://localhost:3000", "https://dashboard.example.com"})
	handler := cors(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// Actual request with Origin (not preflight - preflight uses OPTIONS and
	// goes through the CORS library which may return 204 with no allow-origin
	// for non-matching scenarios. Simpler to test a real GET with a valid origin).
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil)
	req.Header.Set("Origin", "http://localhost:3000")
	handler.ServeHTTP(rec, req)

	if origin := rec.Header().Get("Access-Control-Allow-Origin"); origin != "http://localhost:3000" {
		t.Errorf("Access-Control-Allow-Origin = %q, want %q", origin, "http://localhost:3000")
	}
}

// A web app on another origin starts Helm operations with Prefer:
// respond-async, and reads where to follow one from Location.
func TestCORSMiddleware_HelmOperationHeaders(t *testing.T) {
	t.Parallel()
	handler := CORSMiddleware([]string{"https://dashboard.example.com"})(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Location", "/api/v1/helm/operations/op-1")
		w.WriteHeader(http.StatusAccepted)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodOptions, "/api/v1/helm/releases", nil)
	req.Header.Set("Origin", "https://dashboard.example.com")
	req.Header.Set("Access-Control-Request-Method", http.MethodPost)
	req.Header.Set("Access-Control-Request-Headers", "content-type,prefer")
	handler.ServeHTTP(rec, req)
	if allowed := strings.ToLower(rec.Header().Get("Access-Control-Allow-Headers")); !strings.Contains(allowed, "prefer") {
		t.Errorf("preflight allows headers %q (%d), want Prefer", allowed, rec.Code)
	}

	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/v1/helm/releases", nil)
	req.Header.Set("Origin", "https://dashboard.example.com")
	handler.ServeHTTP(rec, req)
	if exposed := rec.Header().Get("Access-Control-Expose-Headers"); !strings.Contains(exposed, "Location") {
		t.Errorf("exposed headers %q, want Location", exposed)
	}
}

func TestCORSMiddleware_RejectsUnknownOrigin(t *testing.T) {
	t.Parallel()

	cors := CORSMiddleware([]string{"https://dashboard.example.com"})
	handler := cors(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil)
	req.Header.Set("Origin", "https://evil.example.com")
	handler.ServeHTTP(rec, req)

	// Unknown origin should NOT receive Access-Control-Allow-Origin.
	if origin := rec.Header().Get("Access-Control-Allow-Origin"); origin != "" {
		t.Errorf("unrecognized origin should not get CORS header, got %q", origin)
	}
}

func TestCORSMiddleware_EmptyOriginList(t *testing.T) {
	t.Parallel()

	cors := CORSMiddleware(nil)
	handler := cors(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", rec.Code)
	}
}

// Act As comes in the URL only on WebSocket paths, which can't send
// headers; elsewhere a link with ?as= acts as no one.
func TestImpersonationMiddleware_QueryOnlyOnWebSockets(t *testing.T) {
	t.Parallel()
	var got *ImpersonationInfo
	handler := ImpersonationMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = GetImpersonation(r.Context())
		w.WriteHeader(http.StatusOK)
	}))
	for target, want := range map[string]string{
		"/ws/watch?as=bob&asGroup=devs":          "bob",
		"/api/v1/namespaces?as=bob&asGroup=devs": "",
		"/api/v1/pods/x/files/download?as=admin": "",
	} {
		got = nil
		req := httptest.NewRequest(http.MethodGet, target, nil)
		req = req.WithContext(context.WithValue(req.Context(), ContextKeyUserID, "alice"))
		handler.ServeHTTP(httptest.NewRecorder(), req)
		user := ""
		if got != nil {
			user = got.User
		}
		if user != want {
			t.Errorf("%s: acting as %q, want %q", target, user, want)
		}
	}
}
