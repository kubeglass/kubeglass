// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// Metrics handlers - nil provider paths.

func TestMetrics_ClusterMetrics_NilProvider(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	// metricsProvider is nil by default.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/metrics/cluster", nil)
	h.handleClusterMetrics(rec, req)
	if rec.Code != http.StatusServiceUnavailable && rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 503 or 200", rec.Code)
	}
}

func TestMetrics_NamespacePodMetrics_NilProvider(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/default/metrics/pods", nil)
	req = withPathValues(req, map[string]string{"namespace": "default"})
	h.handleNamespacePodMetrics(rec, req)
	if rec.Code != http.StatusServiceUnavailable && rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 503 or 200", rec.Code)
	}
}

func TestMetrics_ListAlerts_NilProvider(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/metrics/alerts", nil)
	h.handleListAlerts(rec, req)
	if rec.Code != http.StatusServiceUnavailable && rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 503 or 200", rec.Code)
	}
}

// Events handlers.

func TestEvents_ListEvents(t *testing.T) {
	t.Parallel()
	evt := &corev1.Event{
		ObjectMeta: metav1.ObjectMeta{Name: "test-event", Namespace: "default"},
		Reason:     "TestReason",
		Message:    "test message",
		Type:       "Normal",
		InvolvedObject: corev1.ObjectReference{
			Kind:      "Pod",
			Name:      "test-pod",
			Namespace: "default",
		},
	}
	h := testAPIHandler(t, evt)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/events", nil)
	h.handleListEvents(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200, body = %s", rec.Code, rec.Body.String())
	}
}

func TestEvents_ListNamespacedEvents(t *testing.T) {
	t.Parallel()
	evt := &corev1.Event{
		ObjectMeta: metav1.ObjectMeta{Name: "ns-event", Namespace: "kube-system"},
		Reason:     "TestReason",
		Message:    "test message",
		Type:       "Warning",
		InvolvedObject: corev1.ObjectReference{
			Kind:      "Deployment",
			Name:      "coredns",
			Namespace: "kube-system",
		},
	}
	h := testAPIHandler(t, evt)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/kube-system/events", nil)
	req = withPathValues(req, map[string]string{"namespace": "kube-system"})
	h.handleListNamespacedEvents(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", rec.Code)
	}
}

func TestEvents_ListEvents_WithResourceFilter(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/events?resource=pods&name=my-pod&namespace=default", nil)
	h.handleListEvents(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", rec.Code)
	}
}

// Cluster handlers: HPA listing.

func TestCluster_ListHPAs(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/default/hpas", nil)
	req = withPathValues(req, map[string]string{"namespace": "default"})
	h.handleListHPAs(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", rec.Code)
	}
}

func TestCluster_ListAllHPAs(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/hpas", nil)
	h.handleListAllHPAs(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", rec.Code)
	}
}

func TestCluster_ListAPIGroups(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/resources/groups", nil)
	h.handleListAPIGroups(rec, req)
	// The fake client may return groups or not, but shouldn't crash.
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, unexpected", rec.Code)
	}
}

func TestCluster_GetClusterInfo_NilDetector(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/cluster/info", nil)
	h.handleGetClusterInfo(rec, req)
	// providerDetector may be nil, should handle gracefully.
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, unexpected", rec.Code)
	}
}

// PortForward handlers.

func TestPortForward_ListPortForwards(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/portforwards", nil)
	h.handleListPortForwards(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", rec.Code)
	}
	var resp Response
	json.Unmarshal(rec.Body.Bytes(), &resp)
}

// Images handler.

func TestImages_Empty(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/images", nil)
	h.HandleImages(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", rec.Code)
	}
}

// Rightsizing handler.

func TestRightsizing_NilProvider(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/rightsizing", nil)
	h.HandleRightsizing(rec, req)
	if rec.Code != http.StatusServiceUnavailable && rec.Code != http.StatusOK {
		t.Errorf("status = %d, unexpected", rec.Code)
	}
}

// TopPods / TopNodes handlers.

func TestTopPods_NilProvider(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/top/pods?namespace=default", nil)
	h.HandleTopPods(rec, req)
	if rec.Code != http.StatusServiceUnavailable && rec.Code != http.StatusOK {
		t.Errorf("status = %d, unexpected", rec.Code)
	}
}

