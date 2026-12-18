// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package session

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// NewRegistry

func TestSessionNotFoundError_Is(t *testing.T) {
	t.Parallel()

	err := &NotFoundError{SessionID: "specific-session"}

	// Should match any NotFoundError.
	if !errors.Is(err, &NotFoundError{}) {
		t.Error("expected Is() to match empty NotFoundError")
	}
	if !errors.Is(err, &NotFoundError{SessionID: "other"}) {
		t.Error("expected Is() to match any NotFoundError regardless of SessionID")
	}
}

func TestSessionNotFoundError_IsNot(t *testing.T) {
	t.Parallel()

	err := &NotFoundError{SessionID: "test"}
	if errors.Is(err, errors.New("other error")) {
		t.Error("expected Is() to not match unrelated error")
	}
}

// isValidSessionID - complete boundary tests

func TestIsValidSessionID(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		id    string
		valid bool
	}{
		{"empty", "", false},
		{"simple alphanumeric", "abc123", true},
		{"with hyphen", "sess-123", true},
		{"with underscore", "sess_123", true},
		{"UUID format", "550e8400-e29b-41d4-a716-446655440000", true},
		{"max length", strings.Repeat("a", 128), true},
		{"exceeds max length", strings.Repeat("a", 129), false},
		{"single char", "x", true},
		{"semicolon injection", "sess;evil=cookie", false},
		{"equals sign", "sess=value", false},
		{"quote", `sess"quoted`, false},
		{"backslash", `sess\path`, false},
		{"space", "sess id", false},
		{"dot", "sess.id", false},
		{"slash", "sess/id", false},
		{"newline", "sess\nid", false},
		{"null byte", "sess\x00id", false},
		{"tab", "sess\tid", false},
		{"unicode", "sëss", false},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := isValidSessionID(tc.id)
			if got != tc.valid {
				t.Errorf("isValidSessionID(%q) = %v, want %v", tc.id, got, tc.valid)
			}
		})
	}
}

// GetOrCreateSession - fast-path (existing session) and validation

func TestGetOrCreateSession_ExistingSession(t *testing.T) {
	t.Parallel()

	reg := testRegistry(t, "default")
	sc := &Session{
		SessionID:     "existing-sess",
		UserID:        "user1",
		ActiveContext: "default",
		CreatedAt:     time.Now(),
	}
	sc.LastAccessedAt.Store(time.Now().Add(-1 * time.Hour).UnixNano())
	injectSession(reg, sc)

	got, err := reg.GetOrCreateSession("existing-sess", "user1", nil)
	if err != nil {
		t.Fatalf("GetOrCreateSession: %v", err)
	}
	if got.SessionID != "existing-sess" {
		t.Errorf("SessionID = %q, want %q", got.SessionID, "existing-sess")
	}
	// LastAccessedAt should have been refreshed.
	lastAccess := time.Unix(0, got.LastAccessedAt.Load())
	if time.Since(lastAccess) > 1*time.Second {
		t.Error("LastAccessedAt was not refreshed")
	}
}

func TestGetOrCreateSession_InvalidSessionID(t *testing.T) {
	t.Parallel()

	reg := testRegistry(t, "default")
	_, err := reg.GetOrCreateSession("invalid;id", "user1", nil)
	if err == nil {
		t.Error("expected error for invalid session ID")
	}
}

func TestGetOrCreateSession_EmptySessionID(t *testing.T) {
	t.Parallel()

	reg := testRegistry(t, "default")
	_, err := reg.GetOrCreateSession("", "user1", nil)
	if err == nil {
		t.Error("expected error for empty session ID")
	}
}

// Middleware - invalid session ID discard path

func TestSessionMiddleware_InvalidSessionIDDiscarded(t *testing.T) {
	t.Parallel()

	reg := testRegistry(t, "default")

	// The middleware discards invalid session IDs and generates a new UUID.
	// That new UUID won't exist in the registry, so GetOrCreateSession hits
	// the slow path which needs kubeManager (nil here -> panic).
	// We can't test the full flow without kubeManager, so instead verify
	// the ID validation logic via isValidSessionID directly.
	if isValidSessionID("invalid;id") {
		t.Error("expected isValidSessionID to reject semicolon")
	}
	if isValidSessionID("") {
		t.Error("expected isValidSessionID to reject empty string")
	}
	_ = reg // silence unused warning
}

