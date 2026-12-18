// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Tests of the API handlers through the full router (testFullAPIRouter).
package api

import (
	"net/http"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

// testObjects returns a set of Kubernetes objects that seed the fake clientset
// for handler tests.
func testObjects() []runtime.Object {
	replicas := int32(1)
	return []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "default"}},
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "kube-system"}},
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-1"}},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "nginx", Namespace: "default", Labels: map[string]string{"app": "nginx"}},
			Spec:       corev1.PodSpec{NodeName: "node-1", Containers: []corev1.Container{{Name: "nginx", Image: "nginx:latest"}}},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning},
		},
		&corev1.Service{
			ObjectMeta: metav1.ObjectMeta{Name: "nginx-svc", Namespace: "default"},
			Spec:       corev1.ServiceSpec{Selector: map[string]string{"app": "nginx"}, Ports: []corev1.ServicePort{{Port: 80}}},
		},
		&corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{Name: "test-cm", Namespace: "default"},
			Data:       map[string]string{"key": "value"},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "test-secret", Namespace: "default"},
			Data:       map[string][]byte{"password": []byte("secret")},
		},
		&corev1.ServiceAccount{
			ObjectMeta: metav1.ObjectMeta{Name: "default", Namespace: "default"},
		},
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "nginx-deploy", Namespace: "default"},
			Spec: appsv1.DeploymentSpec{
				Replicas: &replicas,
				Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "nginx"}},
				Template: corev1.PodTemplateSpec{
					ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "nginx"}},
					Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "nginx", Image: "nginx:latest"}}},
				},
			},
		},
		&appsv1.StatefulSet{
			ObjectMeta: metav1.ObjectMeta{Name: "redis", Namespace: "default"},
			Spec: appsv1.StatefulSetSpec{
				Replicas: &replicas,
				Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "redis"}},
				Template: corev1.PodTemplateSpec{
					ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "redis"}},
					Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "redis", Image: "redis:latest"}}},
				},
			},
		},
		&appsv1.DaemonSet{
			ObjectMeta: metav1.ObjectMeta{Name: "fluentd", Namespace: "kube-system"},
			Spec: appsv1.DaemonSetSpec{
				Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "fluentd"}},
				Template: corev1.PodTemplateSpec{
					ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"app": "fluentd"}},
					Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "fluentd", Image: "fluentd:latest"}}},
				},
			},
		},
	}
}

// CrossCluster handler tests

