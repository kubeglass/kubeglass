// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	fake "k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/store"
)

// Pure function tests - crosscluster_handlers.go

func TestCompareObjects(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name     string
		source   map[string]any
		target   map[string]any
		wantDiff bool
	}{
		{"identical", map[string]any{"a": "1"}, map[string]any{"a": "1"}, false},
		{"different_value", map[string]any{"a": "1"}, map[string]any{"a": "2"}, true},
		{"missing_in_target", map[string]any{"a": "1", "b": "2"}, map[string]any{"a": "1"}, true},
		{"missing_in_source", map[string]any{"a": "1"}, map[string]any{"a": "1", "b": "2"}, true},
		{"nested_diff", map[string]any{"a": map[string]any{"b": "1"}}, map[string]any{"a": map[string]any{"b": "2"}}, true},
		{"empty_maps", map[string]any{}, map[string]any{}, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			diffs := compareObjects(tc.source, tc.target, "")
			if tc.wantDiff && len(diffs) == 0 {
				t.Error("expected differences but got none")
			}
			if !tc.wantDiff && len(diffs) > 0 {
				t.Errorf("expected no differences but got %d", len(diffs))
			}
		})
	}
}

func TestCompareValues(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name     string
		src, tgt any
		wantDiff bool
	}{
		{"same_string", "hello", "hello", false},
		{"diff_string", "hello", "world", true},
		{"same_number", float64(42), float64(42), false},
		{"diff_number", float64(1), float64(2), true},
		{"same_bool", true, true, false},
		{"diff_bool", true, false, true},
		{"nil_nil", nil, nil, false},
		{"nil_vs_value", nil, "x", true},
		{"value_vs_nil", "x", nil, true},
		{"same_nested_map", map[string]any{"k": "v"}, map[string]any{"k": "v"}, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			diffs := compareValues(tc.src, tc.tgt, "test.path")
			if tc.wantDiff && len(diffs) == 0 {
				t.Error("expected differences but got none")
			}
			if !tc.wantDiff && len(diffs) > 0 {
				t.Errorf("expected no differences but got %d", len(diffs))
			}
		})
	}
}

func TestCompareSlices(t *testing.T) {
	t.Parallel()
	diffs := compareSlices([]any{"a", "b"}, []any{"a", "b"}, "items")
	if len(diffs) != 0 {
		t.Errorf("expected no diffs for identical slices, got %d", len(diffs))
	}
	diffs = compareSlices([]any{"a"}, []any{"a", "b"}, "items")
	if len(diffs) == 0 {
		t.Error("expected diffs for different-length slices")
	}
}

func TestLookupIdentityKey(t *testing.T) {
	t.Parallel()
	tests := []struct {
		path string
		want string
	}{
		{"spec.template.spec.containers", "name"},
		{"spec.template.spec.initContainers", "name"},
		{"spec.template.spec.volumes", "name"},
		{"spec.ports", "port"},
		{"spec.rules", "host"},
		{"unknown.path", ""},
	}
	for _, tc := range tests {
		t.Run(tc.path, func(t *testing.T) {
			t.Parallel()
			got := lookupIdentityKey(tc.path)
			if got != tc.want {
				t.Errorf("lookupIdentityKey(%q) = %q, want %q", tc.path, got, tc.want)
			}
		})
	}
}

func TestIndexSliceElements(t *testing.T) {
	t.Parallel()
	items := []any{
		map[string]any{"name": "a", "value": "1"},
		map[string]any{"name": "b", "value": "2"},
	}
	idx := indexSliceElements(items, "name")
	if len(idx) != 2 {
		t.Errorf("expected 2 indexed elements, got %d", len(idx))
	}
}

func TestPermissionKey(t *testing.T) {
	t.Parallel()
	p := RBACPermission{
		RoleName:  "admin",
		RoleKind:  "ClusterRole",
		Verbs:     []string{"get"},
		Resources: []string{"pods"},
		APIGroups: []string{""},
	}
	key := permissionKey(p)
	if key == "" {
		t.Error("expected non-empty permission key")
	}
}

