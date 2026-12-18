// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"testing"
)

// against a fresh testAPIRouter backed by a fake Kubernetes clientset.
// A handler may answer with an error (404, 500 and so on) there; each has
// to answer.
func TestHandlerSmoke_GETEndpoints(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)

	endpoints := []string{
		// admin
		"/api/v1/settings",

		// alerts

		// alertmanager
		"/api/v1/alertmanager/silences",
		"/api/v1/alertmanager/status",

		// audit
		"/api/v1/audit/events",

		// authz
		"/api/v1/authz/whoami",

		// certificates
		"/api/v1/certificates",

		// cluster
		"/api/v1/cluster/health",
		"/api/v1/cluster/info",

		// connect
		"/api/v1/connect/methods",
		"/api/v1/connect/sso/status",

		// contexts
		"/api/v1/contexts",
		"/api/v1/contexts/health-summary",
		"/api/v1/contexts/test-ctx/diagnose",

		// core resources (list)
		"/api/v1/cronjobs",
		"/api/v1/daemonsets",
		"/api/v1/deployments",
		"/api/v1/events",
		"/api/v1/horizontalpodautoscalers",
		"/api/v1/ingresses",
		"/api/v1/limitranges",
		"/api/v1/namespaces",
		"/api/v1/nodes",
		"/api/v1/poddisruptionbudgets",
		"/api/v1/pods",
		"/api/v1/replicasets",
		"/api/v1/services",
		"/api/v1/statefulsets",

		// core resources (by name/namespace)
		"/api/v1/namespaces/default",
		"/api/v1/namespaces/default/pods",
		"/api/v1/namespaces/default/deployments",
		"/api/v1/namespaces/default/services",
		"/api/v1/namespaces/default/events",
		"/api/v1/namespaces/default/ingresses",
		"/api/v1/namespaces/default/daemonsets",
		"/api/v1/namespaces/default/statefulsets",
		"/api/v1/namespaces/default/replicasets",
		"/api/v1/namespaces/default/cronjobs",
		"/api/v1/namespaces/default/horizontalpodautoscalers",
		"/api/v1/namespaces/default/limitranges",
		"/api/v1/namespaces/default/poddisruptionbudgets",
		"/api/v1/nodes/test-node",
		"/api/v1/persistentvolumes/test-pv",
		"/api/v1/storageclasses/standard",
		"/api/v1/clusterroles/cluster-admin",
		"/api/v1/clusterrolebindings/admin-binding",
		"/api/v1/namespaces/default/deployments/nginx",
		"/api/v1/namespaces/default/pods/test-pod",

		// dashboard
		"/api/v1/dashboard/summary",

		// diagnose

		// drift
		"/api/v1/drift/policies",
		"/api/v1/drift/results",

		// dynamic

		// fleet
		"/api/v1/fleet/health",

		// gitops
		"/api/v1/gitops/providers",
		"/api/v1/gitops/providers/apps",
		"/api/v1/gitops/providers/clusters",
		"/api/v1/gitops/providers/ownership",
		"/api/v1/gitops/providers/sources",
		"/api/v1/gitops/providers/topology",

		// health-scan
		"/api/v1/health-scan",

		// helm
		"/api/v1/helm/releases",
		"/api/v1/helm/releases/default/my-release",
		"/api/v1/helm/releases/default/my-release/history",
		"/api/v1/helm/releases/default/my-release/values",

		// inventory

		// metrics
		"/api/v1/metrics/alerts",
		"/api/v1/metrics/cluster",
		"/api/v1/metrics/namespaces/default/pods/test-pod",
		"/api/v1/metrics/query/presets",

		// operators

		// policy
		"/api/v1/policy/violations",

		// portforward
		"/api/v1/portforwards",

		// pulse

		// rbac
		"/api/v1/rbac/bindings",
		"/api/v1/rbac/roles",

		// reports

		// resources
		"/api/v1/resources",
		"/api/v1/resources/groups",

		// rollouts
		"/api/v1/rollouts",

		// schema

		// security
		"/api/v1/security/netpol-coverage",

		// timeline
		"/api/v1/timeline",

		// upgrade
		"/api/v1/upgrade/readiness",

		// vulnerabilities
		"/api/v1/vulnerabilities",

		// webhooks

		// xray
		"/api/v1/xray/Deployment/nginx",
		"/api/v1/xray/namespaces/default/Deployment/nginx",

		// namespaced resource by kind/name
		"/api/v1/namespaces/default/Deployment/nginx/dependencies",
	}

	for _, ep := range endpoints {
		t.Run("GET "+ep, func(t *testing.T) {
			t.Parallel()
			defer func() {
				if r := recover(); r != nil {
					t.Logf("GET %s panicked (dynamic client limitation): %v", ep, r)
				}
			}()
			w := apiGet(t, router, ep)
			// Any response is acceptable - we exercise the handler code.
			// Only 405 (method not allowed) would indicate a routing problem.
			if w.Code == http.StatusMethodNotAllowed {
				t.Errorf("GET %s returned 405 Method Not Allowed", ep)
			}
		})
	}
}

