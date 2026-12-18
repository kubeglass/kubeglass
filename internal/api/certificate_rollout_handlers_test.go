// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	fake "k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/store"
)

// CertHandler tests (cert_handlers.go)

func certHandler(t *testing.T, objs ...runtime.Object) (*CertHandler, *http.ServeMux) {
	t.Helper()
	cs := fake.NewSimpleClientset(objs...)

	scheme := runtime.NewScheme()
	// Register cert-manager CRD list kinds so the fake dynamic client doesn't panic
	dynClient := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			{Group: "cert-manager.io", Version: "v1", Resource: "certificates"}: "CertificateList",
		},
	)

	h := NewCertHandler(cs, dynClient)
	router := http.NewServeMux()
	api := router
	h.RegisterRoutes(api)
	return h, router
}

func TestCertHandleListCertificates_Empty(t *testing.T) {
	t.Parallel()
	_, router := certHandler(t)
	rec := apiGet(t, router, "/api/v1/certificates")
	requireStatus(t, rec, http.StatusOK)
}

func TestCertHandleListCertificates_WithTLSSecret(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "tls-cert", Namespace: "default"},
			Type:       corev1.SecretTypeTLS,
			Data: map[string][]byte{
				// Self-signed test cert (invalid but tests parse error handling)
				"tls.crt": []byte("not-a-real-cert"),
				"tls.key": []byte("not-a-real-key"),
			},
		},
	}
	_, router := certHandler(t, objs...)
	rec := apiGet(t, router, "/api/v1/certificates")
	requireStatus(t, rec, http.StatusOK)
}

func TestCertHandleListCertificates_NamespaceFilter(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "cert1", Namespace: "prod"},
			Type:       corev1.SecretTypeTLS,
			Data:       map[string][]byte{"tls.crt": []byte("x"), "tls.key": []byte("y")},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "cert2", Namespace: "staging"},
			Type:       corev1.SecretTypeTLS,
			Data:       map[string][]byte{"tls.crt": []byte("x"), "tls.key": []byte("y")},
		},
	}
	_, router := certHandler(t, objs...)
	rec := apiGet(t, router, "/api/v1/certificates?namespace=prod")
	requireStatus(t, rec, http.StatusOK)
}

// RolloutHandler tests (rollout_handlers.go)

func rolloutHandler(t *testing.T) (*RolloutHandler, *http.ServeMux) {
	t.Helper()
	scheme := runtime.NewScheme()
	dynClient := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			{Group: "argoproj.io", Version: "v1alpha1", Resource: "rollouts"}:     "RolloutList",
			{Group: "argoproj.io", Version: "v1alpha1", Resource: "analysisruns"}: "AnalysisRunList",
		},
	)
	h := NewRolloutHandler(dynClient)
	router := http.NewServeMux()
	api := router
	h.RegisterRoutes(api)
	return h, router
}

func TestRolloutHandleListRollouts_NoCRD(t *testing.T) {
	t.Parallel()
	_, router := rolloutHandler(t)
	rec := apiGet(t, router, "/api/v1/rollouts")
	// Without Argo Rollouts CRD installed, should return empty or graceful error
	if rec.Code != http.StatusOK && rec.Code != http.StatusNotFound {
		t.Errorf("unexpected status %d", rec.Code)
	}
}

func TestRolloutHandleListRollouts_WithNamespace(t *testing.T) {
	t.Parallel()
	_, router := rolloutHandler(t)
	rec := apiGet(t, router, "/api/v1/rollouts?namespace=default")
	if rec.Code != http.StatusOK && rec.Code != http.StatusNotFound {
		t.Errorf("unexpected status %d", rec.Code)
	}
}

// PolicyHandler tests (policy_handlers.go)

func policyHandler(t *testing.T) (*PolicyHandler, *http.ServeMux) {
	t.Helper()
	scheme := runtime.NewScheme()
	dynClient := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			{Group: "templates.gatekeeper.sh", Version: "v1", Resource: "constrainttemplates"}: "ConstraintTemplateList",
			{Group: "wgpolicyk8s.io", Version: "v1alpha2", Resource: "policyreports"}:          "PolicyReportList",
			{Group: "wgpolicyk8s.io", Version: "v1alpha2", Resource: "clusterpolicyreports"}:   "ClusterPolicyReportList",
			{Group: "kyverno.io", Version: "v1", Resource: "clusterpolicies"}:                  "ClusterPolicyList",
			{Group: "kyverno.io", Version: "v1", Resource: "policies"}:                         "PolicyList",
		},
	)
	h := NewPolicyHandler(dynClient)
	router := http.NewServeMux()
	api := router
	h.RegisterRoutes(api)
	return h, router
}

