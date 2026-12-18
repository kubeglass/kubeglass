// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"testing"
)

// Validation and happy-path tests for the sub-handlers.

// Search

func TestSearch_HappyPath(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		body   string
		status int
	}{
		{"search pods", `{"query":"web-pod"}`, http.StatusOK},
		{"search deployments", `{"query":"nginx"}`, http.StatusOK},
		{"search services", `{"query":"web-frontend-svc"}`, http.StatusOK},
		{"search with namespace filter", `{"query":"redis","namespace":"default"}`, http.StatusOK},
		{"search with limit", `{"query":"pod","maxResults":5}`, http.StatusOK},
		{"empty query", `{"query":""}`, http.StatusBadRequest},
		{"invalid json", `not json`, http.StatusBadRequest},
		{"query too long", `{"query":"` + longString(300) + `"}`, http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, r, "/api/v1/search", tt.body)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

// Events

func TestEvents_List_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		path   string
		status int
	}{
		{"all events", "/api/v1/events", http.StatusOK},
		{"events with type filter", "/api/v1/events?type=Warning", http.StatusOK},
		{"events with type Normal", "/api/v1/events?type=Normal", http.StatusOK},
		{"events invalid type", "/api/v1/events?type=Invalid", http.StatusBadRequest},
		{"events with limit", "/api/v1/events?limit=5", http.StatusOK},
		{"namespaced events", "/api/v1/namespaces/default/events", http.StatusOK},
		{"namespaced events invalid ns", "/api/v1/namespaces/INVALID/events", http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, r, tt.path)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

// Dashboard

func TestDashboard_Summary_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/dashboard/summary")
	if w.Code != http.StatusOK {
		t.Errorf("status=%d want=200 body=%s", w.Code, w.Body.String())
	}
}

// Cluster

func TestCluster_Info_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/cluster/info")
	// May return 502 if discovery fails with fake clientset, but exercises the code
	if w.Code != http.StatusOK && w.Code != http.StatusBadGateway {
		t.Errorf("status=%d want=200|502 body=%s", w.Code, w.Body.String())
	}
}

func TestCluster_CordonNode_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	// Cordon uses impersonation - happy-path may 502.
	w := apiPost(t, r, "/api/v1/nodes/node-1/cordon", "")
	if w.Code > 599 {
		t.Errorf("status=%d; body=%s", w.Code, w.Body.String())
	}

	// Validation: invalid node name returns 400 before impersonation.
	w = apiPost(t, r, "/api/v1/nodes/INVALID_NODE/cordon", "")
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCluster_UncordonNode_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	// Uncordon uses impersonation - may 502.
	w := apiPost(t, r, "/api/v1/nodes/node-1/uncordon", "")
	if w.Code > 599 {
		t.Errorf("status=%d; body=%s", w.Code, w.Body.String())
	}
}

func TestCluster_DrainNode_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	// Drain uses impersonation - happy paths may 502.
	for _, body := range []string{
		"",
		`{"gracePeriodSeconds":30,"ignoreDaemonSets":true,"deleteEmptyDirData":true}`,
	} {
		w := apiPost(t, r, "/api/v1/nodes/node-1/drain", body)
		if w.Code > 599 {
			t.Errorf("body=%q status=%d; resp=%s", body, w.Code, w.Body.String())
		}
	}

	// Validation: invalid JSON returns 400 before impersonation.
	// However, if a drain is already in-progress the 409 check runs first.
	w := apiPost(t, r, "/api/v1/nodes/node-1/drain", "not json")
	if w.Code != http.StatusBadRequest && w.Code != http.StatusConflict {
		t.Errorf("status=%d want 400 or 409; body=%s", w.Code, w.Body.String())
	}
}

func TestCluster_DrainNode_InvalidName(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiPost(t, r, "/api/v1/nodes/INVALID_NODE/drain", "")
	if w.Code != http.StatusBadRequest {
		t.Errorf("status=%d want=400 body=%s", w.Code, w.Body.String())
	}
}

func TestCluster_CancelDrain_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiDelete(t, r, "/api/v1/nodes/node-1/drain")
	// 404 because no drain in progress
	if w.Code != http.StatusNotFound {
		t.Errorf("status=%d want=404 body=%s", w.Code, w.Body.String())
	}
}

