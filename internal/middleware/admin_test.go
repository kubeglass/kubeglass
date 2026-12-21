// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRequireAdmin(t *testing.T) {
	t.Parallel()
	isAdmin := func(user string, groups []string) bool { return user == "alice" }
	handler := RequireAdmin(isAdmin)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))

	tests := []struct {
		user, method, path string
		want               int
	}{
		{"bob", http.MethodPost, "/api/v1/connect/directory", http.StatusForbidden},
		{"bob", http.MethodDelete, "/api/v1/connect/clusters/prod", http.StatusForbidden},
		{"bob", http.MethodPut, "/api/v1/settings", http.StatusForbidden},
		{"bob", http.MethodPost, "/api/v1/settings/test-webhook", http.StatusForbidden},
		{"bob", http.MethodGet, "/api/v1/connect/clusters", http.StatusNoContent},
		{"bob", http.MethodGet, "/api/v1/settings", http.StatusNoContent},
		{"bob", http.MethodDelete, "/api/v1/namespaces/x/pods/y", http.StatusNoContent},
		{"alice", http.MethodPost, "/api/v1/connect/directory", http.StatusNoContent},
		{"alice", http.MethodPut, "/api/v1/settings", http.StatusNoContent},
		{"bob", http.MethodPut, "/api/v1/extensions/file", http.StatusForbidden},
		{"bob", http.MethodGet, "/api/v1/extensions/k9s", http.StatusForbidden},
		{"bob", http.MethodGet, "/api/v1/extensions/file", http.StatusNoContent},
		{"bob", http.MethodPost, "/api/v1/extensions/validate", http.StatusNoContent},
		{"alice", http.MethodPut, "/api/v1/extensions/file", http.StatusNoContent},
		// The server's chart repositories, which every user's catalog reads.
		{"bob", http.MethodPost, "/api/v1/helm/repos", http.StatusForbidden},
		{"bob", http.MethodPost, "/api/v1/helm/repos/update", http.StatusForbidden},
		{"bob", http.MethodGet, "/api/v1/helm/repos", http.StatusNoContent},
		{"bob", http.MethodGet, "/api/v1/helm/repos/bitnami/charts", http.StatusNoContent},
		{"bob", http.MethodPost, "/api/v1/helm/releases", http.StatusNoContent},
		{"alice", http.MethodPost, "/api/v1/helm/repos", http.StatusNoContent},
		// The audit log, drift and k9s's files, whatever the method: the
		// router answers HEAD with the GET handler.
		{"bob", http.MethodGet, "/api/v1/audit/events", http.StatusForbidden},
		{"bob", http.MethodHead, "/api/v1/audit/events", http.StatusForbidden},
		{"bob", http.MethodOptions, "/api/v1/audit/events", http.StatusForbidden},
		{"bob", http.MethodHead, "/api/v1/drift/results", http.StatusForbidden},
		{"bob", http.MethodHead, "/api/v1/drift/policies", http.StatusForbidden},
		{"bob", http.MethodHead, "/api/v1/extensions/k9s", http.StatusForbidden},
		{"bob", http.MethodPatch, "/api/v1/drift/policies/x", http.StatusForbidden},
		{"alice", http.MethodHead, "/api/v1/audit/events", http.StatusNoContent},
		// Updates: only admins can update the server.
		{"bob", http.MethodGet, "/api/v1/updates", http.StatusForbidden},
		{"bob", http.MethodPost, "/api/v1/updates/check", http.StatusForbidden},
		{"alice", http.MethodGet, "/api/v1/updates", http.StatusNoContent},
		{"alice", http.MethodPost, "/api/v1/updates/check", http.StatusNoContent},
		// A HEAD where GET is open to everyone.
		{"bob", http.MethodHead, "/api/v1/settings", http.StatusNoContent},
		{"bob", http.MethodHead, "/api/v1/helm/repos", http.StatusNoContent},
	}
	for _, tt := range tests {
		req := httptest.NewRequest(tt.method, tt.path, nil)
		req = req.WithContext(context.WithValue(req.Context(), ContextKeyUserID, tt.user))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != tt.want {
			t.Errorf("%s %s %s = %d, want %d", tt.user, tt.method, tt.path, rec.Code, tt.want)
		}
	}
}