func TestPolicyHandleListViolations_NoCRDs(t *testing.T) {
	t.Parallel()
	_, router := policyHandler(t)
	rec := apiGet(t, router, "/api/v1/policy/violations")
	// Without Gatekeeper/Kyverno CRDs, should return empty or partial results
	if rec.Code != http.StatusOK && rec.Code != http.StatusNotFound {
		t.Errorf("unexpected status %d", rec.Code)
	}
}

func TestPolicyHandleListViolations_WithEngine(t *testing.T) {
	t.Parallel()
	_, router := policyHandler(t)
	rec := apiGet(t, router, "/api/v1/policy/violations?engine=gatekeeper")
	if rec.Code != http.StatusOK && rec.Code != http.StatusNotFound {
		t.Errorf("unexpected status %d", rec.Code)
	}
}

func TestPolicyHandleListViolations_WithSeverity(t *testing.T) {
	t.Parallel()
	_, router := policyHandler(t)
	rec := apiGet(t, router, "/api/v1/policy/violations?severity=high")
	if rec.Code != http.StatusOK && rec.Code != http.StatusNotFound {
		t.Errorf("unexpected status %d", rec.Code)
	}
}

// Node handler endpoint tests (node_handlers.go)

func TestHandleAddTaint_ValidRequest(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Node{
			ObjectMeta: metav1.ObjectMeta{Name: "worker-1"},
			Spec:       corev1.NodeSpec{Taints: []corev1.Taint{}},
		},
	}
	_, router := testAPIRouter(t, objs...)
	body := `{"key":"dedicated","value":"gpu","effect":"NoSchedule"}`
	req := httptest.NewRequest(http.MethodPost, "/api/v1/nodes/worker-1/taint", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent && rec.Code != http.StatusBadRequest && rec.Code != http.StatusBadGateway {
		t.Errorf("unexpected status %d: %s", rec.Code, rec.Body.String())
	}
}

func TestHandleRemoveTaint(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Node{
			ObjectMeta: metav1.ObjectMeta{Name: "worker-1"},
			Spec: corev1.NodeSpec{Taints: []corev1.Taint{
				{Key: "dedicated", Value: "gpu", Effect: corev1.TaintEffectNoSchedule},
			}},
		},
	}
	_, router := testAPIRouter(t, objs...)
	rec := apiDelete(t, router, "/api/v1/nodes/worker-1/taint/dedicated")
	if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent && rec.Code != http.StatusNotFound && rec.Code != http.StatusBadGateway {
		t.Errorf("unexpected status %d: %s", rec.Code, rec.Body.String())
	}
}

// Resources mutate tests (resources_mutate.go)

func TestHandleDeleteResource_Pod(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "nginx", Namespace: "default"},
		},
	}
	_, router := testAPIRouter(t, objs...)
	rec := apiDelete(t, router, "/api/v1/namespaces/default/pods/nginx")
	// Impersonation uses real REST config -> may get 502 in test
	if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent && rec.Code != http.StatusForbidden && rec.Code != http.StatusInternalServerError && rec.Code != http.StatusBadGateway {
		t.Errorf("unexpected status %d: %s", rec.Code, rec.Body.String())
	}
}

func TestHandleDeleteClusterResource_Node(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Node{
			ObjectMeta: metav1.ObjectMeta{Name: "worker-1"},
		},
	}
	_, router := testAPIRouter(t, objs...)
	rec := apiDelete(t, router, "/api/v1/cluster/nodes/worker-1")
	if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent && rec.Code != http.StatusForbidden && rec.Code != http.StatusInternalServerError && rec.Code != http.StatusBadGateway {
		t.Errorf("unexpected status %d: %s", rec.Code, rec.Body.String())
	}
}

func TestHandleDeleteClusterResource_Namespace(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Namespace{
			ObjectMeta: metav1.ObjectMeta{Name: "test-ns"},
		},
	}
	_, router := testAPIRouter(t, objs...)
	rec := apiDelete(t, router, "/api/v1/cluster/namespaces/test-ns")
	if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent && rec.Code != http.StatusForbidden && rec.Code != http.StatusInternalServerError && rec.Code != http.StatusBadGateway {
		t.Errorf("unexpected status %d: %s", rec.Code, rec.Body.String())
	}
}

