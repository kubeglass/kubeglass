// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

// fakeSessions answers Authenticate with a fixed result.
type fakeSessions struct {
	id  SessionIdentity
	err error
}

func (f fakeSessions) Authenticate(*http.Request) (SessionIdentity, error) { return f.id, f.err }

func sessionAuth(mode string, s SessionAuthenticator, r *http.Request) (*httptest.ResponseRecorder, *http.Request) {
	var seen *http.Request
	h := AuthMiddleware(context.Background(), AuthConfig{AuthMode: mode, Sessions: s})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = r
		w.WriteHeader(http.StatusNoContent)
	}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec, seen
}

func errorCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var body map[string]string
	if err := json.NewDecoder(rec.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	return body["error"]
}

func TestAuthMiddleware_Sessions(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"oidc", "token"} {
		rec, seen := sessionAuth(mode, fakeSessions{id: SessionIdentity{User: "jane", Groups: []string{"devs"}}}, httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil))
		if rec.Code != http.StatusNoContent || GetUserID(seen.Context()) != "jane" || len(GetUserGroups(seen.Context())) != 1 {
			t.Errorf("%s: HTTP %d, user %q", mode, rec.Code, GetUserID(seen.Context()))
		}

		rec, _ = sessionAuth(mode, fakeSessions{err: fmt.Errorf("%w: expired", ErrSignInRequired)}, httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil))
		if rec.Code != http.StatusUnauthorized || errorCode(t, rec) != "sign_in_required" {
			t.Errorf("%s: no session: HTTP %d", mode, rec.Code)
		}

		rec, _ = sessionAuth(mode, fakeSessions{err: fmt.Errorf("%w: no token", ErrCSRF)}, httptest.NewRequest(http.MethodPost, "/api/v1/pods", nil))
		if rec.Code != http.StatusForbidden || errorCode(t, rec) != "csrf_failed" {
			t.Errorf("%s: CSRF: HTTP %d", mode, rec.Code)
		}
	}

	rec, _ := sessionAuth("token", nil, httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil))
	if rec.Code != http.StatusInternalServerError {
		t.Errorf("token mode without sessions: HTTP %d, want 500", rec.Code)
	}
}

func TestAuthMiddleware_OIDCBearerSkipsTheSession(t *testing.T) {
	t.Parallel()
	// With an Authorization header the bearer path runs; with no validator
	// that is a server error, not the session's identity.
	r := httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil)
	r.Header.Set("Authorization", "Bearer abc.def.ghi")
	rec, seen := sessionAuth("oidc", fakeSessions{id: SessionIdentity{User: "jane"}}, r)
	if seen != nil || rec.Code != http.StatusInternalServerError {
		t.Errorf("HTTP %d, handler reached: %v", rec.Code, seen != nil)
	}
}

// A WebSocket keeps the sign-in session it was opened with, so it can be
// closed when that session ends.
func TestAuthMiddleware_KeepsTheSignInSession(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"oidc", "token"} {
		_, seen := sessionAuth(mode, fakeSessions{id: SessionIdentity{User: "jane", Session: "s1"}}, httptest.NewRequest(http.MethodGet, "/ws/exec", nil))
		if got := SignInSession(seen.Context()); got != "s1" {
			t.Errorf("%s: SignInSession = %q, want s1", mode, got)
		}
		_, seen = sessionAuth(mode, fakeSessions{id: SessionIdentity{User: "jane"}}, httptest.NewRequest(http.MethodGet, "/ws/exec", nil))
		if got := SignInSession(seen.Context()); got != "" {
			t.Errorf("%s: a bearer token's SignInSession = %q, want none", mode, got)
		}
	}
}