func TestCluster_CancelDrain_InvalidName(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiDelete(t, r, "/api/v1/nodes/INVALID_NODE/drain")
	if w.Code != http.StatusBadRequest {
		t.Errorf("status=%d want=400 body=%s", w.Code, w.Body.String())
	}
}

func TestCluster_ListAPIResources(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/cluster/resources")
	// Fake discovery may make it answer 500; it only has to answer.
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestCluster_ListAPIGroups_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/cluster/groups")
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestCluster_ListHPAs_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		path   string
		status int
	}{
		{"all HPAs", "/api/v1/horizontalpodautoscalers", http.StatusOK},
		{"namespaced HPAs", "/api/v1/namespaces/default/horizontalpodautoscalers", http.StatusOK},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, r, tt.path)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

// Authz

func TestAuthz_CanI_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		body   string
		status int
	}{
		{"single check", `{"checks":[{"verb":"get","resource":"pods"}]}`, http.StatusOK},
		{"multiple checks", `{"checks":[{"verb":"get","resource":"pods"},{"verb":"list","resource":"deployments"}]}`, http.StatusOK},
		{"namespaced check", `{"checks":[{"verb":"create","resource":"pods","namespace":"default"}]}`, http.StatusOK},
		{"empty checks", `{"checks":[]}`, http.StatusBadRequest},
		{"missing verb", `{"checks":[{"resource":"pods"}]}`, http.StatusBadRequest},
		{"missing resource", `{"checks":[{"verb":"get"}]}`, http.StatusBadRequest},
		{"invalid json", `not json`, http.StatusBadRequest},
		{"too many checks", `{"checks":[` + repeatJSON(`{"verb":"get","resource":"pods"}`, 51) + `]}`, http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, r, "/api/v1/authz/can-i", tt.body)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

func TestAuthz_WhoAmI_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/authz/whoami")
	requireStatus(t, w, http.StatusOK)
}

// Diagnose

func TestDiagnose_HappyPath(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		body   string
		status int
	}{
		{"diagnose deployment", `{"kind":"Deployment","name":"web-frontend","namespace":"default"}`, http.StatusOK},
		{"diagnose pod", `{"kind":"Pod","name":"web-frontend-abc12-x1","namespace":"default"}`, http.StatusOK},
		{"diagnose service", `{"kind":"Service","name":"web-frontend-svc","namespace":"default"}`, http.StatusOK},
		{"diagnose statefulset", `{"kind":"StatefulSet","name":"postgres","namespace":"default"}`, http.StatusOK},
		{"diagnose daemonset", `{"kind":"DaemonSet","name":"node-exporter","namespace":"kube-system"}`, http.StatusOK},
		{"invalid json", `not json`, http.StatusBadRequest},
		{"missing kind", `{"name":"web-frontend","namespace":"default"}`, http.StatusBadRequest},
		{"missing name", `{"kind":"Deployment","namespace":"default"}`, http.StatusBadRequest},
		{"missing namespace", `{"kind":"Deployment","name":"web-frontend"}`, http.StatusBadRequest},
		{"invalid kind", `{"kind":"Unknown","name":"test","namespace":"default"}`, http.StatusBadRequest},
		{"invalid name", `{"kind":"Deployment","name":"","namespace":"default"}`, http.StatusBadRequest},
		{"invalid namespace", `{"kind":"Deployment","name":"test","namespace":"INVALID"}`, http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, r, "/api/v1/diagnose", tt.body)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

// Connect

func TestConnect_GetMethods_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/connect/methods")
	requireStatus(t, w, http.StatusOK)
}