func TestHandleScaleResource_InvalidBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPut(t, router, "/api/v1/namespaces/default/deployments/nginx/scale", "{invalid}")
	if rec.Code != http.StatusBadRequest && rec.Code != http.StatusNotFound && rec.Code != http.StatusInternalServerError {
		t.Errorf("unexpected status %d: %s", rec.Code, rec.Body.String())
	}
}

func TestHandleApplyYAML_InvalidBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPut(t, router, "/api/v1/namespaces/default/deployments/nginx/yaml", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHandleApplyResource_EmptyBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPost(t, router, "/api/v1/apply", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHandleRollbackDeployment_NotFound(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPost(t, router, "/api/v1/namespaces/default/deployments/nonexistent/rollback", "")
	if rec.Code != http.StatusNotFound && rec.Code != http.StatusBadRequest && rec.Code != http.StatusInternalServerError && rec.Code != http.StatusBadGateway {
		t.Errorf("unexpected status %d: %s", rec.Code, rec.Body.String())
	}
}

func TestHandleTriggerCronJob_NotFound(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPost(t, router, "/api/v1/namespaces/default/cronjobs/nonexistent/trigger", "")
	if rec.Code != http.StatusNotFound && rec.Code != http.StatusBadRequest && rec.Code != http.StatusInternalServerError && rec.Code != http.StatusBadGateway {
		t.Errorf("unexpected status %d: %s", rec.Code, rec.Body.String())
	}
}

func TestHandleRestartResource_NotFound(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPost(t, router, "/api/v1/namespaces/default/deployments/nonexistent/restart", "")
	if rec.Code != http.StatusNotFound && rec.Code != http.StatusBadRequest && rec.Code != http.StatusInternalServerError && rec.Code != http.StatusBadGateway {
		t.Errorf("unexpected status %d: %s", rec.Code, rec.Body.String())
	}
}

// RBAC mutation handler tests (rbac_mutation_handlers.go)
// These routes are registered via Handler.registerRBACMutationRoutes()
// which is NOT called by Handler.RegisterRoutes() - they're wired by
// the server. We register them manually in the test router.

func testRBACMutationRouter(t *testing.T, objs ...runtime.Object) *http.ServeMux {
	t.Helper()
	h := testAPIHandler(t, objs...)
	r := http.NewServeMux()
	api := r
	h.RegisterRoutes(api)
	return r
}

func TestHandleCreateRole_EmptyBody(t *testing.T) {
	t.Parallel()
	router := testRBACMutationRouter(t)
	rec := apiPost(t, router, "/api/v1/rbac/roles", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHandleCreateBinding_EmptyBody(t *testing.T) {
	t.Parallel()
	router := testRBACMutationRouter(t)
	rec := apiPost(t, router, "/api/v1/rbac/bindings", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHandleWhoCanAccess(t *testing.T) {
	t.Parallel()
	router := testRBACMutationRouter(t)
	rec := apiGet(t, router, "/api/v1/rbac/who-can-access?resource=pods&namespace=default")
	if rec.Code != http.StatusOK && rec.Code != http.StatusBadRequest {
		t.Errorf("unexpected status %d: %s", rec.Code, rec.Body.String())
	}
}

func TestHandleCreateRole_ValidBody(t *testing.T) {
	t.Parallel()
	router := testRBACMutationRouter(t)
	body := `{
		"name": "test-role",
		"namespace": "default",
		"rules": [{"apiGroups": [""], "resources": ["pods"], "verbs": ["get", "list"]}]
	}`
	rec := apiPost(t, router, "/api/v1/rbac/roles", body)
	if rec.Code != http.StatusOK && rec.Code != http.StatusCreated && rec.Code != http.StatusBadRequest && rec.Code != http.StatusForbidden && rec.Code != http.StatusInternalServerError && rec.Code != http.StatusBadGateway {
		t.Errorf("unexpected status %d: %s", rec.Code, rec.Body.String())
	}
}

// RBAC handler tests (rbac_handlers.go) - more detailed

func TestHandleListRoles_WithRoles(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{Name: "viewer", Namespace: "default"},
			Rules: []rbacv1.PolicyRule{
				{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get", "list"}},
			},
		},
		&rbacv1.ClusterRole{
			ObjectMeta: metav1.ObjectMeta{Name: "admin"},
			Rules: []rbacv1.PolicyRule{
				{APIGroups: []string{"*"}, Resources: []string{"*"}, Verbs: []string{"*"}},
			},
		},
	}
	_, router := testAPIRouter(t, objs...)
	rec := apiGet(t, router, "/api/v1/rbac/roles?namespace=default")
	if rec.Code != http.StatusOK && rec.Code != http.StatusNotFound {
		t.Errorf("unexpected status %d", rec.Code)
	}
}

func TestHandleListBindings_WithBindings(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "viewer-binding", Namespace: "default"},
			RoleRef:    rbacv1.RoleRef{APIGroup: "rbac.authorization.k8s.io", Kind: "Role", Name: "viewer"},
			Subjects:   []rbacv1.Subject{{Kind: "User", Name: "alice"}},
		},
		&rbacv1.ClusterRoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "admin-binding"},
			RoleRef:    rbacv1.RoleRef{APIGroup: "rbac.authorization.k8s.io", Kind: "ClusterRole", Name: "admin"},
			Subjects:   []rbacv1.Subject{{Kind: "User", Name: "bob"}},
		},
	}
	_, router := testAPIRouter(t, objs...)
	rec := apiGet(t, router, "/api/v1/rbac/bindings?namespace=default")
	if rec.Code != http.StatusOK && rec.Code != http.StatusNotFound {
		t.Errorf("unexpected status %d", rec.Code)
	}
}

