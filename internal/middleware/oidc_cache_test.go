// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/auth"
	"github.com/kubeglass/kubeglass/internal/auth/oidctest"
)

// A bearer token is accepted from the cache only until it expires, clock
// skew included, however long the cache keeps validations: then it gets
// the 401 an uncached expired token gets.
func TestAuthMiddleware_CachedTokenExpires(t *testing.T) {
	t.Parallel()
	idp := oidctest.New()
	idp.Start()
	t.Cleanup(idp.Close)
	v, err := auth.NewOIDCValidator(context.Background(), auth.OIDCConfig{IssuerURL: idp.URL, Audience: "kubeglass", ClockSkew: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(v.Close)
	exp := time.Now().Add(2 * time.Second).Truncate(time.Second)
	token := idp.Sign(map[string]any{"iss": idp.URL, "aud": "kubeglass", "sub": "jane", "iat": time.Now().Unix(), "exp": exp.Unix()})
	ok := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(GetUserID(r.Context()))) })
	h := AuthMiddleware(t.Context(), AuthConfig{AuthMode: "oidc", Validator: v, CacheTTL: time.Minute})(ok)
	send := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil)
		req.Header.Set("Authorization", "Bearer "+token)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	if rec := send(); rec.Code != http.StatusOK || rec.Body.String() != "jane" {
		t.Fatalf("first request: %d %s", rec.Code, rec.Body.String())
	}
	time.Sleep(time.Until(exp.Add(time.Second + 200*time.Millisecond))) // past exp and the skew
	rec := send()
	if rec.Code != http.StatusUnauthorized || rec.Header().Get("Token-Expired") != "true" ||
		!strings.Contains(rec.Header().Get("WWW-Authenticate"), "token expired") || !strings.Contains(rec.Body.String(), "token has expired") {
		t.Errorf("after it expired: %d %v %s; want the 401 of an expired token", rec.Code, rec.Header(), rec.Body.String())
	}
}

// The janitor drops entries whose token has expired, not only those older
// than the cache's TTL.
func TestAuthState_EvictsExpiredTokens(t *testing.T) {
	t.Parallel()
	now := time.Now()
	s := &authState{cacheTTL: time.Hour, cacheMap: map[string]*tokenCacheEntry{
		"fresh":   newTokenCacheEntry(&auth.Claims{ExpiresAt: now.Add(time.Hour)}, now, time.Hour, time.Second),
		"expired": newTokenCacheEntry(&auth.Claims{ExpiresAt: now.Add(-time.Minute)}, now.Add(-2*time.Minute), time.Hour, time.Second),
	}}
	if evicted, remaining := s.evictStale(now); evicted != 1 || remaining != 1 || s.cacheMap["fresh"] == nil {
		t.Errorf("evicted %d, %d left: %v", evicted, remaining, s.cacheMap)
	}
}