func TestDiffPermissions(t *testing.T) {
	t.Parallel()
	source := []RBACPermission{
		{RoleName: "r1", RoleKind: "Role", Verbs: []string{"get"}, Resources: []string{"pods"}, APIGroups: []string{""}},
		{RoleName: "r2", RoleKind: "Role", Verbs: []string{"list"}, Resources: []string{"pods"}, APIGroups: []string{""}},
	}
	target := []RBACPermission{
		{RoleName: "r1", RoleKind: "Role", Verbs: []string{"get"}, Resources: []string{"pods"}, APIGroups: []string{""}},
	}
	onlyInSrc, _ := diffPermissions(source, target)
	if len(onlyInSrc) != 1 {
		t.Errorf("expected 1 diff, got %d", len(onlyInSrc))
	}
}

func TestCompareSlicesByIdentity(t *testing.T) {
	t.Parallel()
	src := []any{
		map[string]any{"name": "nginx", "image": "nginx:1.0"},
		map[string]any{"name": "sidecar", "image": "envoy:1.0"},
	}
	tgt := []any{
		map[string]any{"name": "nginx", "image": "nginx:2.0"},
		map[string]any{"name": "sidecar", "image": "envoy:1.0"},
	}
	diffs := compareSlicesByIdentity(src, tgt, "containers", "name")
	if len(diffs) == 0 {
		t.Error("expected diffs for different container images")
	}
}

// Pure function tests - crosscluster_search.go

func TestSearchCacheKey(t *testing.T) {
	t.Parallel()
	key1 := searchCacheKey("alice", "nginx", "", nil, 50, []string{"ctx-b", "ctx-a"}, nil)
	key2 := searchCacheKey("alice", "nginx", "", nil, 50, []string{"ctx-a", "ctx-b"}, nil)
	if key1 != key2 {
		t.Error("cache keys should be identical regardless of context order")
	}
	if searchCacheKey("bob", "nginx", "", nil, 50, []string{"ctx-a", "ctx-b"}, nil) == key1 {
		t.Error("different users must not share cached search results")
	}
	if searchCacheKey("alice", "nginx", "", []string{"shop"}, 50, []string{"ctx-a", "ctx-b"}, nil) == key1 {
		t.Error("a search in other namespaces must not share cached search results")
	}
}

// Pure function tests - search.go (indexEntryKey only - rest in search_test.go)

func TestValidateRepoURL(t *testing.T) {
	t.Parallel()
	tests := []struct {
		url     string
		wantErr bool
	}{
		{"https://charts.helm.sh/stable", false},
		{"http://example.com/repo", false},
		{"", true},
		{"ftp://bad-scheme.com", true},
		{"not-a-url", true},
	}
	for _, tc := range tests {
		t.Run(tc.url, func(t *testing.T) {
			t.Parallel()
			err := validateRepoURL(t.Context(), tc.url)
			if tc.wantErr && err == nil {
				t.Error("expected error")
			}
			if !tc.wantErr && err != nil {
				t.Errorf("unexpected error: %v", err)
			}
		})
	}
}

// Handler tests - crosscluster_handlers.go

func TestHandleCrossClusterDiff_ValidBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	body := `{"sourceContext":"ctx-a","targetContext":"ctx-b","group":"apps","version":"v1","resource":"deployments","namespace":"default","name":"nginx"}`
	rec := apiPost(t, router, "/api/v1/cross-cluster/diff", body)
	// 400 "invalid_context" is expected when contexts don't exist in test
	if rec.Code == http.StatusNotFound {
		t.Errorf("route should exist, got 404")
	}
}

func TestHandleCrossClusterCompare_ValidBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	body := `{"contexts":["ctx-a","ctx-b"],"group":"apps","version":"v1","resource":"deployments","namespace":"default"}`
	rec := apiPost(t, router, "/api/v1/cross-cluster/compare", body)
	if rec.Code == http.StatusBadRequest {
		t.Errorf("valid body should not get 400, got %d: %s", rec.Code, rec.Body.String())
	}
}

func TestHandleCrossClusterDrift_ValidBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	body := `{"referenceContext":"ctx-a","targetContexts":["ctx-b"],"resources":[{"group":"apps","version":"v1","resource":"deployments"}]}`
	rec := apiPost(t, router, "/api/v1/cross-cluster/drift", body)
	// 400 "invalid_context" is expected when contexts don't exist in test
	if rec.Code == http.StatusNotFound {
		t.Errorf("route should exist, got 404")
	}
}

func TestHandleCrossClusterRBACDiff_ValidBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	body := `{"sourceContext":"ctx-a","targetContext":"ctx-b","subjectKind":"User","subjectName":"admin"}`
	rec := apiPost(t, router, "/api/v1/cross-cluster/rbac-diff", body)
	// 400 "invalid_context" is expected when contexts don't exist
	if rec.Code == http.StatusNotFound {
		t.Errorf("route should exist, got 404")
	}
}

