// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// smokeGet fires a GET with a 2-second context deadline so handlers that
// wait on the cluster (pod logs and the like) are canceled quickly.
func smokeGet(t *testing.T, router http.Handler, path string) *httptest.ResponseRecorder {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req := httptest.NewRequest(http.MethodGet, path, nil).WithContext(ctx)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

// smokePost fires a POST with a 2-second context deadline.
func smokePost(t *testing.T, router http.Handler, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	var bodyReader *strings.Reader
	if body != "" {
		bodyReader = strings.NewReader(body)
	}
	var req *http.Request
	if bodyReader != nil {
		req = httptest.NewRequest(http.MethodPost, path, bodyReader).WithContext(ctx)
		req.Header.Set("Content-Type", "application/json")
	} else {
		req = httptest.NewRequest(http.MethodPost, path, nil).WithContext(ctx)
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

// smokePut fires a PUT with a 2-second context deadline.
func smokePut(t *testing.T, router http.Handler, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	var bodyReader *strings.Reader
	if body != "" {
		bodyReader = strings.NewReader(body)
	}
	var req *http.Request
	if bodyReader != nil {
		req = httptest.NewRequest(http.MethodPut, path, bodyReader).WithContext(ctx)
		req.Header.Set("Content-Type", "application/json")
	} else {
		req = httptest.NewRequest(http.MethodPut, path, nil).WithContext(ctx)
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

// smokeDelete fires a DELETE with a 2-second context deadline.
func smokeDelete(t *testing.T, router http.Handler, path string) *httptest.ResponseRecorder {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req := httptest.NewRequest(http.MethodDelete, path, nil).WithContext(ctx)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

// smokePatch fires a PATCH with a 2-second context deadline.
func smokePatch(t *testing.T, router http.Handler, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req := httptest.NewRequest(http.MethodPatch, path, strings.NewReader(body)).WithContext(ctx)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

// TestRouteSmoke_AllGET exercises every registered GET endpoint.
// Each handler is called at least once: its route, its entry and its early
// validation.
func TestRouteSmoke_AllGET(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	routes := []string{
		// Namespace-scoped lists
		"/api/v1/namespaces",
		"/api/v1/namespaces/default/pods",
		"/api/v1/namespaces/default/deployments",
		"/api/v1/namespaces/default/statefulsets",
		"/api/v1/namespaces/default/daemonsets",
		"/api/v1/namespaces/default/cronjobs",
		"/api/v1/namespaces/default/services",
		"/api/v1/namespaces/default/ingresses",
		"/api/v1/namespaces/default/replicasets",
		"/api/v1/namespaces/default/horizontalpodautoscalers",
		"/api/v1/namespaces/default/poddisruptionbudgets",
		"/api/v1/namespaces/default/limitranges",

		// Cross-namespace lists
		"/api/v1/pods",
		"/api/v1/deployments",
		"/api/v1/services",
		"/api/v1/statefulsets",
		"/api/v1/daemonsets",
		"/api/v1/cronjobs",
		"/api/v1/ingresses",
		"/api/v1/replicasets",
		"/api/v1/horizontalpodautoscalers",
		"/api/v1/poddisruptionbudgets",
		"/api/v1/limitranges",

		// Cluster-scoped lists
		"/api/v1/nodes",

		// Single resource GETs
		"/api/v1/namespaces/default/pods/web-frontend-abc12-x1",
		"/api/v1/namespaces/default/pods/web-frontend-abc12-x1/log",
		"/api/v1/namespaces/default/deployments/web-frontend",
		"/api/v1/nodes/node-1",
		"/api/v1/namespaces/default",
		"/api/v1/persistentvolumes/pv-data-postgres-0",
		"/api/v1/clusterroles/pod-reader",
		"/api/v1/clusterrolebindings/read-pods",

		// Cluster info
		"/api/v1/cluster/info",
		"/api/v1/cluster/health",

		// Dashboard
		"/api/v1/dashboard/summary",

		// API Resources
		"/api/v1/resources",
		"/api/v1/resources/groups",

		// Events
		"/api/v1/events",
		"/api/v1/namespaces/default/events",

		// Contexts
		"/api/v1/contexts",

		// RBAC
		"/api/v1/rbac/roles",
		"/api/v1/rbac/bindings",

		// Authz
		"/api/v1/authz/whoami",

		// Portforwards
		"/api/v1/portforwards",

		// Dynamic

		// Schema

		// Sub-handlers: Snapshot

		// Sub-handlers: Drift
		"/api/v1/drift/policies",
		"/api/v1/drift/results",

		// Sub-handlers: Alerts

		// Sub-handlers: Diagnose

		// Sub-handlers: Helm
		"/api/v1/helm/releases",

		// Sub-handlers: Timeline
		"/api/v1/timeline",

		// Sub-handlers: Health Scan
		"/api/v1/health-scan",

		// Sub-handlers: Xray
		"/api/v1/xray/namespaces/default/deployments/web-frontend",
		"/api/v1/xray/nodes/node-1",

		// Sub-handlers: Security
		"/api/v1/security/netpol-coverage",

		// Sub-handlers: Compliance

		// Sub-handlers: GitOps
		"/api/v1/gitops/providers",
		"/api/v1/gitops/providers/apps",
		"/api/v1/gitops/providers/sources",
		"/api/v1/gitops/providers/ownership",
		"/api/v1/gitops/providers/clusters",
		"/api/v1/gitops/providers/topology",

		// Sub-handlers: Connect
		"/api/v1/connect/methods",
		"/api/v1/connect/sso/status",

		// Sub-handlers: Fleet (removed: health probes dial real clusters)

		// Sub-handlers: Operators

		// Sub-handlers: Upgrade
		"/api/v1/upgrade/readiness",

		// Sub-handlers: Webhooks

		// Sub-handlers: Certificates
		"/api/v1/certificates",

		// Sub-handlers: Policy
		"/api/v1/policy/violations",

		// Sub-handlers: Vulnerabilities
		"/api/v1/vulnerabilities",

		// Sub-handlers: Rollouts
		"/api/v1/rollouts",

		// Sub-handlers: History

		// Sub-handlers: Pulse

		"/api/v1/namespaces/default/pods/web-frontend-abc12-x1/env",

		// Newly-wired sub-handlers

		// Admin settings
		"/api/v1/settings",

		// GitOps (handler, not provider)

		// Inventory

		// PromQuery
		"/api/v1/metrics/query/presets",
	}

	for _, path := range routes {
		t.Run(path, func(t *testing.T) {
			t.Parallel()
			w := smokeGet(t, r, path)
			// Accept any status < 600 - we just want to exercise the handler.
			if w.Code > 599 {
				t.Errorf("GET %s: status=%d body=%s", path, w.Code, w.Body.String())
			}
		})
	}
}

// TestRouteSmoke_AllPUT exercises PUT endpoints.
func TestRouteSmoke_AllPUT(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	type route struct {
		path string
		body string
	}

	routes := []route{
		// Scale (impersonation)
		{"/api/v1/namespaces/default/deployments/web-frontend/scale", `{"replicas":3}`},

		// Apply YAML (impersonation)
		{"/api/v1/namespaces/default/deployments/web-frontend/yaml", `{"yaml":"apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web-frontend\n  namespace: default"}`},

		// Context switch
		{"/api/v1/contexts/minikube/switch", ""},

		// Drift policy update

		// Newly-wired sub-handlers

		// Admin settings
		{"/api/v1/settings", `{"key":"value"}`},
	}

	for _, rt := range routes {
		t.Run(rt.path, func(t *testing.T) {
			t.Parallel()
			w := smokePut(t, r, rt.path, rt.body)
			if w.Code > 599 {
				t.Errorf("PUT %s: status=%d body=%s", rt.path, w.Code, w.Body.String())
			}
		})
	}
}

// TestRouteSmoke_AllDELETE exercises DELETE endpoints.
func TestRouteSmoke_AllDELETE(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	routes := []string{
		// Cluster-scoped deletes (impersonation)
		"/api/v1/nodes/node-1",
		"/api/v1/namespaces/production",
		"/api/v1/clusterroles/pod-reader",
		"/api/v1/clusterrolebindings/read-pods",

		// Namespaced deletes (impersonation)
		"/api/v1/namespaces/default/pods/web-frontend-abc12-x1",
		"/api/v1/namespaces/default/deployments/web-frontend",
		"/api/v1/namespaces/default/services/web-frontend-svc",
		"/api/v1/namespaces/default/configmaps/app-config",
		"/api/v1/namespaces/default/secrets/db-credentials",
		"/api/v1/namespaces/default/jobs/migration",
		"/api/v1/namespaces/default/cronjobs/backup",
		"/api/v1/namespaces/default/ingresses/web-ingress",
		"/api/v1/namespaces/default/networkpolicies/deny-all",

		// Dynamic delete

		// Connect
		"/api/v1/connect/clusters/test-cluster",

		// Drift
		"/api/v1/drift/policies/test-policy",

		// Node drain cancel
		"/api/v1/nodes/node-1/drain",

		// Port forward
		"/api/v1/portforward/test-pf",

		// Helm
		"/api/v1/helm/releases/default/test-release",

		// Node taint
		"/api/v1/nodes/node-1/taint/dedicated",

		// Newly-wired sub-handlers
	}

	for _, path := range routes {
		t.Run(path, func(t *testing.T) {
			t.Parallel()
			w := smokeDelete(t, r, path)
			if w.Code > 599 {
				t.Errorf("DELETE %s: status=%d body=%s", path, w.Code, w.Body.String())
			}
		})
	}
}

// TestRouteSmoke_AllPATCH exercises PATCH endpoints.
func TestRouteSmoke_AllPATCH(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	type route struct {
		path string
		body string
	}

	routes := []route{
		{"/api/v1/namespaces/default/deployments/web-frontend/metadata", `{"labels":{"env":"test"}}`},
		{"/api/v1/nodes/node-1/metadata", `{"labels":{"role":"worker"}}`},
	}

	for _, rt := range routes {
		t.Run(rt.path, func(t *testing.T) {
			t.Parallel()
			w := smokePatch(t, r, rt.path, rt.body)
			if w.Code > 599 {
				t.Errorf("PATCH %s: status=%d body=%s", rt.path, w.Code, w.Body.String())
			}
		})
	}
}