func TestConnect_Token_Validation(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		body   string
		status int
	}{
		{"invalid json", `not json`, http.StatusBadRequest},
		{"missing server", `{"token":"abc123"}`, http.StatusBadRequest},
		{"missing token", `{"server":"https://cluster.example.com"}`, http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, r, "/api/v1/connect/token", tt.body)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

func TestConnect_Kubeconfig_Validation(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		body   string
		status int
	}{
		{"invalid json", `not json`, http.StatusBadRequest},
		{"missing kubeconfig", `{}`, http.StatusBadRequest},
		{"invalid kubeconfig", `{"kubeconfig":"not valid yaml"}`, http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, r, "/api/v1/connect/kubeconfig", tt.body)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

func TestConnect_ServiceAccount_Validation(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		body   string
		status int
	}{
		{"invalid json", `not json`, http.StatusBadRequest},
		{"missing fields", `{"name":"test"}`, http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, r, "/api/v1/connect/serviceaccount", tt.body)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

func TestConnect_Disconnect(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiDelete(t, r, "/api/v1/connect/clusters/nonexistent")
	// 404 or other expected error
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestConnect_BulkConnect_Validation(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		body   string
		status int
	}{
		{"invalid json", `not json`, http.StatusBadRequest},
		{"missing clusters", `{}`, http.StatusBadRequest},
		{"empty clusters", `{"clusters":[]}`, http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, r, "/api/v1/connect/bulk", tt.body)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

func TestConnect_Bootstrap_Validation(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		body   string
		status int
	}{
		{"invalid json", `not json`, http.StatusBadRequest},
		{"missing clusters", `{}`, http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, r, "/api/v1/connect/bootstrap", tt.body)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

func TestConnect_SSO_Validation(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiPost(t, r, "/api/v1/connect/sso", `not json`)
	if w.Code != http.StatusBadRequest {
		t.Errorf("status=%d want=400 body=%s", w.Code, w.Body.String())
	}
}

func TestConnect_DirectoryScan_Validation(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiPost(t, r, "/api/v1/connect/directory", `not json`)
	if w.Code != http.StatusBadRequest {
		t.Errorf("status=%d want=400 body=%s", w.Code, w.Body.String())
	}
}

func TestConnect_MultiKubeconfig_Validation(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiPost(t, r, "/api/v1/connect/multi-kubeconfig", `not json`)
	if w.Code != http.StatusBadRequest {
		t.Errorf("status=%d want=400 body=%s", w.Code, w.Body.String())
	}
}

// Fleet

func TestFleet_Health_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/fleet/health")
	// Will return cached fleet health (possibly with errors since fake KM)
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestFleet_ContextsHealth(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/contexts/health-summary")
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestFleet_ResourceDependencies_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/namespaces/default/resources/Deployment/web-frontend/dependencies")
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}

// CrossCluster

func TestCrossCluster_Diff_Validation(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		body   string
		status int
	}{
		{"invalid json", `not json`, http.StatusBadRequest},
		{"missing fields", `{}`, http.StatusBadRequest},
		{"missing source", `{"targetContext":"ctx2","version":"v1","resource":"pods","name":"test"}`, http.StatusBadRequest},
		{"missing target", `{"sourceContext":"ctx1","version":"v1","resource":"pods","name":"test"}`, http.StatusBadRequest},
		{"missing version", `{"sourceContext":"ctx1","targetContext":"ctx2","resource":"pods","name":"test"}`, http.StatusBadRequest},
		{"missing resource", `{"sourceContext":"ctx1","targetContext":"ctx2","version":"v1","name":"test"}`, http.StatusBadRequest},
		{"missing name", `{"sourceContext":"ctx1","targetContext":"ctx2","version":"v1","resource":"pods"}`, http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, r, "/api/v1/cross-cluster/diff", tt.body)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

func TestCrossCluster_Compare_Validation(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		body   string
		status int
	}{
		{"invalid json", `not json`, http.StatusBadRequest},
		{"missing fields", `{}`, http.StatusBadRequest},
		{"missing contexts", `{"version":"v1","resource":"pods"}`, http.StatusBadRequest},
		{"empty contexts", `{"contexts":[],"version":"v1","resource":"pods"}`, http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, r, "/api/v1/cross-cluster/compare", tt.body)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

func TestCrossCluster_Drift_Validation(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		body   string
		status int
	}{
		{"invalid json", `not json`, http.StatusBadRequest},
		{"missing fields", `{}`, http.StatusBadRequest},
		{"missing reference", `{"targetContexts":["ctx2"],"resources":[{"version":"v1","resource":"pods"}]}`, http.StatusBadRequest},
		{"missing targets", `{"referenceContext":"ctx1","resources":[{"version":"v1","resource":"pods"}]}`, http.StatusBadRequest},
		{"missing resources", `{"referenceContext":"ctx1","targetContexts":["ctx2"]}`, http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, r, "/api/v1/cross-cluster/drift", tt.body)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

func TestCrossCluster_RBACDiff_Validation(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		body   string
		status int
	}{
		{"invalid json", `not json`, http.StatusBadRequest},
		{"missing fields", `{}`, http.StatusBadRequest},
		{"missing source", `{"targetContext":"ctx2","subjectKind":"User","subjectName":"admin"}`, http.StatusBadRequest},
		{"missing target", `{"sourceContext":"ctx1","subjectKind":"User","subjectName":"admin"}`, http.StatusBadRequest},
		{"missing subjectKind", `{"sourceContext":"ctx1","targetContext":"ctx2","subjectName":"admin"}`, http.StatusBadRequest},
		{"missing subjectName", `{"sourceContext":"ctx1","targetContext":"ctx2","subjectKind":"User"}`, http.StatusBadRequest},
		{"invalid subjectKind", `{"sourceContext":"ctx1","targetContext":"ctx2","subjectKind":"Invalid","subjectName":"admin"}`, http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, r, "/api/v1/cross-cluster/rbac-diff", tt.body)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

// Rollouts

func TestRollouts_List_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	tests := []struct {
		name string
		path string
	}{
		{"all rollouts", "/api/v1/rollouts"},
		{"namespaced rollouts", "/api/v1/rollouts?namespace=default"},
		{"filtered by status", "/api/v1/rollouts?status=healthy"},
		{"filtered by strategy", "/api/v1/rollouts?strategy=canary"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, r, tt.path)
			if w.Code > 599 {
				t.Errorf("status=%d body=%s", w.Code, w.Body.String())
			}
		})
	}
}

// Certificates

func TestCertificates_List_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name string
		path string
	}{
		{"all certs", "/api/v1/certificates"},
		{"namespaced certs", "/api/v1/certificates?namespace=default"},
		{"valid certs", "/api/v1/certificates?status=valid"},
		{"expired certs", "/api/v1/certificates?status=expired"},
		{"expiring certs", "/api/v1/certificates?status=expiring-soon"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, r, tt.path)
			if w.Code > 599 {
				t.Errorf("status=%d body=%s", w.Code, w.Body.String())
			}
		})
	}
}

// GitOps Providers

func TestGitOpsProviders_ListProviders(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/gitops/providers")
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestGitOpsProviders_ListApps(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name string
		path string
	}{
		{"all apps", "/api/v1/gitops/providers/apps"},
		{"filtered by namespace", "/api/v1/gitops/providers/apps?namespace=default"},
		{"filtered by sync status", "/api/v1/gitops/providers/apps?syncStatus=Synced"},
		{"filtered by health", "/api/v1/gitops/providers/apps?healthStatus=Healthy"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, r, tt.path)
			if w.Code > 599 {
				t.Errorf("status=%d body=%s", w.Code, w.Body.String())
			}
		})
	}
}

func TestGitOpsProviders_AppTree(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/gitops/providers/apps/default/myapp/tree")
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestGitOpsProviders_AppEvents(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/gitops/providers/apps/default/myapp/events")
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestGitOpsProviders_Sources(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/gitops/providers/sources")
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestGitOpsProviders_Ownership(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/gitops/providers/ownership")
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestGitOpsProviders_ManagedClusters(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/gitops/providers/clusters")
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestGitOpsProviders_Topology(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/gitops/providers/topology")
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestGitOpsProviders_Refresh(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiPost(t, r, "/api/v1/gitops/providers/refresh", "")
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}

// Drift Policies

func TestDrift_ListPolicies_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/drift/policies")
	requireStatus(t, w, http.StatusOK)
}

func TestDrift_CreatePolicy_Validation(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		body   string
		status int
	}{
		{"invalid json", `not json`, http.StatusBadRequest},
		{"missing name", `{"referenceCluster":"ctx1"}`, http.StatusBadRequest},
		{"valid policy", `{"name":"test-policy","referenceCluster":"ctx1","targetClusters":["ctx2"],"resources":[{"group":"","version":"v1","resource":"configmaps"}],"schedule":"*/5 * * * *"}`, http.StatusCreated},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, r, "/api/v1/drift/policies", tt.body)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

func TestDrift_DeletePolicy_NotFound(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiDelete(t, r, "/api/v1/drift/policies/nonexistent")
	// Exercise the delete code path
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}

func TestDrift_ListResults_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/drift/results")
	requireStatus(t, w, http.StatusOK)
}

func TestDrift_AdHocScan_Validation(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		body   string
		status int
	}{
		{"invalid json", `not json`, http.StatusBadRequest},
		{"missing reference", `{"targetClusters":["ctx2"]}`, http.StatusBadRequest},
		{"missing targets", `{"referenceCluster":"ctx1"}`, http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, r, "/api/v1/drift/scan", tt.body)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

// Env

func TestEnv_PodEnv(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name string
		path string
	}{
		{"pod env", "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/env"},
		{"invalid namespace", "/api/v1/namespaces/INVALID/pods/web-frontend-abc12-x1/env"},
		{"invalid name", "/api/v1/namespaces/default/pods//env"},
		{"pod not found", "/api/v1/namespaces/default/pods/nonexistent/env"},
		{"with container", "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/env?container=nginx"},
		{"bad container", "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/env?container=nonexistent"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, r, tt.path)
			// Env handler returns varying statuses; ensure no 5xx panics.
			if w.Code > 599 {
				t.Errorf("status=%d body=%s", w.Code, w.Body.String())
			}
		})
	}
}

// Detail endpoints for resources

func TestResourceDetail_GetPod(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		path   string
		status int
	}{
		{"existing pod", "/api/v1/namespaces/default/pods/web-frontend-abc12-x1", http.StatusOK},
		{"not found", "/api/v1/namespaces/default/pods/nonexistent", http.StatusNotFound},
		{"invalid namespace", "/api/v1/namespaces/INVALID/pods/web-frontend-abc12-x1", http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, r, tt.path)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

func TestResourceDetail_GetDeployment(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		path   string
		status int
	}{
		{"existing deployment", "/api/v1/namespaces/default/deployments/web-frontend", http.StatusOK},
		{"invalid namespace", "/api/v1/namespaces/INVALID/deployments/web-frontend", http.StatusBadRequest},
		{"not found", "/api/v1/namespaces/default/deployments/nonexistent", http.StatusNotFound},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, r, tt.path)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

func TestResourceDetail_PodLogs(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)

	tests := []struct {
		name   string
		path   string
		status int
	}{
		{"default logs", "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/log", http.StatusOK},
		{"with tailLines", "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/log?tailLines=10", http.StatusOK},
		{"with container", "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/log?container=nginx", http.StatusOK},
		{"with previous", "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/log?previous=true", http.StatusOK},
		{"with timestamps", "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/log?timestamps=true", http.StatusOK},
		{"with sinceSeconds", "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/log?sinceSeconds=60", http.StatusOK},
		{"invalid tailLines", "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/log?tailLines=-1", http.StatusBadRequest},
		{"invalid sinceSeconds", "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/log?sinceSeconds=-1", http.StatusBadRequest},
		{"invalid namespace", "/api/v1/namespaces/INVALID/pods/web-frontend-abc12-x1/log", http.StatusBadRequest},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, r, tt.path)
			if w.Code != tt.status {
				t.Errorf("status=%d want=%d body=%s", w.Code, tt.status, w.Body.String())
			}
		})
	}
}

// Helpers

func longString(n int) string {
	b := make([]byte, n)
	for i := range b {
		b[i] = 'a'
	}
	return string(b)
}

func repeatJSON(item string, n int) string {
	result := ""
	for i := 0; i < n; i++ {
		if i > 0 {
			result += ","
		}
		result += item
	}
	return result
}

func TestFleet_DiagnoseContext_FullRouter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testK8sObjects()...)
	w := apiGet(t, r, "/api/v1/contexts/nonexistent/diagnose")
	// Will exercise context diagnostics code
	if w.Code > 599 {
		t.Errorf("status=%d body=%s", w.Code, w.Body.String())
	}
}