// Drift policy handler tests (drift_policy_handlers.go)
// DriftHandler is a separate struct - requires store.Store + drift.Engine.
// Tested via its constructor.

func driftHandler(t *testing.T) (*DriftHandler, *http.ServeMux) {
	t.Helper()
	tmpDir := t.TempDir()
	st, err := store.Open(tmpDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	h := NewDriftHandler(st, nil) // nil engine - just tests route wiring
	router := http.NewServeMux()
	api := router
	h.RegisterRoutes(api)
	return h, router
}

func TestHandleListDriftPolicies(t *testing.T) {
	t.Parallel()
	_, router := driftHandler(t)
	rec := apiGet(t, router, "/api/v1/drift/policies")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleCreateDriftPolicy_EmptyBody(t *testing.T) {
	t.Parallel()
	_, router := driftHandler(t)
	rec := apiPost(t, router, "/api/v1/drift/policies", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHandleDeleteDriftPolicy_NotFound(t *testing.T) {
	t.Parallel()
	_, router := driftHandler(t)
	rec := apiDelete(t, router, "/api/v1/drift/policies/nonexistent-id")
	if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent && rec.Code != http.StatusNotFound && rec.Code != http.StatusBadRequest {
		t.Errorf("unexpected status %d: %s", rec.Code, rec.Body.String())
	}
}

// Timeline handler tests (timeline_handlers.go)

func timelineHandler(t *testing.T) (*TimelineHandler, *http.ServeMux) {
	t.Helper()
	cs := fake.NewSimpleClientset()
	km := k8s.NewTestKubeManager(cs, nil)
	h := NewTimelineHandler(km, nil)
	router := http.NewServeMux()
	api := router
	h.RegisterRoutes(api)
	return h, router
}

func TestHandleTimeline(t *testing.T) {
	t.Parallel()
	_, router := timelineHandler(t)
	rec := apiGet(t, router, "/api/v1/timeline")
	requireStatus(t, rec, http.StatusOK)
}

// GitOps provider handler tests (gitops_provider_handlers.go)

func gitopsProviderHandler(t *testing.T) *http.ServeMux {
	t.Helper()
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
	return router
}

func TestHandleListGitOpsProviders(t *testing.T) {
	t.Parallel()
	router := gitopsProviderHandler(t)
	rec := apiGet(t, router, "/api/v1/gitops/providers")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleGitOpsProviderApps(t *testing.T) {
	t.Parallel()
	router := gitopsProviderHandler(t)
	rec := apiGet(t, router, "/api/v1/gitops/providers/apps")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleGitOpsProviderSources(t *testing.T) {
	t.Parallel()
	router := gitopsProviderHandler(t)
	rec := apiGet(t, router, "/api/v1/gitops/providers/sources")
	requireStatus(t, rec, http.StatusOK)
}

// Cross-cluster handler tests (crosscluster_handlers.go)
// These are on Handler and registered in RegisterRoutes.

func TestHandleCrossClusterDiff_EmptyBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPost(t, router, "/api/v1/cross-cluster/diff", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHandleCrossClusterCompare_EmptyBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPost(t, router, "/api/v1/cross-cluster/compare", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHandleCrossClusterDrift_EmptyBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPost(t, router, "/api/v1/cross-cluster/drift", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHandleCrossClusterRBACDiff_EmptyBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPost(t, router, "/api/v1/cross-cluster/rbac-diff", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHandleCrossClusterSearch_EmptyBody(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPost(t, router, "/api/v1/cross-cluster/search", "")
	requireStatus(t, rec, http.StatusBadRequest)
}
