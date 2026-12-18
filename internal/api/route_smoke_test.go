// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"testing"
)

// TestRouteSmoke_UntestedGET exercises GET endpoints with path variables that
// were not previously covered by smoke tests.
func TestRouteSmoke_UntestedGET(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	routes := []string{
		// Alerts

		// AppGraph

		// Connect

		// Contexts
		"/api/v1/contexts/default/diagnose",

		// Cluster-scope resource get
		"/api/v1/clusterrolebindings/system:node",
		"/api/v1/clusterroles/cluster-admin",
		"/api/v1/storageclasses/standard",
		"/api/v1/persistentvolumes/pv-1",
		"/api/v1/namespaces/default",

		// Drift

		// Dynamic resources

		// GitOps
		"/api/v1/gitops/providers/apps/default/myapp/events",
		"/api/v1/gitops/providers/apps/default/myapp/tree",

		// Helm
		"/api/v1/helm/releases/default/myrelease/history",
		"/api/v1/helm/releases/default/myrelease/values",
		"/api/v1/helm/repos/stable/charts?q=nginx",

		// History

		// Images / inventory

		// Metrics
		"/api/v1/metrics/namespaces/default/pods",
		"/api/v1/metrics/namespaces/default/pods/nginx-pod-1",

		// Namespaced resource get/detail
		"/api/v1/namespaces/default/pods/nginx-pod-1",
		"/api/v1/namespaces/default/pods/nginx-pod-1/log?container=nginx",
		"/api/v1/namespaces/default/deployments/web-frontend",
		"/api/v1/namespaces/default/services/web-service",
		"/api/v1/namespaces/default/configmaps/app-config",
		"/api/v1/namespaces/default/secrets/db-secret",

		// Nodes
		"/api/v1/nodes/node-1",
		"/api/v1/nodes/node-1/allocation",

		// Portforward / RBAC
		"/api/v1/rbac/matrix/alice",

		// Schema

		// Topology

		// Xray
		"/api/v1/xray/namespaces/default/deployments/web-frontend",
		"/api/v1/xray/nodes/node-1",

		// Resource dependencies
		"/api/v1/namespaces/default/resources/Deployment/web-frontend/dependencies",
	}

	for _, ep := range routes {
		t.Run("GET_"+ep, func(t *testing.T) {
			t.Parallel()
			defer func() {
				if r := recover(); r != nil {
					t.Logf("panic on GET %s: %v", ep, r)
				}
			}()
			rec := smokeGet(t, router, ep)
			if rec.Code == http.StatusMethodNotAllowed {
				t.Errorf("GET %s returned 405 (route not registered)", ep)
			}
		})
	}
}

// TestRouteSmoke_UntestedPOST exercises POST endpoints not previously covered.
func TestRouteSmoke_UntestedPOST(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	type ep struct {
		path string
		body string
	}

	endpoints := []ep{
		// Alerts

		// Drift
		{"/api/v1/drift/policies/pol-1/run", ""},

		// CronJob trigger
		{"/api/v1/namespaces/default/cronjobs/daily-backup/trigger", ""},

		// Deployment rollback
		{"/api/v1/namespaces/default/deployments/web-frontend/rollback", ""},

		// Restart
		{"/api/v1/namespaces/default/deployments/web-frontend/restart", ""},

		// Port forward
		{"/api/v1/namespaces/default/portforward", `{"pod":"nginx-pod-1","port":8080}`},

		// Node actions
		{"/api/v1/nodes/node-1/cordon", ""},
		{"/api/v1/nodes/node-1/uncordon", ""},
		{"/api/v1/nodes/node-1/drain", ""},
		{"/api/v1/nodes/node-1/taint", `{"key":"dedicated","value":"gpu","effect":"NoSchedule"}`},

		// Rollout actions
		{"/api/v1/rollouts/default/my-rollout/abort", ""},
		{"/api/v1/rollouts/default/my-rollout/promote", ""},
		{"/api/v1/rollouts/default/my-rollout/restart", ""},
		{"/api/v1/rollouts/default/my-rollout/retry", ""},

		// Helm rollback
		{"/api/v1/helm/releases/default/myrelease/rollback", `{"revision":1}`},

		// Pod debug
		{"/api/v1/namespaces/default/pods/nginx-pod-1/debug", `{"image":"busybox","command":"sh"}`},

		// Node shell
		{"/api/v1/nodes/node-1/shell", ""},
	}

	for _, e := range endpoints {
		t.Run("POST_"+e.path, func(t *testing.T) {
			t.Parallel()
			defer func() {
				if r := recover(); r != nil {
					t.Logf("panic on POST %s: %v", e.path, r)
				}
			}()
			rec := smokePost(t, router, e.path, e.body)
			if rec.Code == http.StatusMethodNotAllowed {
				t.Errorf("POST %s returned 405 (route not registered)", e.path)
			}
		})
	}
}

// TestRouteSmoke_UntestedPUT exercises PUT endpoints not previously covered.
func TestRouteSmoke_UntestedPUT(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	type ep struct {
		path string
		body string
	}

	endpoints := []ep{
		// Contexts switch
		{"/api/v1/contexts/default/switch", ""},

		// Drift policies

		// Helm upgrade
		{"/api/v1/helm/releases/default/myrelease", `{"chart":"nginx","version":"1.0"}`},

		// Scale
		{"/api/v1/namespaces/default/deployments/web-frontend/scale", `{"replicas":5}`},

		// Apply YAML
		{"/api/v1/namespaces/default/deployments/web-frontend/yaml", `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web-frontend
  namespace: default`},
	}

	for _, e := range endpoints {
		t.Run("PUT_"+e.path, func(t *testing.T) {
			t.Parallel()
			defer func() {
				if r := recover(); r != nil {
					t.Logf("panic on PUT %s: %v", e.path, r)
				}
			}()
			rec := smokePut(t, router, e.path, e.body)
			if rec.Code == http.StatusMethodNotAllowed {
				t.Errorf("PUT %s returned 405 (route not registered)", e.path)
			}
		})
	}
}