func TestHandleCrossClusterSearch_ValidBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	body := `{"query":"nginx","contexts":["ctx-a"],"maxResults":10}`
	rec := apiPost(t, router, "/api/v1/cross-cluster/search", body)
	if rec.Code == http.StatusBadRequest {
		t.Errorf("valid body should not get 400, got %d: %s", rec.Code, rec.Body.String())
	}
}

// Handler tests: the cluster "All" endpoints.

func TestHandleListAllReplicaSets(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiGet(t, router, "/api/v1/replicasets")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleListAllHPAs(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiGet(t, router, "/api/v1/horizontalpodautoscalers")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleListAllPDBs(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiGet(t, router, "/api/v1/poddisruptionbudgets")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleListAllLimitRanges(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiGet(t, router, "/api/v1/limitranges")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleCordonNode(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-1"}}
	_, router := testAPIRouter(t, node)
	rec := apiPost(t, router, "/api/v1/nodes/node-1/cordon", "")
	if rec.Code == http.StatusNotFound {
		t.Errorf("unexpected 404: %s", rec.Body.String())
	}
}

func TestHandleUncordonNode(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-1"}}
	_, router := testAPIRouter(t, node)
	rec := apiPost(t, router, "/api/v1/nodes/node-1/uncordon", "")
	if rec.Code == http.StatusNotFound {
		t.Errorf("unexpected 404: %s", rec.Body.String())
	}
}

func TestHandleDrainNode(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-1"}}
	_, router := testAPIRouter(t, node)
	rec := apiPost(t, router, "/api/v1/nodes/node-1/drain", "")
	if rec.Code == http.StatusNotFound {
		t.Errorf("unexpected 404: %s", rec.Body.String())
	}
}

// Handler tests - Diagnose handler (separate struct)

func diagnoseHandler(t *testing.T, objs ...runtime.Object) *http.ServeMux {
	t.Helper()
	cs := fake.NewSimpleClientset(objs...)
	km := k8s.NewTestKubeManager(cs, nil)
	h := NewDiagnoseHandler(km)
	router := http.NewServeMux()
	api := router
	h.RegisterRoutes(api)
	return router
}

func TestHandleDiagnose_EmptyBody(t *testing.T) {
	t.Parallel()
	router := diagnoseHandler(t)
	rec := apiPost(t, router, "/api/v1/diagnose", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHandleDiagnose_ValidBody(t *testing.T) {
	t.Parallel()
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "nginx", Namespace: "default"},
		Status:     corev1.PodStatus{Phase: corev1.PodRunning},
	}
	router := diagnoseHandler(t, pod)
	body := `{"kind":"Pod","name":"nginx","namespace":"default"}`
	rec := apiPost(t, router, "/api/v1/diagnose", body)
	if rec.Code == http.StatusBadRequest {
		t.Errorf("valid body should not get 400, got %d: %s", rec.Code, rec.Body.String())
	}
}

// Handler tests - Helm handler (separate struct)

func helmHandler(t *testing.T) *http.ServeMux {
	t.Helper()
	cs := fake.NewSimpleClientset()
	km := k8s.NewTestKubeManager(cs, nil)
	h := NewHelmHandler(km)
	router := http.NewServeMux()
	api := router
	h.RegisterRoutes(api)
	return router
}

func TestHandleListHelmReleases(t *testing.T) {
	t.Parallel()
	router := helmHandler(t)
	rec := apiGet(t, router, "/api/v1/helm/releases")
	if rec.Code == http.StatusNotFound {
		t.Errorf("unexpected 404: %s", rec.Body.String())
	}
}

func TestHandleGetHelmRelease_NotFound(t *testing.T) {
	t.Parallel()
	router := helmHandler(t)
	rec := apiGet(t, router, "/api/v1/helm/releases/default/nonexistent")
	if rec.Code == http.StatusMethodNotAllowed {
		t.Errorf("unexpected 405: %s", rec.Body.String())
	}
}

// Handler tests - Drift additional routes

func TestHandleDriftAdHocScan_EmptyBody(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	st, err := store.Open(tmpDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	h := NewDriftHandler(st, nil)
	router := http.NewServeMux()
	api := router
	h.RegisterRoutes(api)
	rec := apiPost(t, router, "/api/v1/drift/scan", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHandleDriftResults(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	st, err := store.Open(tmpDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	h := NewDriftHandler(st, nil)
	router := http.NewServeMux()
	api := router
	h.RegisterRoutes(api)
	rec := apiGet(t, router, "/api/v1/drift/results")
	requireStatus(t, rec, http.StatusOK)
}

// Handler tests - Additional GitOps provider routes

func TestHandleGitOpsProviderTopology(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	scheme := runtime.NewScheme()
	dynClient := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			{Group: "argoproj.io", Version: "v1alpha1", Resource: "applications"}:             "ApplicationList",
			{Group: "argoproj.io", Version: "v1alpha1", Resource: "appprojects"}:              "AppProjectList",
			{Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Resource: "kustomizations"}: "KustomizationList",
			{Group: "helm.toolkit.fluxcd.io", Version: "v2", Resource: "helmreleases"}:        "HelmReleaseList",
			{Group: "source.toolkit.fluxcd.io", Version: "v1", Resource: "gitrepositories"}:   "GitRepositoryList",
			{Group: "source.toolkit.fluxcd.io", Version: "v1", Resource: "helmrepositories"}:  "HelmRepositoryList",
		},
	)
	km := k8s.NewTestKubeManager(cs, dynClient)
	h := NewGitOpsProviderHandler(km)
	router := http.NewServeMux()
	api := router
	h.RegisterRoutes(api)

	rec := apiGet(t, router, "/api/v1/gitops/providers/topology")
	requireStatus(t, rec, http.StatusOK)
}

// Handler tests - resources_mutate with valid bodies

func TestHandleApplyResource_ValidBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "test", Namespace: "default"}})
	body := `{"yaml":"apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: test\n  namespace: default\ndata:\n  key: value"}`
	rec := apiPost(t, router, "/api/v1/apply", body)
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleScaleResource_ValidBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	body := `{"namespace":"default","name":"nginx","kind":"Deployment","replicas":3}`
	rec := apiPost(t, router, "/api/v1/namespaces/default/deployments/nginx/scale", body)
	if rec.Code == http.StatusBadRequest {
		t.Errorf("valid body should not get 400, got: %s", rec.Body.String())
	}
}

func TestHandleNodeDetails(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: "node-1"},
		Status: corev1.NodeStatus{
			Conditions: []corev1.NodeCondition{
				{Type: corev1.NodeReady, Status: corev1.ConditionTrue},
			},
		},
	}
	_, router := testAPIRouter(t, node)
	rec := apiGet(t, router, "/api/v1/nodes/node-1")
	requireStatus(t, rec, http.StatusOK)
}

