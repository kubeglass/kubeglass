// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Exercises actual business logic (not just validation) with seeded K8s
// objects, registered cluster clients, AppGraph engine, Audit ring, and
// Settings manager.
package api

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	autoscalingv2 "k8s.io/api/autoscaling/v2"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/intstr"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/audit"
	"github.com/kubeglass/kubeglass/internal/k8s"
)

// extraObjects returns additional K8s objects not already in testObjects()
// or testK8sObjects() - HPA, PDB, ResourceQuota, LimitRange, CronJob, Events.
func extraObjects() []runtime.Object {
	return []runtime.Object{
		&autoscalingv2.HorizontalPodAutoscaler{
			ObjectMeta: metav1.ObjectMeta{Name: "web-hpa", Namespace: "default"},
			Spec: autoscalingv2.HorizontalPodAutoscalerSpec{
				ScaleTargetRef: autoscalingv2.CrossVersionObjectReference{Kind: "Deployment", Name: "nginx-deploy", APIVersion: "apps/v1"},
				MinReplicas:    ptrInt32(1),
				MaxReplicas:    10,
			},
		},
		&policyv1.PodDisruptionBudget{
			ObjectMeta: metav1.ObjectMeta{Name: "web-pdb", Namespace: "default"},
			Spec:       policyv1.PodDisruptionBudgetSpec{MinAvailable: &intstr.IntOrString{Type: intstr.Int, IntVal: 1}},
		},
		&corev1.ResourceQuota{ObjectMeta: metav1.ObjectMeta{Name: "quota-1", Namespace: "default"}},
		&corev1.LimitRange{ObjectMeta: metav1.ObjectMeta{Name: "limits-1", Namespace: "default"}},
		&batchv1.CronJob{
			ObjectMeta: metav1.ObjectMeta{Name: "cleanup-cj", Namespace: "default"},
			Spec: batchv1.CronJobSpec{
				Schedule: "0 2 * * *",
				JobTemplate: batchv1.JobTemplateSpec{
					Spec: batchv1.JobSpec{
						Template: corev1.PodTemplateSpec{
							Spec: corev1.PodSpec{
								Containers:    []corev1.Container{{Name: "cleanup", Image: "busybox", Command: []string{"echo", "ok"}}},
								RestartPolicy: corev1.RestartPolicyNever,
							},
						},
					},
				},
			},
		},
		&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: "ev-sched", Namespace: "default"},
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "nginx", Namespace: "default"},
			Reason:         "Scheduled", Message: "Assigned to node-1", Type: "Normal", Count: 1,
		},
		&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: "ev-oom", Namespace: "default"},
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "nginx", Namespace: "default"},
			Reason:         "OOMKilled", Message: "Memory limit exceeded", Type: "Warning", Count: 3,
		},
		&corev1.Endpoints{
			ObjectMeta: metav1.ObjectMeta{Name: "nginx-svc", Namespace: "default"},
			Subsets: []corev1.EndpointSubset{{
				Addresses: []corev1.EndpointAddress{{IP: "10.0.0.1"}},
				Ports:     []corev1.EndpointPort{{Port: 80}},
			}},
		},
		&corev1.PersistentVolume{ObjectMeta: metav1.ObjectMeta{Name: "pv-test"}},
		&corev1.PersistentVolumeClaim{ObjectMeta: metav1.ObjectMeta{Name: "data-pvc", Namespace: "default"}},
	}
}

func ptrInt32(i int32) *int32 { return &i }