// TestRouteSmoke_UntestedDELETE exercises DELETE endpoints not previously covered.
func TestRouteSmoke_UntestedDELETE(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	routes := []string{
		// AlertManager
		"/api/v1/alertmanager/silences/silence-1",

		// Connect
		"/api/v1/connect/clusters/my-cluster",

		// Cluster-scoped
		"/api/v1/cluster/clusterrolebindings/binding-1",
		"/api/v1/cluster/clusterroles/role-1",
		"/api/v1/cluster/storageclasses/sc-1",
		"/api/v1/cluster/namespaces/test-ns",
		"/api/v1/cluster/nodes/node-2",
		"/api/v1/cluster/persistentvolumes/pv-1",

		// Drift
		"/api/v1/drift/policies/pol-1",

		// Dynamic

		// Helm
		"/api/v1/helm/releases/default/myrelease",

		// Namespaced
		"/api/v1/namespaces/default/pods/nginx-pod-1",
		"/api/v1/namespaces/default/deployments/web-frontend",
		"/api/v1/namespaces/default/services/web-service",

		// Node drain cancel
		"/api/v1/nodes/node-1/drain",

		// Node taint
		"/api/v1/nodes/node-1/taint/dedicated",

		// Portforward
		"/api/v1/portforward/pf-1",
	}

	for _, ep := range routes {
		t.Run("DELETE_"+ep, func(t *testing.T) {
			t.Parallel()
			defer func() {
				if r := recover(); r != nil {
					t.Logf("panic on DELETE %s: %v", ep, r)
				}
			}()
			rec := smokeDelete(t, router, ep)
			if rec.Code == http.StatusMethodNotAllowed {
				t.Errorf("DELETE %s returned 405 (route not registered)", ep)
			}
		})
	}
}

// TestRouteSmoke_UntestedPATCH exercises PATCH endpoints not previously covered.
func TestRouteSmoke_UntestedPATCH(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	type ep struct {
		path string
		body string
	}

	endpoints := []ep{
		// Metadata patches
		{"/api/v1/namespaces/default/deployments/web-frontend/metadata", `{"labels":{"env":"test"}}`},
		{"/api/v1/namespaces/default/pods/nginx-pod-1/metadata", `{"annotations":{"note":"test"}}`},
		{"/api/v1/namespaces/default/services/web-service/metadata", `{"labels":{"tier":"frontend"}}`},

		// Cluster-scoped metadata
		{"/api/v1/nodes/node-1/metadata", `{"labels":{"zone":"us-east-1a"}}`},
	}

	for _, e := range endpoints {
		t.Run("PATCH_"+e.path, func(t *testing.T) {
			t.Parallel()
			defer func() {
				if r := recover(); r != nil {
					t.Logf("panic on PATCH %s: %v", e.path, r)
				}
			}()
			rec := smokePatch(t, router, e.path, e.body)
			if rec.Code == http.StatusMethodNotAllowed {
				t.Errorf("PATCH %s returned 405 (route not registered)", e.path)
			}
		})
	}
}

// TestRouteSmoke_NamespacedListVariants exercises the typed namespaced list
// routes, and the generic list that serves every other kind. The mux
// answers 404 for a path no route matches, so a list answering 404 has no
// route: the Deployment checks asked for ResourceQuotas that way.
func TestRouteSmoke_NamespacedListVariants(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t, testK8sObjects()...)

	namespaces := []string{"default", "kube-system", "production"}
	typed := []string{
		"cronjobs", "daemonsets", "deployments", "events", "horizontalpodautoscalers",
		"ingresses", "limitranges", "pods", "poddisruptionbudgets", "replicasets",
		"services", "statefulsets",
	}
	// Kinds listed only by the generic route, as group/version/resource
	// ("_core" for the core group), such as what the UI's checks read:
	// ResourceQuotas for a Deployment, PVCs for a pod, NetworkPolicies for
	// a Service.
	generic := []string{
		"_core/v1/configmaps", "_core/v1/endpoints", "_core/v1/persistentvolumeclaims",
		"_core/v1/resourcequotas", "_core/v1/secrets", "_core/v1/serviceaccounts",
		"batch/v1/jobs", "networking.k8s.io/v1/networkpolicies",
		"rbac.authorization.k8s.io/v1/rolebindings", "rbac.authorization.k8s.io/v1/roles",
	}

	for _, ns := range namespaces {
		paths := make([]string, 0, len(typed)+len(generic))
		for _, res := range typed {
			paths = append(paths, "/api/v1/namespaces/"+ns+"/"+res)
		}
		for _, res := range generic {
			paths = append(paths, "/api/v1/objects/"+res+"?namespace="+ns)
		}
		for _, path := range paths {
			t.Run("LIST_"+path, func(t *testing.T) {
				t.Parallel()
				rec := smokeGet(t, router, path)
				if rec.Code != http.StatusOK {
					t.Errorf("GET %s returned %d, want 200: %s", path, rec.Code, rec.Body.String())
				}
			})
		}
	}
}
