// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

// Tests of the API handlers through testFullAPIRouter, testHappyRouter and
// testAPIRouter, with the fake clientset seeded by seededObjects.

// seededObjects returns the Kubernetes objects these tests seed the fake
// clientset with.
func seededObjects() []runtime.Object {
	return []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "default"}},
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "kube-system"}},
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "production"}},
		&corev1.Node{
			ObjectMeta: metav1.ObjectMeta{
				Name:   "node-1",
				Labels: map[string]string{"kubernetes.io/os": "linux"},
			},
			Spec: corev1.NodeSpec{
				Taints: []corev1.Taint{
					{Key: "node.kubernetes.io/not-ready", Effect: corev1.TaintEffectNoSchedule},
				},
			},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "nginx",
				Namespace: "default",
				Labels:    map[string]string{"app": "nginx"},
			},
			Spec: corev1.PodSpec{
				NodeName: "node-1",
				Containers: []corev1.Container{
					{Name: "nginx", Image: "nginx:1.25"},
				},
			},
			Status: corev1.PodStatus{
				Phase: corev1.PodRunning,
			},
		},
		&corev1.Service{
			ObjectMeta: metav1.ObjectMeta{Name: "nginx-svc", Namespace: "default"},
			Spec: corev1.ServiceSpec{
				Selector: map[string]string{"app": "nginx"},
				Ports:    []corev1.ServicePort{{Port: 80}},
			},
		},
		&corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{Name: "test-cm", Namespace: "default"},
			Data:       map[string]string{"key": "value"},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "test-secret", Namespace: "default"},
			Data:       map[string][]byte{"password": []byte("secret")},
		},
		&corev1.Event{
			ObjectMeta: metav1.ObjectMeta{Name: "nginx.event1", Namespace: "default"},
			InvolvedObject: corev1.ObjectReference{
				Kind:      "Pod",
				Name:      "nginx",
				Namespace: "default",
			},
			Reason:  "Scheduled",
			Message: "Successfully assigned",
			Type:    "Normal",
		},
		&corev1.Event{
			ObjectMeta: metav1.ObjectMeta{Name: "nginx.event2", Namespace: "default"},
			InvolvedObject: corev1.ObjectReference{
				Kind:      "Pod",
				Name:      "nginx",
				Namespace: "default",
			},
			Reason:  "Failed",
			Message: "Back-off restarting",
			Type:    "Warning",
		},
	}
}

// Cross-cluster search tests

func TestCrossCluster_Search_EmptyQuery(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/cross-cluster/search", `{"query":""}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestCrossCluster_Search_Valid(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiPost(t, r, "/api/v1/cross-cluster/search", `{"query":"nginx","contexts":["cluster-a"]}`)
	if rec.Code == http.StatusBadRequest {
		t.Fatalf("unexpected 400: %s", rec.Body.String())
	}
}

func TestCrossCluster_Search_WithNamespace(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiPost(t, r, "/api/v1/cross-cluster/search", `{"query":"nginx","contexts":["cluster-a"],"namespace":"default","maxResults":10}`)
	if rec.Code == http.StatusBadRequest {
		t.Fatalf("unexpected 400: %s", rec.Body.String())
	}
}

func TestCrossCluster_Search_WithKinds(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiPost(t, r, "/api/v1/cross-cluster/search", `{"query":"nginx","contexts":["cluster-a"],"resourceKinds":["Pod","Service"]}`)
	if rec.Code == http.StatusBadRequest {
		t.Fatalf("unexpected 400: %s", rec.Body.String())
	}
}

// Events

func TestEvents_WithReasonFilter(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/events?reason=Scheduled")
	requireStatus(t, rec, http.StatusOK)
}

func TestEvents_WithInvolvedKindFilter(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/events?involvedKind=Pod")
	requireStatus(t, rec, http.StatusOK)
}

func TestEvents_WithLimitAndContinue(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/events?limit=1")
	requireStatus(t, rec, http.StatusOK)
}

func TestEvents_WithAllFilters(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/events?severity=warning&reason=Failed&involvedKind=Pod&type=Warning&limit=10")
	requireStatus(t, rec, http.StatusOK)
}

func TestEvents_Namespaced_WithFilters(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/namespaces/default/events?severity=critical&reason=Failed&limit=5")
	requireStatus(t, rec, http.StatusOK)
}

// Resources mutate

