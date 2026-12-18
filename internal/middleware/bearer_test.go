// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestParseBearer(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		header, token string
		err           error
	}{
		{"Bearer abc.def", "abc.def", nil},
		{"bearer  abc ", "abc", nil},
		{"Basic dXNlcg==", "", ErrNotBearer},
		{"Bearerabc", "", ErrNotBearer},
		{"", "", ErrNotBearer},
		{"Bearer ", "", ErrTokenEmpty},
		{"Bearer abc def", "abc def", ErrTokenChars},
		{"Bearer abc\x7f", "abc\x7f", ErrTokenChars},
		{"Bearer " + strings.Repeat("a", MaxBearerToken), strings.Repeat("a", MaxBearerToken), nil},
		{"Bearer " + strings.Repeat("a", MaxBearerToken+1), strings.Repeat("a", MaxBearerToken+1), ErrTokenTooLong},
	} {
		token, err := ParseBearer(tc.header)
		if token != tc.token || !errors.Is(err, tc.err) {
			t.Errorf("ParseBearer(%.20q) = %.20q, %v; want %.20q, %v", tc.header, token, err, tc.token, tc.err)
		}
	}
}

// OIDC mode takes the bearer tokens token mode takes: an ID token with
// many groups is longer than 4 KiB, which OIDC mode used to refuse
// before the validator saw it.
func TestAuthMiddleware_OIDC_LongTokenReachesTheValidator(t *testing.T) {
	t.Parallel()
	handler := AuthMiddleware(context.Background(), AuthConfig{AuthMode: "oidc"})(
		http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }),
	)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 6000))
	handler.ServeHTTP(rec, req)
	// No validator is set up, so a token that got past the checks gets 500.
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status %d (%s), want the token to reach the validator", rec.Code, rec.Body)
	}
}
