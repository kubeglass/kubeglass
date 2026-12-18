// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"context"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
)

// proxyRequest sends a request with the given identity headers through the
// impersonation-mode middleware and returns the status and the identity the
// handler saw.
func proxyRequest(t *testing.T, user, groups string) (status int, gotUser string, gotGroups []string, reached bool) {
	t.Helper()
	handler := AuthMiddleware(context.Background(), AuthConfig{AuthMode: "impersonation", TrustedProxies: httptestProxy})(
		http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			reached = true
			gotUser = GetUserID(r.Context())
			gotGroups = GetUserGroups(r.Context())
			w.WriteHeader(http.StatusOK)
		}),
	)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/namespaces", nil)
	req.Header.Set("X-Forwarded-User", user)
	if groups != "" {
		req.Header.Set("X-Forwarded-Groups", groups)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec.Code, gotUser, gotGroups, reached
}

// A proxy user named local-user would get KubeGlass's own clients (and
// skip its access checks); a system: user would be impersonated as a
// Kubernetes component or ServiceAccount. Both are refused.
func TestAuthMiddleware_ImpersonationMode_RefusesReservedUsers(t *testing.T) {
	t.Parallel()
	for _, user := range []string{
		"local-user",
		" local-user ",
		"system:admin",
		"system:kube-controller-manager",
		"system:serviceaccount:kube-system:clusterrole-aggregation-controller",
		"system:anonymous",
	} {
		status, _, _, reached := proxyRequest(t, user, "devs")
		if reached || status != http.StatusForbidden {
			t.Errorf("X-Forwarded-User %q: status %d, reached handler %v; want 403 and refused", user, status, reached)
		}
	}
}

func TestAuthMiddleware_ImpersonationMode_KeepsOrdinaryUsers(t *testing.T) {
	t.Parallel()
	for _, user := range []string{"jane@example.com", "local-user2", "systems:jane", "oidc:system:jane"} {
		status, got, _, _ := proxyRequest(t, user, "")
		if status != http.StatusOK || got != user {
			t.Errorf("X-Forwarded-User %q: status %d, user %q; want 200 as the same user", user, status, got)
		}
	}
}

// Groups Kubernetes reserves, system:masters above all, are dropped; the
// rest stay in order.
func TestAuthMiddleware_ImpersonationMode_DropsReservedGroups(t *testing.T) {
	t.Parallel()
	status, user, groups, _ := proxyRequest(t, "jane@example.com", "devs, system:masters,platform,system:authenticated , system:nodes")
	if status != http.StatusOK || user != "jane@example.com" {
		t.Fatalf("status %d, user %q; want 200 as jane@example.com", status, user)
	}
	if want := []string{"devs", "platform"}; !slices.Equal(groups, want) {
		t.Errorf("groups = %q, want %q", groups, want)
	}

	status, _, groups, _ = proxyRequest(t, "jane@example.com", "system:masters")
	if status != http.StatusOK || len(groups) != 0 {
		t.Errorf("only system:masters: status %d, groups %q; want 200 and no groups", status, groups)
	}
}