func TestSessionMiddleware_ExistingSessionViaHeader(t *testing.T) {
	t.Parallel()

	reg := testRegistry(t, "default")

	// Pre-inject a session so the middleware's GetOrCreateSession hits the fast path.
	sc := &Session{
		SessionID:     "pre-existing-session-id",
		UserID:        "local-user",
		ActiveContext: "default",
		CreatedAt:     time.Now(),
	}
	sc.LastAccessedAt.Store(time.Now().UnixNano())
	injectSession(reg, sc)

	var gotCtx *Session
	handler := Middleware(reg)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotCtx = GetSessionFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("X-Session-ID", "pre-existing-session-id")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	// Should echo back the session ID.
	gotID := rec.Header().Get("X-Session-ID")
	if gotID != "pre-existing-session-id" {
		t.Errorf("X-Session-ID = %q, want %q", gotID, "pre-existing-session-id")
	}

	// Session should be in context.
	if gotCtx == nil {
		t.Fatal("expected session in request context")
	}
	if gotCtx.SessionID != "pre-existing-session-id" {
		t.Errorf("SessionID = %q, want %q", gotCtx.SessionID, "pre-existing-session-id")
	}

	// No Set-Cookie for existing sessions via header.
	cookies := rec.Result().Cookies()
	for _, c := range cookies {
		if c.Name == "kubeglass-session-id" {
			t.Error("should not set cookie for existing session via header")
		}
	}
}

// SwitchContext - session-not-found path (doesn't need kubeManager)

func TestSwitchContext_NotFound(t *testing.T) {
	t.Parallel()

	reg := testRegistry(t, "default")
	_, err := reg.SwitchContext("nonexistent", "target")
	if err == nil {
		t.Fatal("expected error for nonexistent session")
	}
	if !errors.Is(err, &NotFoundError{}) {
		t.Errorf("expected NotFoundError, got: %v", err)
	}
}

func TestSwitchContext_NoOpSameContext(t *testing.T) {
	t.Parallel()

	reg := testRegistry(t, "default")
	sc := &Session{
		SessionID:     "ctx-sess-1",
		UserID:        "user1",
		ActiveContext: "same-context",
		CreatedAt:     time.Now(),
	}
	sc.LastAccessedAt.Store(time.Now().UnixNano())
	injectSession(reg, sc)

	got, err := reg.SwitchContext("ctx-sess-1", "same-context")
	if err != nil {
		t.Fatalf("SwitchContext: %v", err)
	}
	if got.ActiveContext != "same-context" {
		t.Errorf("ActiveContext = %q, want %q", got.ActiveContext, "same-context")
	}
}

// evictOldestLocked - edge case: empty sessions map

func TestEvictOldestLocked_EmptySessions(t *testing.T) {
	t.Parallel()

	reg := testRegistry(t, "default")
	reg.mu.Lock()
	reg.evictOldestLocked() // Should not panic on empty map.
	reg.mu.Unlock()
}

// SetMaxSessions - clamp to upper bound

func TestSetMaxSessions_ClampsToUpperBound(t *testing.T) {
	t.Parallel()

	reg := testRegistry(t, "default")
	reg.SetMaxSessions(maxAllowedSessions + 1000)
	reg.mu.RLock()
	got := reg.maxSessions
	reg.mu.RUnlock()
	if got != maxAllowedSessions {
		t.Errorf("maxSessions = %d, want %d (clamped)", got, maxAllowedSessions)
	}
}

func TestSetMaxSessions_NegativeIgnored(t *testing.T) {
	t.Parallel()

	reg := testRegistry(t, "default")
	original := reg.maxSessions
	reg.SetMaxSessions(-5)
	reg.mu.RLock()
	got := reg.maxSessions
	reg.mu.RUnlock()
	if got != original {
		t.Errorf("maxSessions = %d, want %d (unchanged)", got, original)
	}
}