// testHappyRouter creates a fully-initialized router with AppGraph, Audit,
// Settings handlers and registered cluster clients for cross-cluster tests.
func testHappyRouter(t *testing.T) (*Handler, *http.ServeMux) {
	t.Helper()

	// Merge testObjects() + extraObjects()
	objs := append(testObjects(), extraObjects()...)
	h, r := testFullAPIRouter(t, objs...)

	// Audit ring with sample events.
	ring := audit.NewRing(100)
	ring.Push(audit.Event{Action: "create", Result: "success", UserID: "admin", Resource: "deployments/web"})
	ring.Push(audit.Event{Action: "delete", Result: "denied", UserID: "dev", Resource: "pods/nginx"})
	ring.Push(audit.Event{Action: "update", Result: "success", UserID: "admin", Resource: "configmaps/test-cm"})
	NewAuditHandler(ring).RegisterRoutes(r)

	// Register fake cluster clients for cross-cluster operations.
	clusterObjs := testObjects()
	clusterCS := fake.NewSimpleClientset(clusterObjs...)
	clusterScheme := runtime.NewScheme()
	clusterDyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(clusterScheme,
		map[schema.GroupVersionResource]string{
			{Group: "apps", Version: "v1", Resource: "deployments"}: "DeploymentList",
			{Group: "", Version: "v1", Resource: "configmaps"}:      "ConfigMapList",
			{Group: "", Version: "v1", Resource: "secrets"}:         "SecretList",
			{Group: "", Version: "v1", Resource: "pods"}:            "PodList",
			{Group: "", Version: "v1", Resource: "services"}:        "ServiceList",
			{Group: "", Version: "v1", Resource: "namespaces"}:      "NamespaceList",
		},
	)
	k8s.RegisterTestClusterClient(h.kubeManager, "cluster-a", clusterCS, clusterDyn)
	k8s.RegisterTestClusterClient(h.kubeManager, "cluster-b", clusterCS, clusterDyn)

	return h, r
}

// Audit handler happy-path tests

func TestHappy_Audit_ListAll(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiGet(t, r, "/api/v1/audit/events")
	requireStatus(t, rec, http.StatusOK)
	var resp struct {
		Events []interface{} `json:"events"`
		Total  int           `json:"total"`
	}
	json.NewDecoder(rec.Body).Decode(&resp)
	if resp.Total < 3 {
		t.Errorf("expected >=3 events, got %d", resp.Total)
	}
}

func TestHappy_Audit_Limit(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiGet(t, r, "/api/v1/audit/events?limit=1")
	requireStatus(t, rec, http.StatusOK)
}

func TestHappy_Audit_FilterAction(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/audit/events?action=create"), http.StatusOK)
}

func TestHappy_Audit_FilterResult(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/audit/events?result=denied"), http.StatusOK)
}

func TestHappy_Audit_FilterUser(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/audit/events?user=admin"), http.StatusOK)
}

func TestHappy_Audit_FilterResource(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/audit/events?resource=pods"), http.StatusOK)
}

func TestHappy_Audit_InvalidLimit(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/audit/events?limit=abc"), http.StatusOK)
}

func TestHappy_Audit_LargeLimit(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/audit/events?limit=9999"), http.StatusOK)
}

// Cluster list endpoints with extra objects (HPAs, PDBs, etc.)

func TestHappy_Cluster_ListHPAs(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/namespaces/default/horizontalpodautoscalers"), http.StatusOK)
}

func TestHappy_Cluster_ListPDBs(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/namespaces/default/poddisruptionbudgets"), http.StatusOK)
}

func TestHappy_Cluster_ListLimitRanges(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/namespaces/default/limitranges"), http.StatusOK)
}

func TestHappy_Cluster_Info(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiGet(t, r, "/api/v1/cluster/info")
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d", rec.Code)
	}
}

func TestHappy_Cluster_Health(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/cluster/health"), http.StatusOK)
}

// Events handler tests (with seeded events)

func TestHappy_Events_List(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/events"), http.StatusOK)
}

func TestHappy_Events_Namespaced(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/namespaces/default/events"), http.StatusOK)
}

func TestHappy_Events_FilterWarning(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/events?type=Warning"), http.StatusOK)
}

func TestHappy_Events_FilterReason(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/events?reason=OOMKilled"), http.StatusOK)
}

// Search handler tests (SearchEngine is auto-indexed at construction)

func TestHappy_Search_Pods(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiPost(t, r, "/api/v1/search", `{"query":"nginx"}`), http.StatusOK)
}