func TestMutate_ApplyYAML_MultiDocument(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPut(t, r, "/api/v1/namespaces/default/deployments/test/yaml", `{"yaml":"---\napiVersion: v1\n---\nkind: Pod"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestMutate_ApplyYAML_NameMismatch(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	yml := `apiVersion: v1
kind: ConfigMap
metadata:
  name: wrong-name
  namespace: default
data:
  key: value`
	rec := apiPut(t, r, "/api/v1/namespaces/default/configmaps/test-cm/yaml", `{"yaml":"`+strings.ReplaceAll(yml, "\n", "\\n")+`"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestMutate_ApplyYAML_DryRun(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	yml := `apiVersion: v1
kind: ConfigMap
metadata:
  name: test-cm
  namespace: default
data:
  key: updated`
	rec := apiPut(t, r, "/api/v1/namespaces/default/configmaps/test-cm/yaml?dryRun=true", `{"yaml":"`+strings.ReplaceAll(yml, "\n", "\\n")+`"}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestMutate_ScaleStatefulSet(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPut(t, r, "/api/v1/namespaces/default/statefulsets/test-ss/scale", `{"replicas":3}`)
	requireStatus(t, rec, http.StatusNotFound)
}

func TestMutate_RestartInvalidNamespace(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/namespaces/bad..ns/deployments/test/restart", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestMutate_RestartInvalidName(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/namespaces/default/deployments/INVALID_NAME/restart", "")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestMutate_ScaleReplicaSet(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPut(t, r, "/api/v1/namespaces/default/replicasets/test-rs/scale", `{"replicas":2}`)
	requireStatus(t, rec, http.StatusNotFound)
}

func TestMutate_DeleteWithGracePeriod(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiDelete(t, r, "/api/v1/namespaces/default/pods/nginx?gracePeriod=30")
	requireStatus(t, rec, http.StatusOK)
}

func TestMutate_DeleteWithPropagation(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiDelete(t, r, "/api/v1/namespaces/default/pods/nginx?propagation=Background")
	requireStatus(t, rec, http.StatusOK)
}

func TestMutate_DeletePersistentVolume(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiDelete(t, r, "/api/v1/cluster/persistentvolumes/pv-1")
	requireStatus(t, rec, http.StatusNotFound)
}

func TestMutate_DeleteStorageClass(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiDelete(t, r, "/api/v1/cluster/storageclasses/sc-1")
	requireStatus(t, rec, http.StatusNotFound)
}

func TestMutate_DeleteClusterRole(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiDelete(t, r, "/api/v1/cluster/clusterroles/test-role")
	requireStatus(t, rec, http.StatusNotFound)
}

func TestMutate_DeleteClusterRoleBinding(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiDelete(t, r, "/api/v1/cluster/clusterrolebindings/test-crb")
	requireStatus(t, rec, http.StatusNotFound)
}

func TestMutate_DeleteUnsupportedClusterResource(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiDelete(t, r, "/api/v1/cluster/badresource/test")
	requireStatus(t, rec, http.StatusNotFound)
}

func TestMutate_ApplyResource_InvalidYAML(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/apply", `not yaml at all`)
	if rec.Code == http.StatusOK {
		t.Fatalf("expected error for invalid YAML")
	}
}

func TestMutate_ApplyResource_DryRun(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	body := `{"yaml":"apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: test-cm\n  namespace: default\ndata:\n  key: value"}`
	rec := apiPost(t, r, "/api/v1/apply?dryRun=true", body)
	requireStatus(t, rec, http.StatusOK)
}

func TestMutate_TriggerCronJob_NotFound(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/namespaces/default/cronjobs/nonexistent/trigger", "")
	if rec.Code == http.StatusOK {
		t.Fatalf("expected error for nonexistent cronjob")
	}
}

// Authz

func TestAuthz_CanI_EmptyChecks(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/authz/can-i", `{"checks":[]}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestAuthz_CanI_TooManyChecks(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	checks := make([]string, 51)
	for i := range checks {
		checks[i] = `{"verb":"get","resource":"pods"}`
	}
	body := `{"checks":[` + strings.Join(checks, ",") + `]}`
	rec := apiPost(t, r, "/api/v1/authz/can-i", body)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestAuthz_CanI_MissingVerb(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/authz/can-i", `{"checks":[{"verb":"","resource":"pods"}]}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestAuthz_CanI_MissingResource(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/authz/can-i", `{"checks":[{"verb":"get","resource":""}]}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestAuthz_CanI_MultipleChecks(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/authz/can-i", `{"checks":[{"verb":"get","resource":"pods","namespace":"default"},{"verb":"delete","resource":"deployments","namespace":"default"}]}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestAuthz_CanI_WithSubresource(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/authz/can-i", `{"checks":[{"verb":"get","resource":"pods","subresource":"log","namespace":"default"}]}`)
	requireStatus(t, rec, http.StatusOK)
}

// File transfer tests

func TestFileTransfer_Download_MissingContainer(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/namespaces/default/pods/nginx/files/download?path=/etc/hosts")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestFileTransfer_Download_MissingPath(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/namespaces/default/pods/nginx/files/download?container=nginx")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestFileTransfer_Download_PathTraversal(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/namespaces/default/pods/nginx/files/download?container=nginx&path=/../../../etc/passwd")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestFileTransfer_Download_EmptyPath(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/namespaces/default/pods/nginx/files/download?container=nginx&path=")
	requireStatus(t, rec, http.StatusBadRequest)
}

// Node handlers

func TestNode_AddTaint_Valid(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/nodes/node-1/taint", `{"key":"app","value":"web","effect":"NoSchedule"}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestNode_AddTaint_DuplicateKey(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/nodes/node-1/taint", `{"key":"node.kubernetes.io/not-ready","value":"","effect":"NoSchedule"}`)
	requireStatus(t, rec, http.StatusConflict)
}

func TestNode_AddTaint_InvalidKey(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/nodes/node-1/taint", `{"key":"bad key with spaces","value":"x","effect":"NoSchedule"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestNode_AddTaint_InvalidEffect(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/nodes/node-1/taint", `{"key":"test","value":"x","effect":"InvalidEffect"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestNode_AddTaint_PreferNoSchedule(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/nodes/node-1/taint", `{"key":"prefer-test","value":"x","effect":"PreferNoSchedule"}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestNode_AddTaint_NoExecute(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/nodes/node-1/taint", `{"key":"noexec-test","value":"x","effect":"NoExecute"}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestNode_RemoveTaint_NotFound(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiDelete(t, r, "/api/v1/nodes/node-1/taint/nonexistent")
	// 404 if taint not found, but 502 if impersonation fails
	if rec.Code != http.StatusNotFound && rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 404 or 502, got %d: %s", rec.Code, rec.Body.String())
	}
}

func TestNode_RemoveTaint_InvalidKey(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiDelete(t, r, "/api/v1/nodes/node-1/taint/bad%20key")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestNode_PatchMetadata_EmptyBody(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPatch(t, r, "/api/v1/namespaces/default/pods/nginx/metadata", `{}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestNode_PatchMetadata_InvalidJSON(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPatch(t, r, "/api/v1/namespaces/default/pods/nginx/metadata", `{invalid`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestNode_PatchMetadata_Labels(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPatch(t, r, "/api/v1/namespaces/default/pods/nginx/metadata", `{"labels":{"env":"test"}}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestNode_PatchMetadata_Annotations(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPatch(t, r, "/api/v1/namespaces/default/pods/nginx/metadata", `{"annotations":{"note":"test"}}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestNode_PatchMetadata_RemoveLabel(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPatch(t, r, "/api/v1/namespaces/default/pods/nginx/metadata", `{"labels":{"app":null}}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestNode_PatchMetadata_InvalidNamespace(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPatch(t, r, "/api/v1/namespaces/BAD..NS/pods/nginx/metadata", `{"labels":{"test":"val"}}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestNode_PatchClusterMetadata_Labels(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPatch(t, r, "/api/v1/nodes/node-1/metadata", `{"labels":{"disktype":"ssd"}}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestNode_PatchClusterMetadata_UnknownResource(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPatch(t, r, "/api/v1/unknownresources/test/metadata", `{"labels":{"test":"val"}}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

// Cluster handlers

func TestCluster_CancelDrain(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiDelete(t, r, "/api/v1/nodes/node-1/drain")
	requireStatus(t, rec, http.StatusNotFound)
}

// TestCluster_NodeShell removed - SPDY/exec blocks httptest

func TestCluster_SwitchContext(t *testing.T) {
	t.Parallel()
	_, r := testAPIRouter(t, seededObjects()...)
	rec := apiPut(t, r, "/api/v1/contexts/default/switch", "")
	requireStatus(t, rec, http.StatusNotFound)
}

// Drift handlers (via testFullAPIRouter)

func TestDrift_CreatePolicy_Valid(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/drift/policies", `{"name":"test-policy","referenceCluster":"cluster-a","targetClusters":["cluster-b"],"resourceKind":"Deployment","namespace":"default"}`)
	if rec.Code == http.StatusBadRequest {
		t.Fatalf("unexpected 400: %s", rec.Body.String())
	}
}

func TestDrift_CreatePolicy_EmptyName(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/drift/policies", `{"name":"","referenceCluster":"cluster-a"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestDrift_CreatePolicy_EmptyRefCluster(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/drift/policies", `{"name":"test","referenceCluster":""}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestDrift_DeletePolicy_Valid(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiDelete(t, r, "/api/v1/drift/policies/some-valid-id")
	if rec.Code == http.StatusBadRequest {
		t.Fatalf("unexpected 400: %s", rec.Body.String())
	}
}

func TestDrift_Scan_EmptyRefCluster(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/drift/scan", `{"referenceCluster":"","targetClusters":["b"]}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestDrift_Scan_EmptyTargets(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/drift/scan", `{"referenceCluster":"a","targetClusters":[]}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestDrift_Results_InvalidSince(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/drift/results?since=invalid-date")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestDrift_Results_InvalidLimit(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/drift/results?limit=0")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestDrift_Results_InvalidOffset(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/drift/results?offset=-1")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestDrift_Results_WithPolicyRef(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/drift/results?policyRef=test-policy&limit=10&offset=0")
	if rec.Code == http.StatusBadRequest {
		t.Fatalf("unexpected 400: %s", rec.Body.String())
	}
}

// Search

func TestSearch_WithKinds(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/search", `{"query":"nginx","kinds":["Pod","Service"]}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestSearch_WithMaxResults(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/search", `{"query":"test","maxResults":5}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestSearch_WithContext(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/search", `{"query":"nginx","context":"default"}`)
	requireStatus(t, rec, http.StatusOK)
}

// Metrics (with metricsProvider from testFullAPIRouter stub)

func TestMetrics_ClusterMetrics_WithStub(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/metrics/cluster")
	requireStatus(t, rec, http.StatusServiceUnavailable)
}

func TestMetrics_PodMetrics_WithStub(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/metrics/namespaces/default/pods/nginx")
	requireStatus(t, rec, http.StatusServiceUnavailable)
}

func TestMetrics_NamespacePodMetrics_WithStub(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/metrics/namespaces/default/pods")
	requireStatus(t, rec, http.StatusServiceUnavailable)
}

func TestMetrics_Alerts_WithStub(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/metrics/alerts")
	requireStatus(t, rec, http.StatusOK)
}

// Helm

func TestHelm_GetRelease_InvalidName(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/helm/releases/default/BAD_NAME!")
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHelm_GetRelease_InvalidNamespace(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/helm/releases/BAD..NS/myrelease")
	requireStatus(t, rec, http.StatusBadRequest)
}

// The test router's cluster doesn't answer, which isn't a missing release.
func TestHelm_History_Valid(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/helm/releases/default/myrelease/history")
	requireStatus(t, rec, http.StatusBadGateway)
}

func TestHelm_Values_Valid(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/helm/releases/default/myrelease/values")
	requireStatus(t, rec, http.StatusBadGateway)
}

func TestHelm_Rollback_InvalidJSON(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/helm/releases/default/myrelease/rollback", `{invalid`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHelm_Rollback_NegativeRevision(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/helm/releases/default/myrelease/rollback", `{"revision":-1}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHelm_Delete_InvalidName(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiDelete(t, r, "/api/v1/helm/releases/default/BAD!")
	requireStatus(t, rec, http.StatusBadRequest)
}

// PromQuery tests (via testFullAPIRouter)

func TestPromQuery_Presets(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiGet(t, r, "/api/v1/metrics/query/presets")
	requireStatus(t, rec, http.StatusOK)
}

func TestPromQuery_Query_NoPrometheus(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/metrics/query", `{"query":"up"}`)
	requireStatus(t, rec, http.StatusServiceUnavailable)
}

func TestPromQuery_Query_InvalidJSON(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/metrics/query", `{invalid`)
	// May return 400 (bad JSON) or 503 (no Prometheus for stub)
	if rec.Code != http.StatusBadRequest && rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("unexpected status %d: %s", rec.Code, rec.Body.String())
	}
}

// Diagnose

func TestDiagnose_ValidDeployment(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/diagnose", `{"kind":"Pod","name":"nginx","namespace":"default"}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestDiagnose_ValidService(t *testing.T) {
	t.Parallel()
	_, r := testFullAPIRouter(t, seededObjects()...)
	rec := apiPost(t, r, "/api/v1/diagnose", `{"kind":"Service","name":"nginx-svc","namespace":"default"}`)
	requireStatus(t, rec, http.StatusOK)
}
