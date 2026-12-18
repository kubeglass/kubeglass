// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/kubeglass/kubeglass/internal/middleware"
)

const twoContextKubeconfig = `apiVersion: v1
kind: Config
clusters:
- name: a
  cluster: {server: "https://127.0.0.1:1"}
- name: b
  cluster: {server: "https://127.0.0.1:2"}
users:
- name: u
  user: {token: t}
contexts:
- name: test-context
  context: {cluster: a, user: u}
- name: other-ctx
  context: {cluster: b, user: u}
current-context: test-context
`

// Without a session, a switch would change the cluster of KubeGlass itself,
// and so every user's. Only an admin may do that.
func TestSwitchContext_WithoutASessionOnlyAdminsSwitchTheServer(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(twoContextKubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	h, router := testAPIRouter(t)
	h.config.AuthMode, h.config.AdminUsers = "oidc", "root"
	as := func(user, target string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPut, "/api/v1/contexts/"+target+"/switch", nil)
		req = req.WithContext(context.WithValue(req.Context(), middleware.ContextKeyUserID, user))
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	if rec := as("bob", "other-ctx"); rec.Code != http.StatusForbidden {
		t.Errorf("bob: status = %d %s, want 403", rec.Code, rec.Body.String())
	}
	if got := h.kubeManager.CurrentContext(); got != "test-context" {
		t.Fatalf("bob moved KubeGlass to %q", got)
	}
	requireStatus(t, as("root", "other-ctx"), http.StatusOK)
	if got := h.kubeManager.CurrentContext(); got != "other-ctx" {
		t.Errorf("an admin's switch left KubeGlass on %q", got)
	}
}