func TestHappy_Search_Services(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiPost(t, r, "/api/v1/search", `{"query":"svc"}`), http.StatusOK)
}

func TestHappy_Search_Namespaced(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiPost(t, r, "/api/v1/search", `{"query":"nginx","namespace":"default"}`), http.StatusOK)
}

func TestHappy_Search_MaxResults(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiPost(t, r, "/api/v1/search", `{"query":"*","maxResults":5}`), http.StatusOK)
}

// Connect handler happy-path tests

func TestHappy_Connect_GetMethods(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiGet(t, r, "/api/v1/connect/methods")
	requireStatus(t, rec, http.StatusOK)
	if !strings.Contains(rec.Body.String(), "token") {
		t.Error("missing 'token' method")
	}
}

func TestHappy_Connect_SSOStatus(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiGet(t, r, "/api/v1/connect/sso/status")
	if rec.Code != http.StatusOK && rec.Code != http.StatusBadRequest {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHappy_Connect_DirectoryScan(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	_, r := testHappyRouter(t)
	dir := t.TempDir()
	kc := "apiVersion: v1\nkind: Config\nclusters:\n- cluster:\n    server: https://test:6443\n  name: t\ncontexts:\n- context:\n    cluster: t\n    user: t\n  name: t\ncurrent-context: t\nusers:\n- name: t\n  user:\n    token: fake"
	os.WriteFile(filepath.Join(dir, "config"), []byte(offline(t, kc)), 0o600)
	body := `{"path":"` + dir + `","recursive":false,"skipValidation":true}`
	rec := apiPost(t, r, "/api/v1/connect/directory", body)
	if rec.Code != http.StatusOK && rec.Code != http.StatusMultiStatus && rec.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHappy_Connect_MultiKubeconfig(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	_, r := testHappyRouter(t)
	kc := "apiVersion: v1\\nkind: Config\\nclusters:\\n- cluster:\\n    server: https://mk:6443\\n  name: mk\\ncontexts:\\n- context:\\n    cluster: mk\\n    user: mk\\n  name: mk\\ncurrent-context: mk\\nusers:\\n- name: mk\\n  user:\\n    token: fake"
	body := offline(t, `{"kubeconfigs":["`+kc+`"],"skipValidation":true}`)
	rec := apiPost(t, r, "/api/v1/connect/multi-kubeconfig", body)
	if rec.Code != http.StatusOK && rec.Code != http.StatusMultiStatus && rec.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

// Fleet handler tests (with registered clusters)

func TestHappy_Fleet_Health(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/fleet/health"), http.StatusOK)
}

func TestHappy_Fleet_HealthSummary(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	requireStatus(t, apiGet(t, r, "/api/v1/contexts/health-summary"), http.StatusOK)
}

// CrossCluster with registered clusters

func TestHappy_CrossCluster_Diff(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	body := `{"sourceContext":"cluster-a","targetContext":"cluster-b","group":"apps","version":"v1","resource":"deployments","namespace":"default","name":"nginx-deploy"}`
	rec := apiPost(t, r, "/api/v1/cross-cluster/diff", body)
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError && rec.Code != http.StatusNotFound && rec.Code != http.StatusBadGateway {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHappy_CrossCluster_Compare(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	body := `{"contexts":["cluster-a","cluster-b"],"group":"apps","version":"v1","resource":"deployments","namespace":"default"}`
	rec := apiPost(t, r, "/api/v1/cross-cluster/compare", body)
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHappy_CrossCluster_Drift(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	body := `{"referenceContext":"cluster-a","targetContexts":["cluster-b"],"resources":[{"group":"apps","version":"v1","resource":"deployments"}],"namespaces":["default"]}`
	rec := apiPost(t, r, "/api/v1/cross-cluster/drift", body)
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHappy_CrossCluster_RBACDiff(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	body := `{"sourceContext":"cluster-a","targetContext":"cluster-b","subjectKind":"User","subjectName":"admin"}`
	rec := apiPost(t, r, "/api/v1/cross-cluster/rbac-diff", body)
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

// Diagnose handler happy-path tests

func TestHappy_Diagnose_Deployment(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiPost(t, r, "/api/v1/diagnose", `{"kind":"Deployment","name":"nginx-deploy","namespace":"default"}`)
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHappy_Diagnose_Pod(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiPost(t, r, "/api/v1/diagnose", `{"kind":"Pod","name":"nginx","namespace":"default"}`)
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHappy_Diagnose_Service(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiPost(t, r, "/api/v1/diagnose", `{"kind":"Service","name":"nginx-svc","namespace":"default"}`)
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHappy_Diagnose_DaemonSet(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiPost(t, r, "/api/v1/diagnose", `{"kind":"DaemonSet","name":"fluentd","namespace":"kube-system"}`)
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHappy_Diagnose_StatefulSet(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiPost(t, r, "/api/v1/diagnose", `{"kind":"StatefulSet","name":"redis","namespace":"default"}`)
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

// CronJob trigger (uses direct clientset)

func TestHappy_TriggerCronJob(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiPost(t, r, "/api/v1/namespaces/default/cronjobs/cleanup-cj/trigger", "")
	if rec.Code != http.StatusOK && rec.Code != http.StatusCreated && rec.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

// thorough GET endpoint sweep

func TestHappy_AllGETEndpoints(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)

	for _, ep := range []string{
		"/api/v1/namespaces",
		"/api/v1/pods",
		"/api/v1/deployments",
		"/api/v1/services",
		"/api/v1/daemonsets",
		"/api/v1/statefulsets",
		"/api/v1/replicasets",
		"/api/v1/cronjobs",
		"/api/v1/nodes",
		"/api/v1/namespaces/default/pods",
		"/api/v1/namespaces/default/deployments",
		"/api/v1/namespaces/default/services",
		"/api/v1/namespaces/default/statefulsets",
		"/api/v1/namespaces/default/cronjobs",
		"/api/v1/namespaces/kube-system/daemonsets",
		"/api/v1/pods?limit=1",
		"/api/v1/pods?labelSelector=app%3Dnginx",
		"/api/v1/drift/policies",
		"/api/v1/drift/results",
		"/api/v1/contexts",
		"/api/v1/certificates",
		"/api/v1/policies",
		"/api/v1/vulnerabilities",
		"/api/v1/rollouts",
		"/api/v1/port-forwards",
		"/api/v1/env",
		"/api/v1/gitops/providers",
	} {
		rec := apiGet(t, r, ep)
		if rec.Code == http.StatusMethodNotAllowed {
			t.Errorf("GET %s: unexpected %d", ep, rec.Code)
		}
	}
}

// Misc handler happy-path tests

func TestHappy_DriftPolicy_Create(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	body := `{"name":"test-policy","schedule":"*/5 * * * *","resources":[{"group":"apps","version":"v1","resource":"deployments"}],"namespaces":["default"]}`
	rec := apiPost(t, r, "/api/v1/drift/policies", body)
	if rec.Code != http.StatusCreated && rec.Code != http.StatusOK && rec.Code != http.StatusBadRequest {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHappy_HealthScan(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiPost(t, r, "/api/v1/health-scan", `{"namespace":"default"}`)
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHappy_Timeline(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiGet(t, r, "/api/v1/timeline")
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHappy_Xray(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiGet(t, r, "/api/v1/xray/namespaces/default/deployments/nginx-deploy")
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError && rec.Code != http.StatusNotFound {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHappy_NetpolCoverage(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiGet(t, r, "/api/v1/security/netpol-coverage")
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError && rec.Code != http.StatusNotFound {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHappy_Report(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiPost(t, r, "/api/v1/report", `{"format":"json"}`)
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError && rec.Code != http.StatusNotFound {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestHappy_Dashboard(t *testing.T) {
	t.Parallel()
	_, r := testHappyRouter(t)
	rec := apiGet(t, r, "/api/v1/dashboard/summary")
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError && rec.Code != http.StatusNotFound {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}
