// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

// KubeGlass joins user and group names with NUL in the keys of what it
// caches per identity, so a name with a NUL in it could pass for another
// identity ("bob\x00admins" with no groups for bob in admins). Such names
// are refused wherever an identity comes in.
func TestNamesWithNULAreRefused(t *testing.T) {
	t.Parallel()
	ok := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })

	actAs := ImpersonationMiddleware(ok)
	for _, target := range []string{"/ws/watch?as=bob%00admins", "/ws/watch?as=bob&asGroup=devs%00admins"} {
		req := httptest.NewRequest(http.MethodGet, target, nil)
		req = req.WithContext(context.WithValue(req.Context(), ContextKeyUserID, "alice"))
		rec := httptest.NewRecorder()
		actAs.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("Act As %s = %d, want 400", target, rec.Code)
		}
	}

	proxy := AuthMiddleware(context.Background(), AuthConfig{AuthMode: "impersonation", TrustedProxies: httptestProxy})(ok)
	for _, h := range []struct{ user, groups string }{{"jane\x00admins", ""}, {"jane", "devs\x00admins"}} {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil)
		req.Header["X-Forwarded-User"] = []string{h.user}
		if h.groups != "" {
			req.Header["X-Forwarded-Groups"] = []string{h.groups}
		}
		rec := httptest.NewRecorder()
		proxy.ServeHTTP(rec, req)
		if rec.Code == http.StatusOK {
			t.Errorf("proxy identity %q %q was taken", h.user, h.groups)
		}
	}
}
