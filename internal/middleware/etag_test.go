// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"encoding/hex"
	"hash/fnv"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// computeWeakETag returns the weak ETag for the given body bytes using the
// same algorithm as the production middleware.
func computeWeakETag(body []byte) string {
	h := fnv.New64a()
	h.Write(body)
	return `W/"` + hex.EncodeToString(h.Sum(nil)) + `"`
}

// echoHandler responds with the given status and body.
func echoHandler(status int, body string, headers map[string]string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		for k, v := range headers {
			w.Header().Set(k, v)
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	})
}

func TestETagMiddleware_AddsETagHeader(t *testing.T) {
	t.Parallel()

	body := `{"items":[{"name":"nginx"}]}`
	handler := ETagMiddleware(echoHandler(http.StatusOK, body, nil))

	req := httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	etag := rec.Header().Get("ETag")
	if etag == "" {
		t.Fatal("response should contain ETag header")
	}
	want := computeWeakETag([]byte(body))
	if etag != want {
		t.Errorf("ETag = %q, want %q", etag, want)
	}
	if rec.Body.String() != body {
		t.Errorf("body = %q, want %q", rec.Body.String(), body)
	}
}

func TestETagMiddleware_304OnMatch(t *testing.T) {
	t.Parallel()

	body := `{"status":"ok"}`
	etag := computeWeakETag([]byte(body))
	handler := ETagMiddleware(echoHandler(http.StatusOK, body, nil))

	req := httptest.NewRequest(http.MethodGet, "/api/v1/health", nil)
	req.Header.Set("If-None-Match", etag)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusNotModified {
		t.Fatalf("status = %d, want 304", rec.Code)
	}
	if rec.Body.Len() != 0 {
		t.Errorf("304 response should have empty body, got %d bytes", rec.Body.Len())
	}
	// Content-Type and Content-Length should be removed per RFC 7232 §4.1.
	if ct := rec.Header().Get("Content-Type"); ct != "" {
		t.Errorf("Content-Type should be removed from 304 response, got %q", ct)
	}
	if cl := rec.Header().Get("Content-Length"); cl != "" {
		t.Errorf("Content-Length should be removed from 304 response, got %q", cl)
	}
}

func TestETagMiddleware_NoMatchSendsBody(t *testing.T) {
	t.Parallel()

	body := `{"items":[]}`
	handler := ETagMiddleware(echoHandler(http.StatusOK, body, nil))

	req := httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil)
	req.Header.Set("If-None-Match", `W/"stale-etag"`)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if rec.Body.String() != body {
		t.Errorf("body = %q, want %q", rec.Body.String(), body)
	}
}

// Skip conditions

func TestETagMiddleware_SkipPOST(t *testing.T) {
	t.Parallel()

	handler := ETagMiddleware(echoHandler(http.StatusCreated, `{"created":true}`, nil))

	req := httptest.NewRequest(http.MethodPost, "/api/v1/pods", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201", rec.Code)
	}
	if etag := rec.Header().Get("ETag"); etag != "" {
		t.Errorf("POST response should not have ETag, got %q", etag)
	}
}