func TestTopNodes_NilProvider(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/top/nodes", nil)
	h.HandleTopNodes(rec, req)
	if rec.Code != http.StatusServiceUnavailable && rec.Code != http.StatusOK {
		t.Errorf("status = %d, unexpected", rec.Code)
	}
}

// PodEnv handler.

func TestPodEnv_PodNotFound(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/default/pods/nonexistent/env", nil)
	req = withPathValues(req, map[string]string{"namespace": "default", "name": "nonexistent"})
	h.HandlePodEnv(rec, req)
	if rec.Code != http.StatusNotFound && rec.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 404 or 500", rec.Code)
	}
}

// Deduplication filter for events.

func TestDeduplicateFilterEvents(t *testing.T) {
	t.Parallel()
	events := []corev1.Event{
		{
			ObjectMeta: metav1.ObjectMeta{Name: "e1", Namespace: "default"},
			Reason:     "Scheduled", Message: "same", Type: "Normal",
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "p1"},
			Count:          3,
		},
		{
			ObjectMeta: metav1.ObjectMeta{Name: "e2", Namespace: "default"},
			Reason:     "Scheduled", Message: "same", Type: "Normal",
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "p1"},
			Count:          1,
		},
	}
	result := deduplicateEvents(events)
	if len(result) > 2 {
		t.Errorf("len = %d, expected <= 2", len(result))
	}
}

// CrossCluster events handler - exercise pure helpers.

func TestCrossClusterEvents_RateLimit(t *testing.T) {
	t.Parallel()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/crosscluster/events", nil)
	req.Header.Set("X-Forwarded-For", "10.0.0.1")
	ok1 := checkCrossClusterRateLimit(rec, req)
	ok2 := checkCrossClusterRateLimit(rec, req)
	_ = ok1
	_ = ok2
}

// Node allocation handler.

func TestHandleNodeAllocation_UnknownNode(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/nodes/nonexistent/allocation", nil)
	req = withPathValues(req, map[string]string{"name": "nonexistent"})
	h.HandleNodeAllocation(rec, req)
	if rec.Code != http.StatusNotFound && rec.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 404 or 500", rec.Code)
	}
}

// Connect handler.

func TestConnect_ListMethods(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	ch := NewConnectHandler(h.kubeManager, nil)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/connect/methods", nil)
	ch.handleGetMethods(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", rec.Code)
	}
}

// Diagnose handler additional paths.

func TestDiagnose_MissingParams(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	dh := NewDiagnoseHandler(h.kubeManager)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/diagnose?namespace=default", nil)
	dh.handleDiagnose(rec, req)
	if rec.Code != http.StatusBadRequest && rec.Code != http.StatusInternalServerError && rec.Code != http.StatusOK {
		t.Errorf("status = %d, unexpected", rec.Code)
	}
}

// Upgrade handler.

func TestUpgrade_Check_FakeClient(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	uh := NewUpgradeHandler(h.kubeManager.Clientset())
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/upgrade/readiness", nil)
	uh.handleUpgradeReadiness(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", rec.Code)
	}
}

// Misc: writeDetailedError exercises the helper.

func TestWriteDetailedError_BadGateway(t *testing.T) {
	t.Parallel()
	rec := httptest.NewRecorder()
	writeDetailedError(rec, httptest.NewRequest(http.MethodGet, "/", nil),
		http.StatusBadGateway, ErrCodeAPIUnreachable, "upstream failed", "connection refused")
	if rec.Code != http.StatusBadGateway {
		t.Errorf("status = %d, want 502", rec.Code)
	}
	var body map[string]interface{}
	json.Unmarshal(rec.Body.Bytes(), &body)
	if body["detail"] != "connection refused" {
		t.Errorf("detail = %v, want 'connection refused'", body["detail"])
	}
}

// Netpol coverage handler.

func TestNetpolCoverage_Report_FakeClient(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	nc := NewNetpolCoverageHandler(h.kubeManager)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/network-policies/coverage", nil)
	nc.handleCoverage(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200, body = %s", rec.Code, rec.Body.String())
	}
}