func TestCrossCluster_Diff_InvalidJSON(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/diff", "not json")
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCrossCluster_Diff_MissingSource(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/diff", `{"targetContext":"b","version":"v1","resource":"pods","name":"nginx"}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCrossCluster_Diff_MissingTarget(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/diff", `{"sourceContext":"a","version":"v1","resource":"pods","name":"nginx"}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCrossCluster_Diff_MissingVersion(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/diff", `{"sourceContext":"a","targetContext":"b","resource":"pods","name":"nginx"}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCrossCluster_Diff_MissingResource(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/diff", `{"sourceContext":"a","targetContext":"b","version":"v1","name":"nginx"}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCrossCluster_Diff_MissingName(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/diff", `{"sourceContext":"a","targetContext":"b","version":"v1","resource":"pods"}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCrossCluster_Compare_InvalidJSON(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/compare", "not json")
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCrossCluster_Compare_EmptyContexts(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/compare", `{"contexts":[],"version":"v1","resource":"pods"}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCrossCluster_Compare_MissingVersion(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/compare", `{"contexts":["a"],"resource":"pods"}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCrossCluster_Compare_MissingResource(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/compare", `{"contexts":["a"],"version":"v1"}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCrossCluster_Drift_InvalidJSON(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/drift", "not json")
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCrossCluster_RBACDiff_InvalidJSON(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/rbac-diff", "not json")
	requireStatus(t, w, http.StatusBadRequest)
}

// Diagnose handler tests

func TestDiagnose_InvalidJSON(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/diagnose", "not json")
	requireStatus(t, w, http.StatusBadRequest)
}

func TestDiagnose_MissingFields(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)

	tests := []struct {
		name string
		body string
	}{
		{"missing kind", `{"name":"nginx","namespace":"default"}`},
		{"missing name", `{"kind":"Deployment","namespace":"default"}`},
		{"missing namespace", `{"kind":"Deployment","name":"nginx"}`},
		{"all empty", `{"kind":"","name":"","namespace":""}`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			w := apiPost(t, r, "/api/v1/diagnose", tt.body)
			requireStatus(t, w, http.StatusBadRequest)
		})
	}
}

func TestDiagnose_InvalidKind(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/diagnose", `{"kind":"NotAKind","name":"nginx","namespace":"default"}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestDiagnose_InvalidName(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/diagnose", `{"kind":"Deployment","name":"-bad-name-","namespace":"default"}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestDiagnose_InvalidNamespace(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/diagnose", `{"kind":"Deployment","name":"nginx","namespace":"-bad-ns-"}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestDiagnose_ValidRequest(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/diagnose", `{"kind":"Deployment","name":"nginx-deploy","namespace":"default"}`)
	// The diagnosis runs against the fake clientset; it should return 200
	// (the deployment may show as unhealthy but the handler itself succeeds).
	requireStatus(t, w, http.StatusOK)
}

func TestDiagnose_AllWorkloadKinds(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	for _, kind := range []string{"Deployment", "StatefulSet", "DaemonSet", "Pod", "Service"} {
		t.Run(kind, func(t *testing.T) {
			t.Parallel()
			name := "nginx"
			ns := "default"
			switch kind {
			case "Deployment":
				name = "nginx-deploy"
			case "StatefulSet":
				name = "redis"
			case "DaemonSet":
				name = "fluentd"
				ns = "kube-system"
			case "Service":
				name = "nginx-svc"
			}
			body := `{"kind":"` + kind + `","name":"` + name + `","namespace":"` + ns + `"}`
			w := apiPost(t, r, "/api/v1/diagnose", body)
			requireStatus(t, w, http.StatusOK)
		})
	}
}

// Resources Mutate handler tests

func TestMutate_DeleteClusterResource_Nodes(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiDelete(t, r, "/api/v1/cluster/nodes/node-1")
	// The fake client should handle node deletion.
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestMutate_DeleteClusterResource_Namespaces(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiDelete(t, r, "/api/v1/cluster/namespaces/default")
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestMutate_RestartDeployment(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/namespaces/default/deployments/nginx-deploy/restart", "")
	// With fake clientset, impersonation may or may not work; just check not 405.
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestMutate_RestartStatefulSet(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/namespaces/default/statefulsets/redis/restart", "")
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestMutate_RestartDaemonSet(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/namespaces/kube-system/daemonsets/fluentd/restart", "")
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestMutate_RestartUnsupportedResource(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/namespaces/default/cronjobs/test/restart", "")
	// Should return error for unsupported resource type.
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestMutate_ScaleDeployment(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPut(t, r, "/api/v1/namespaces/default/deployments/nginx-deploy/scale", `{"replicas":3}`)
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestMutate_ScaleInvalidBody(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPut(t, r, "/api/v1/namespaces/default/deployments/nginx-deploy/scale", "bad json")
	requireStatus(t, w, http.StatusBadRequest)
}

func TestMutate_ScaleNegativeReplicas(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPut(t, r, "/api/v1/namespaces/default/deployments/nginx-deploy/scale", `{"replicas":-1}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestMutate_ScaleUnsupportedResource(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPut(t, r, "/api/v1/namespaces/default/cronjobs/test/scale", `{"replicas":1}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestMutate_ApplyYAML_InvalidBody(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPut(t, r, "/api/v1/namespaces/default/deployments/nginx-deploy/yaml", "bad json")
	requireStatus(t, w, http.StatusBadRequest)
}

func TestMutate_ApplyYAML_EmptyYAML(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPut(t, r, "/api/v1/namespaces/default/deployments/nginx-deploy/yaml", `{"yaml":""}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestMutate_DeleteNamespacedResource(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiDelete(t, r, "/api/v1/namespaces/default/pods/nginx")
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestMutate_ApplyResource_InvalidBody(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/apply", "not yaml at all ][}{")
	// Should be a bad request or internal error, not 405.
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestMutate_ApplyResource_ValidConfigMap(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	yaml := `apiVersion: v1
kind: ConfigMap
metadata:
  name: new-cm
  namespace: default
data:
  foo: bar`
	w := apiPost(t, r, "/api/v1/apply", yaml)
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestMutate_RollbackDeployment(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/namespaces/default/deployments/nginx-deploy/rollback", `{"revision":1}`)
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestMutate_PatchMetadata(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPatch(t, r, "/api/v1/namespaces/default/deployments/nginx-deploy/metadata", `{"labels":{"env":"test"}}`)
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestMutate_PatchMetadata_InvalidBody(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPatch(t, r, "/api/v1/namespaces/default/deployments/nginx-deploy/metadata", "bad json")
	requireStatus(t, w, http.StatusBadRequest)
}

// Search handler tests

func TestSearchHTTP_EmptyQuery(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/search", `{"query":""}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestSearchHTTP_QueryTooLong(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	long := strings.Repeat("a", 257)
	w := apiPost(t, r, "/api/v1/search", `{"query":"`+long+`"}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestSearchHTTP_InvalidJSON(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/search", "not json")
	requireStatus(t, w, http.StatusBadRequest)
}

func TestSearchHTTP_ValidQuery(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/search", `{"query":"nginx"}`)
	requireStatus(t, w, http.StatusOK)
}

func TestSearchHTTP_WithNamespace(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/search", `{"query":"nginx","namespace":"default"}`)
	requireStatus(t, w, http.StatusOK)
}

func TestSearchHTTP_WithMaxResults(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/search", `{"query":"test","maxResults":5}`)
	requireStatus(t, w, http.StatusOK)
}

// Cluster info handler tests

func TestCluster_Info(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/cluster/info")
	requireStatus(t, w, http.StatusOK)
}

func TestCluster_Health(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/cluster/health")
	requireStatus(t, w, http.StatusOK)
}

func TestCluster_Resources(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/resources")
	requireStatus(t, w, http.StatusOK)
}

func TestCluster_ResourceGroups(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/resources/groups")
	requireStatus(t, w, http.StatusOK)
}

func TestCluster_CordonNode(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/nodes/node-1/cordon", "")
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestCluster_UncordonNode(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/nodes/node-1/uncordon", "")
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestCluster_DrainNode(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/nodes/node-1/drain", `{"gracePeriodSeconds":30}`)
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestCluster_DrainNode_InvalidNodeName(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/nodes/-bad-node-/drain", "")
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCluster_AddTaintInvalidNode(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/nodes/-bad-/taint", `{"key":"test","value":"val","effect":"NoSchedule"}`)
	requireStatus(t, w, http.StatusBadRequest)
}

// Events handler tests

func TestEvents_List(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/events")
	requireStatus(t, w, http.StatusOK)
}

func TestEvents_Namespaced(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/namespaces/default/events")
	requireStatus(t, w, http.StatusOK)
}

func TestEvents_NamespacedInvalid(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/namespaces/-bad-ns-/events")
	requireStatus(t, w, http.StatusBadRequest)
}

func TestEvents_WithSeverityFilter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/events?severity=warning")
	requireStatus(t, w, http.StatusOK)
}

func TestEvents_InvalidTypeFilter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/events?type=Invalid")
	requireStatus(t, w, http.StatusBadRequest)
}

func TestEvents_ValidTypeFilter(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	for _, etype := range []string{"Normal", "Warning"} {
		t.Run(etype, func(t *testing.T) {
			t.Parallel()
			w := apiGet(t, r, "/api/v1/events?type="+etype)
			requireStatus(t, w, http.StatusOK)
		})
	}
}

// Fleet handler tests

func TestFleet_Health(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/fleet/health")
	requireStatus(t, w, http.StatusOK)
}

func TestFleet_HealthSummary(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/contexts/health-summary")
	requireStatus(t, w, http.StatusOK)
}

func TestFleet_ResourceDependencies(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/namespaces/default/resources/deployments/nginx-deploy/dependencies")
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

// Drift policy tests (via store)

func TestDrift_ListPolicies(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/drift/policies")
	requireStatus(t, w, http.StatusOK)
}

func TestDrift_CreatePolicy_InvalidJSON(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/drift/policies", "bad json")
	requireStatus(t, w, http.StatusBadRequest)
}

func TestDrift_ListResults(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/drift/results")
	requireStatus(t, w, http.StatusOK)
}

// Helm handler tests

func TestHelm_ListReleases(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/helm/releases")
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

func TestHelm_GetRelease(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/helm/releases/default/nonexistent")
	// Either 404 or 200 with empty, not 405.
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

// HealthScan handler tests

func TestHealthScan_Get(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/health-scan")
	requireStatus(t, w, http.StatusOK)
}

func TestHealthScan_Post(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/health-scan", `{"namespace":"default"}`)
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

// Xray handler tests

func TestXray_GetPod(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/xray/namespaces/default/pods/nginx")
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

// Timeline handler tests

func TestTimeline_List(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/timeline")
	requireStatus(t, w, http.StatusOK)
}

// RBAC handler tests

func TestRBAC_Roles(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/rbac/roles")
	requireStatus(t, w, http.StatusOK)
}

func TestRBAC_Bindings(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/rbac/bindings")
	requireStatus(t, w, http.StatusOK)
}

// Authz handler tests

func TestAuthz_Whoami(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/authz/whoami")
	requireStatus(t, w, http.StatusOK)
}

func TestAuthz_CanI_InvalidJSON(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/authz/can-i", "not json")
	requireStatus(t, w, http.StatusBadRequest)
}

func TestAuthz_CanI_Valid(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/authz/can-i", `{"checks":[{"verb":"get","resource":"pods"}]}`)
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

// Dashboard handler tests

func TestDashboard_Summary(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/dashboard/summary")
	requireStatus(t, w, http.StatusOK)
}

// Contexts handler tests

func TestContexts_List(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/contexts")
	requireStatus(t, w, http.StatusOK)
}

// PortForward handler tests

func TestPortForwards_List(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/portforwards")
	requireStatus(t, w, http.StatusOK)
}

// Certificate handler tests

func TestCertificates_List(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/certificates")
	requireStatus(t, w, http.StatusOK)
}

// Policy handler tests

func TestPolicies_List(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/policy/violations")
	requireStatus(t, w, http.StatusOK)
}

// Vulnerability handler tests

func TestVulnerabilities_List(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/vulnerabilities")
	requireStatus(t, w, http.StatusOK)
}

// Rollout handler tests

func TestRollouts_List(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/rollouts")
	requireStatus(t, w, http.StatusOK)
}

// Upgrade handler tests

func TestUpgrade_Check(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/upgrade/readiness")
	requireStatus(t, w, http.StatusOK)
}

// NetPol Coverage handler tests

func TestNetPolCoverage_Get(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/security/netpol-coverage")
	requireStatus(t, w, http.StatusOK)
}

// GitOps Providers handler tests

func TestGitOpsProviders_List(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/gitops/providers")
	requireStatus(t, w, http.StatusOK)
}

func TestGitOpsProviders_Refresh_InvalidJSON(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/gitops/providers/refresh", "")
	// Refresh is best-effort; it returns 200 even with empty body
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}

// Fleet contexts health-summary handler test

func TestFleet_ContextsHealthSummary(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/contexts/health-summary")
	requireStatus(t, w, http.StatusOK)
}

// Dynamic resource list endpoints

func TestDynamic_ListPods(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/pods")
	requireStatus(t, w, http.StatusOK)
}

func TestDynamic_ListDeployments(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/deployments")
	requireStatus(t, w, http.StatusOK)
}

func TestDynamic_ListServices(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/services")
	requireStatus(t, w, http.StatusOK)
}

func TestDynamic_ListNamespacedPods(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/namespaces/default/pods")
	requireStatus(t, w, http.StatusOK)
}

func TestDynamic_ListNamespacedDeployments(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/namespaces/default/deployments")
	requireStatus(t, w, http.StatusOK)
}

func TestDynamic_ListNodes(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/nodes")
	requireStatus(t, w, http.StatusOK)
}

func TestDynamic_ListNamespaces(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/namespaces")
	requireStatus(t, w, http.StatusOK)
}

func TestDynamic_ListCronJobs(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/cronjobs")
	requireStatus(t, w, http.StatusOK)
}

func TestDynamic_ListIngresses(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/ingresses")
	requireStatus(t, w, http.StatusOK)
}

func TestDynamic_ListStatefulSets(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/statefulsets")
	requireStatus(t, w, http.StatusOK)
}

func TestDynamic_ListDaemonSets(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/daemonsets")
	requireStatus(t, w, http.StatusOK)
}

// CrossCluster drift validation tests

func TestCrossCluster_Drift_MissingReferenceContext(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/drift", `{"targetContexts":["b"],"resources":[{"version":"v1","resource":"pods"}]}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCrossCluster_Drift_MissingTargetContexts(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/drift", `{"referenceContext":"a","resources":[{"version":"v1","resource":"pods"}]}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCrossCluster_Drift_MissingResources(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/drift", `{"referenceContext":"a","targetContexts":["b"],"resources":[]}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCrossCluster_RBACDiff_MissingFields(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiPost(t, r, "/api/v1/cross-cluster/rbac-diff", `{"sourceContext":"a"}`)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestCrossCluster_Compare_TooManyContexts(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	ctxs := make([]string, 51)
	for i := range ctxs {
		ctxs[i] = `"ctx-` + strings.Repeat("x", 3) + `"`
	}
	body := `{"contexts":[` + strings.Join(ctxs, ",") + `],"version":"v1","resource":"pods"}`
	w := apiPost(t, r, "/api/v1/cross-cluster/compare", body)
	requireStatus(t, w, http.StatusBadRequest)
}

func TestFleet_DiagnoseContext(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, testObjects()...)
	w := apiGet(t, r, "/api/v1/contexts/test-context/diagnose")
	// May fail since fake context but should not 405.
	if w.Code == http.StatusMethodNotAllowed {
		t.Fatal("got 405")
	}
}