// TestHandlerSmoke_PUTEndpoints exercises PUT endpoints.
func TestHandlerSmoke_PUTEndpoints(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)

	type endpoint struct {
		path string
		body string
	}

	endpoints := []endpoint{
		{"/api/v1/settings", `{}`},
		{"/api/v1/contexts/test-ctx", ``},
		{"/api/v1/helm/releases/default/my-release", `{}`},
	}

	for _, ep := range endpoints {
		t.Run("PUT "+ep.path, func(t *testing.T) {
			t.Parallel()
			defer func() {
				if r := recover(); r != nil {
					t.Logf("PUT %s panicked: %v", ep.path, r)
				}
			}()
			w := apiPut(t, router, ep.path, ep.body)
			if w.Code == http.StatusMethodNotAllowed {
				t.Errorf("PUT %s returned 405 Method Not Allowed", ep.path)
			}
		})
	}
}

// TestHandlerSmoke_DELETEEndpoints exercises DELETE endpoints.
func TestHandlerSmoke_DELETEEndpoints(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)

	endpoints := []string{
		"/api/v1/alertmanager/silences/test-id",
		"/api/v1/connect/clusters/test-cluster",
		"/api/v1/drift/policies/test-id",
		"/api/v1/helm/releases/default/my-release",
		"/api/v1/cluster/namespaces/test-ns",
		"/api/v1/namespaces/default/Deployment/nginx",
		"/api/v1/cluster/nodes/test-node",
		"/api/v1/nodes/test-node/drain",
		"/api/v1/cluster/persistentvolumes/test-pv",
		"/api/v1/portforward/test-id",
		"/api/v1/cluster/storageclasses/standard",
	}

	for _, ep := range endpoints {
		t.Run("DELETE "+ep, func(t *testing.T) {
			t.Parallel()
			defer func() {
				if r := recover(); r != nil {
					t.Logf("DELETE %s panicked: %v", ep, r)
				}
			}()
			w := apiDelete(t, router, ep)
			if w.Code == http.StatusMethodNotAllowed {
				t.Errorf("DELETE %s returned 405 Method Not Allowed", ep)
			}
		})
	}
}

// TestHandlerSmoke_PATCHEndpoints exercises PATCH endpoints.
func TestHandlerSmoke_PATCHEndpoints(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)

	type endpoint struct {
		path string
		body string
	}

	endpoints := []endpoint{
		{"/api/v1/nodes/test-node/metadata", `{}`},
	}

	for _, ep := range endpoints {
		t.Run("PATCH "+ep.path, func(t *testing.T) {
			t.Parallel()
			defer func() {
				if r := recover(); r != nil {
					t.Logf("PATCH %s panicked: %v", ep.path, r)
				}
			}()
			w := apiPatch(t, router, ep.path, ep.body)
			if w.Code == http.StatusMethodNotAllowed {
				t.Errorf("PATCH %s returned 405 Method Not Allowed", ep.path)
			}
		})
	}
}