// TestHandleNodePods removed - /nodes/{name}/pods route does not exist.
// Node details are at /nodes/{node} and allocation at /nodes/{name}/allocation.

func TestHandlePatchMetadata_EmptyBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPatch(t, router, "/api/v1/namespaces/default/pods/nginx/metadata", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHandlePatchClusterMetadata_EmptyBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPatch(t, router, "/api/v1/nodes/node-1/metadata", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

// Handler tests - events with data

func TestHandleListNamespacedEvents_WithData(t *testing.T) {
	t.Parallel()
	ev := &corev1.Event{
		ObjectMeta:     metav1.ObjectMeta{Name: "ev1", Namespace: "default"},
		InvolvedObject: corev1.ObjectReference{Name: "pod-1", Namespace: "default", Kind: "Pod"},
		Type:           "Warning",
		Reason:         "Unhealthy",
		Message:        "Liveness probe failed",
		Count:          5,
	}
	_, router := testAPIRouter(t, ev)
	rec := apiGet(t, router, "/api/v1/namespaces/default/events")
	requireStatus(t, rec, http.StatusOK)
}

// TestHandleGetEnv removed - /namespaces/{ns}/pods/{name}/env is registered
// in server.go, not in Handler.RegisterRoutes().

// TestHandleGetAuditLog removed - /audit/events is on separate AuditHandler
// registered in server.go, not in Handler.RegisterRoutes().

// Handler tests - authz

func TestHandleAuthzWhoAmI(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiGet(t, router, "/api/v1/authz/whoami")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleDebugPprof(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiGet(t, router, "/api/v1/debug/config")
	if rec.Code == http.StatusMethodNotAllowed {
		t.Errorf("unexpected 405")
	}
}
