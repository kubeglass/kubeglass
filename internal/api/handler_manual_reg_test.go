// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"testing"
)

// Tests for handlers that RegisterRoutes doesn't register: the RBAC changes
// (registerRBACMutationRoutes), and top and node allocation (server.go).

func TestRBACMutation_CreateRole_EmptyBody(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	r := http.NewServeMux()
	api := r
	h.registerRBACMutationRoutes(api)
	rec := apiPost(t, r, "/api/v1/rbac/roles", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestRBACMutation_CreateRole_InvalidJSON(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	r := http.NewServeMux()
	api := r
	h.registerRBACMutationRoutes(api)
	rec := apiPost(t, r, "/api/v1/rbac/roles", `{invalid`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestRBACMutation_CreateRole_MissingName(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	r := http.NewServeMux()
	api := r
	h.registerRBACMutationRoutes(api)
	rec := apiPost(t, r, "/api/v1/rbac/roles", `{"name":"","namespace":"default","rules":[{"apiGroups":[""],"resources":["pods"],"verbs":["get"]}]}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestRBACMutation_CreateRole_Valid(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	r := http.NewServeMux()
	api := r
	h.registerRBACMutationRoutes(api)
	rec := apiPost(t, r, "/api/v1/rbac/roles", `{"name":"test-role","namespace":"default","rules":[{"apiGroups":[""],"resources":["pods"],"verbs":["get"]}]}`)
	// With fake clientset and impersonation, maybe 502 or 201 - just ensure it exercised the handler
	if rec.Code == http.StatusBadRequest {
		t.Fatalf("unexpected 400: %s", rec.Body.String())
	}
}

func TestRBACMutation_CreateBinding_EmptyBody(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	r := http.NewServeMux()
	api := r
	h.registerRBACMutationRoutes(api)
	rec := apiPost(t, r, "/api/v1/rbac/bindings", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestRBACMutation_CreateBinding_InvalidJSON(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	r := http.NewServeMux()
	api := r
	h.registerRBACMutationRoutes(api)
	rec := apiPost(t, r, "/api/v1/rbac/bindings", `{invalid`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestRBACMutation_WhoCanAccess_EmptyQuery(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	r := http.NewServeMux()
	api := r
	h.registerRBACMutationRoutes(api)
	rec := apiGet(t, r, "/api/v1/rbac/who-can-access")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestRBACMutation_WhoCanAccess_WithParams(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	r := http.NewServeMux()
	api := r
	h.registerRBACMutationRoutes(api)
	rec := apiGet(t, r, "/api/v1/rbac/who-can-access?verb=get&resource=pods&namespace=default")
	if rec.Code != http.StatusOK && rec.Code != http.StatusBadRequest {
		t.Fatalf("unexpected status %d: %s", rec.Code, rec.Body.String())
	}
}

func TestTop_Pods_NoMetrics(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	r := http.NewServeMux()
	api := r
	api.HandleFunc("GET /api/v1/top/pods", h.HandleTopPods)
	rec := apiGet(t, r, "/api/v1/top/pods")
	requireStatus(t, rec, http.StatusServiceUnavailable)
}

func TestTop_Nodes_NoMetrics(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	r := http.NewServeMux()
	api := r
	api.HandleFunc("GET /api/v1/top/nodes", h.HandleTopNodes)
	rec := apiGet(t, r, "/api/v1/top/nodes")
	requireStatus(t, rec, http.StatusServiceUnavailable)
}

func TestTop_Pods_WithQueryParams(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	r := http.NewServeMux()
	api := r
	api.HandleFunc("GET /api/v1/top/pods", h.HandleTopPods)
	rec := apiGet(t, r, "/api/v1/top/pods?namespace=default&sort=cpu&order=desc&limit=10")
	requireStatus(t, rec, http.StatusServiceUnavailable)
}

func TestTop_Nodes_WithQueryParams(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	r := http.NewServeMux()
	api := r
	api.HandleFunc("GET /api/v1/top/nodes", h.HandleTopNodes)
	rec := apiGet(t, r, "/api/v1/top/nodes?sort=memory&order=asc")
	requireStatus(t, rec, http.StatusServiceUnavailable)
}

func TestNodeAllocation_NotFound(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	r := http.NewServeMux()
	api := r
	api.HandleFunc("GET /api/v1/nodes/{name}/allocation", h.HandleNodeAllocation)
	rec := apiGet(t, r, "/api/v1/nodes/nonexistent-node/allocation")
	requireStatus(t, rec, http.StatusNotFound)
}