func TestETagMiddleware_SkipPUT(t *testing.T) {
	t.Parallel()

	handler := ETagMiddleware(echoHandler(http.StatusOK, `{"updated":true}`, nil))

	req := httptest.NewRequest(http.MethodPut, "/api/v1/pods/nginx", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if etag := rec.Header().Get("ETag"); etag != "" {
		t.Errorf("PUT response should not have ETag, got %q", etag)
	}
}

func TestETagMiddleware_SkipDELETE(t *testing.T) {
	t.Parallel()

	handler := ETagMiddleware(echoHandler(http.StatusOK, `{}`, nil))

	req := httptest.NewRequest(http.MethodDelete, "/api/v1/pods/nginx", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if etag := rec.Header().Get("ETag"); etag != "" {
		t.Errorf("DELETE response should not have ETag, got %q", etag)
	}
}

func TestETagMiddleware_SkipWebSocketUpgrade(t *testing.T) {
	t.Parallel()

	handler := ETagMiddleware(echoHandler(http.StatusSwitchingProtocols, "", nil))

	req := httptest.NewRequest(http.MethodGet, "/ws", nil)
	req.Header.Set("Upgrade", "websocket")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if etag := rec.Header().Get("ETag"); etag != "" {
		t.Errorf("WebSocket upgrade should not have ETag, got %q", etag)
	}
}

func TestETagMiddleware_SkipNoStore(t *testing.T) {
	t.Parallel()

	headers := map[string]string{"Cache-Control": "no-store"}
	handler := ETagMiddleware(echoHandler(http.StatusOK, `{"secret":true}`, headers))

	req := httptest.NewRequest(http.MethodGet, "/api/v1/objects/_core/v1/secrets", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if etag := rec.Header().Get("ETag"); etag != "" {
		t.Errorf("no-store response should not have ETag, got %q", etag)
	}
}

func TestETagMiddleware_SkipNon2xx(t *testing.T) {
	t.Parallel()

	handler := ETagMiddleware(echoHandler(http.StatusNotFound, `{"error":"not found"}`, nil))

	req := httptest.NewRequest(http.MethodGet, "/api/v1/pods/missing", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", rec.Code)
	}
	if etag := rec.Header().Get("ETag"); etag != "" {
		t.Errorf("4xx response should not have ETag, got %q", etag)
	}
}

func TestETagMiddleware_SkipServerError(t *testing.T) {
	t.Parallel()

	handler := ETagMiddleware(echoHandler(http.StatusInternalServerError, `{"error":"oops"}`, nil))

	req := httptest.NewRequest(http.MethodGet, "/api/v1/nodes", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", rec.Code)
	}
}

// HEAD method support

func TestETagMiddleware_HEADResponse(t *testing.T) {
	t.Parallel()

	body := `{"items":[]}`
	handler := ETagMiddleware(echoHandler(http.StatusOK, body, nil))

	req := httptest.NewRequest(http.MethodHead, "/api/v1/pods", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if etag := rec.Header().Get("ETag"); etag == "" {
		t.Error("HEAD response should still include ETag header")
	}
}

// Buffer overflow - large body

func TestETagMiddleware_LargeBodyOverflow(t *testing.T) {
	t.Parallel()

	// Generate a body larger than maxETagBodySize (2 MB).
	largeBody := strings.Repeat("x", maxETagBodySize+1024)
	handler := ETagMiddleware(echoHandler(http.StatusOK, largeBody, nil))

	req := httptest.NewRequest(http.MethodGet, "/api/v1/large", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	// When overflowed, the ETag header should be absent (middleware doesn't
	// compute ETag for bodies > maxETagBodySize).
	if etag := rec.Header().Get("ETag"); etag != "" {
		t.Errorf("oversized response should not have ETag, got %q", etag)
	}
	if rec.Body.Len() != len(largeBody) {
		t.Errorf("body length = %d, want %d", rec.Body.Len(), len(largeBody))
	}
}

// etagMatch - internal matcher

func TestEtagMatch(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name        string
		ifNoneMatch string
		etag        string
		wantMatch   bool
	}{
		{
			name:        "exact match",
			ifNoneMatch: `W/"abc123"`,
			etag:        `W/"abc123"`,
			wantMatch:   true,
		},
		{
			name:        "wildcard",
			ifNoneMatch: "*",
			etag:        `W/"anything"`,
			wantMatch:   true,
		},
		{
			name:        "wildcard with whitespace",
			ifNoneMatch: "  *  ",
			etag:        `W/"anything"`,
			wantMatch:   true,
		},
		{
			name:        "comma-separated list - match second",
			ifNoneMatch: `W/"aaa", W/"bbb"`,
			etag:        `W/"bbb"`,
			wantMatch:   true,
		},
		{
			name:        "comma-separated list - no match",
			ifNoneMatch: `W/"aaa", W/"bbb"`,
			etag:        `W/"ccc"`,
			wantMatch:   false,
		},
		{
			name:        "strong vs weak - match (weak comparison)",
			ifNoneMatch: `"abc123"`,
			etag:        `W/"abc123"`,
			wantMatch:   true,
		},
		{
			name:        "weak vs strong - match (weak comparison)",
			ifNoneMatch: `W/"abc123"`,
			etag:        `"abc123"`,
			wantMatch:   true,
		},
		{
			name:        "no match",
			ifNoneMatch: `W/"old"`,
			etag:        `W/"new"`,
			wantMatch:   false,
		},
		{
			name:        "empty If-None-Match",
			ifNoneMatch: "",
			etag:        `W/"abc"`,
			wantMatch:   false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := etagMatch(tt.ifNoneMatch, tt.etag)
			if got != tt.wantMatch {
				t.Errorf("etagMatch(%q, %q) = %v, want %v",
					tt.ifNoneMatch, tt.etag, got, tt.wantMatch)
			}
		})
	}
}

// Empty body - still gets an ETag

func TestETagMiddleware_EmptyBody(t *testing.T) {
	t.Parallel()

	handler := ETagMiddleware(echoHandler(http.StatusOK, "", nil))

	req := httptest.NewRequest(http.MethodGet, "/api/v1/empty", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	// Even an empty body has a deterministic hash.
	if etag := rec.Header().Get("ETag"); etag == "" {
		t.Error("empty body should still get an ETag header")
	}
}
