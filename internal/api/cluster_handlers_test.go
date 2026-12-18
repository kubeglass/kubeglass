// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"

	fake "k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// Cluster info handler tests (cluster_handlers.go)

func TestHandleGetClusterInfo(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiGet(t, router, "/api/v1/cluster/info")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleGetClusterHealth(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiGet(t, router, "/api/v1/cluster/health")
	requireStatus(t, rec, http.StatusOK)

	var resp clusterHealthResponse
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("decode error: %v", err)
	}
	if !resp.Healthy {
		t.Error("expected cluster to be healthy with test config")
	}
}

// The route reports the last health check's own result next to the
// breaker, which opens only after three failures: one failed check shows
// as degraded at once, with since when.
func TestHandleGetClusterHealth_ReportsTheLastCheck(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t)
	cb := h.kubeManager.CircuitBreaker()
	get := func() map[string]any {
		t.Helper()
		rec := apiGet(t, router, "/api/v1/cluster/health")
		requireStatus(t, rec, http.StatusOK)
		var resp map[string]any
		if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
			t.Fatal(err)
		}
		return resp
	}

	before := time.Now().Add(-time.Second)
	cb.RecordFailure()
	resp := get()
	if resp["healthy"] != false || resp["status"] != "degraded" || resp["state"] != "closed" || resp["consecutiveFailures"] != float64(1) {
		t.Errorf("after one failed check: %v", resp)
	}
	first := resp["failingSince"]
	since, err := time.Parse(time.RFC3339Nano, fmt.Sprint(first))
	if err != nil || since.Before(before) {
		t.Errorf("failingSince = %v (%v)", resp["failingSince"], err)
	}
	if _, err := time.Parse(time.RFC3339Nano, fmt.Sprint(resp["lastCheck"])); err != nil {
		t.Errorf("lastCheck = %v", resp["lastCheck"])
	}

	cb.RecordFailure()
	cb.RecordFailure()
	resp = get()
	if resp["status"] != "unreachable" || resp["state"] != "open" || resp["consecutiveFailures"] != float64(3) || resp["failingSince"] != first {
		t.Errorf("after three: %v, want failing since the first", resp)
	}

	cb.RecordSuccess()
	resp = get()
	if resp["healthy"] != true || resp["status"] != "healthy" || resp["state"] != "closed" || resp["failingSince"] != nil {
		t.Errorf("after a passing check: %v", resp)
	}
}

func TestHandleListAPIResources_NilDiscovery(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t) // discovery is nil in testAPIHandler
	rec := apiGet(t, router, "/api/v1/resources")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleListAPIGroups_NilDiscovery(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiGet(t, router, "/api/v1/resources/groups")
	requireStatus(t, rec, http.StatusOK)
}

// Fleet handler tests (fleet_handlers.go)

func fleetHandler(t *testing.T, objs ...runtime.Object) (*FleetHandler, *http.ServeMux) {
	t.Helper()
	cs := fake.NewSimpleClientset(objs...)
	km := k8s.NewTestKubeManager(cs, nil)
	h := NewFleetHandler(km, nil, nil)
	router := http.NewServeMux()
	api := router
	h.RegisterRoutes(api)
	return h, router
}

func TestFleetHandleHealthSummary(t *testing.T) {
	t.Parallel()
	_, router := fleetHandler(t)
	rec := apiGet(t, router, "/api/v1/contexts/health-summary")
	requireStatus(t, rec, http.StatusOK)
}

func TestFleetHandleResourceDependencies(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "web-1", Namespace: "default"},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning},
		},
	}
	_, router := fleetHandler(t, objs...)
	rec := apiGet(t, router, "/api/v1/namespaces/default/resources/pods/web-1/dependencies")
	// Dynamic client may not be available in test, but route should be wired
	if rec.Code != http.StatusOK && rec.Code != http.StatusInternalServerError {
		t.Errorf("unexpected status %d", rec.Code)
	}
}

// Events handler tests (events.go)

func TestHandleListEvents_WithEvents(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Event{
			ObjectMeta: metav1.ObjectMeta{Name: "ev1", Namespace: "default"},
			Type:       "Normal",
			Reason:     "Scheduled",
			Message:    "Successfully assigned",
			InvolvedObject: corev1.ObjectReference{
				Kind: "Pod", Name: "nginx-1", Namespace: "default",
			},
		},
		&corev1.Event{
			ObjectMeta: metav1.ObjectMeta{Name: "ev2", Namespace: "kube-system"},
			Type:       "Warning",
			Reason:     "BackOff",
			Message:    "Back-off restarting",
			InvolvedObject: corev1.ObjectReference{
				Kind: "Pod", Name: "coredns-1", Namespace: "kube-system",
			},
		},
	}
	_, router := testAPIRouter(t, objs...)

	rec := apiGet(t, router, "/api/v1/events")
	requireStatus(t, rec, http.StatusOK)

	// Verify events are returned
	var resp map[string]interface{}
	json.NewDecoder(rec.Body).Decode(&resp)
	data, ok := resp["data"]
	if !ok {
		t.Fatal("missing data field")
	}
	events, ok := data.([]interface{})
	if !ok || len(events) == 0 {
		t.Error("expected at least one event in response")
	}
}

func TestHandleListNamespacedEvents(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Event{
			ObjectMeta: metav1.ObjectMeta{Name: "ev1", Namespace: "prod"},
			Type:       "Normal",
			Reason:     "Pulled",
			Message:    "image pulled",
		},
	}
	_, router := testAPIRouter(t, objs...)
	rec := apiGet(t, router, "/api/v1/namespaces/prod/events")
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleListNamespacedEvents_SeverityFilter(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Event{ObjectMeta: metav1.ObjectMeta{Name: "ev1", Namespace: "default"}, Type: "Normal", Reason: "Pulled"},
		&corev1.Event{ObjectMeta: metav1.ObjectMeta{Name: "ev2", Namespace: "default"}, Type: "Warning", Reason: "BackOff"},
	}
	_, router := testAPIRouter(t, objs...)
	rec := apiGet(t, router, "/api/v1/namespaces/default/events?severity=error")
	requireStatus(t, rec, http.StatusOK)
}

// Context handler tests (context.go)

func TestHandleSwitchContext_InvalidContext(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPut(t, router, "/api/v1/contexts/nonexistent-ctx/switch", "")
	// Should fail because context doesn't exist
	if rec.Code != http.StatusBadRequest && rec.Code != http.StatusNotFound && rec.Code != http.StatusInternalServerError {
		t.Errorf("unexpected status %d", rec.Code)
	}
}

// TestHandleClusterMetrics_NoProvider is already in handlers_integration_test.go

func TestHandlePodMetrics_NoProvider(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiGet(t, router, "/api/v1/metrics/namespaces/default/pods/nginx")
	if rec.Code != http.StatusOK && rec.Code != http.StatusServiceUnavailable {
		t.Errorf("unexpected status %d", rec.Code)
	}
}

// RBAC handler tests (rbac_handlers.go)

func TestHandleGetAccessMatrix(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiGet(t, router, "/api/v1/rbac/matrix/system:admin")
	if rec.Code != http.StatusOK && rec.Code != http.StatusBadRequest && rec.Code != http.StatusServiceUnavailable {
		t.Errorf("unexpected status %d", rec.Code)
	}
}

func TestHandleListRoles(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiGet(t, router, "/api/v1/rbac/roles?namespace=default")
	if rec.Code != http.StatusOK && rec.Code != http.StatusNotFound {
		t.Errorf("unexpected status %d", rec.Code)
	}
}

func TestHandleListBindings(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiGet(t, router, "/api/v1/rbac/bindings?namespace=default")
	if rec.Code != http.StatusOK && rec.Code != http.StatusNotFound {
		t.Errorf("unexpected status %d", rec.Code)
	}
}

// The old who-can route matched any group and counted resourceNames rules
// as full access; GET /api/v1/rbac/who-can-access replaces it.
func TestHandleWhoCan_OldRouteIsGone(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	requireStatus(t, apiGet(t, router, "/api/v1/rbac/who-can/get/pods?namespace=default"), http.StatusNotFound)
}

// RBAC cache tests (rbac_handlers.go)

func TestRBACCache(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)

	// Set and get
	h.setRBACCache("test-key", "test-value")
	val, ok := h.getRBACCache("test-key")
	if !ok || val != "test-value" {
		t.Errorf("expected test-value, got %v, ok=%v", val, ok)
	}

	// Generic get
	strVal, ok := rbacCacheGet[string](h, "test-key")
	if !ok || strVal != "test-value" {
		t.Errorf("rbacCacheGet = %q, ok=%v, want test-value", strVal, ok)
	}

	// Type mismatch
	_, ok = rbacCacheGet[int](h, "test-key")
	if ok {
		t.Error("expected type mismatch to return ok=false")
	}

	// Missing key
	_, ok = h.getRBACCache("missing")
	if ok {
		t.Error("expected ok=false for missing key")
	}
}

func TestEvictExpiredRBACCache(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	h.setRBACCache("fresh", "val1")
	h.setRBACCache("stale", "val2")
	h.rbacCacheMu.Lock()
	h.rbacCacheEntries["stale"].expiresAt = time.Now().Add(-time.Second)
	h.rbacCacheMu.Unlock()

	h.evictExpiredRBACCache()

	h.rbacCacheMu.Lock()
	defer h.rbacCacheMu.Unlock()
	if _, ok := h.rbacCacheEntries["stale"]; ok {
		t.Error("expired entry was not evicted")
	}
	if _, ok := h.rbacCacheEntries["fresh"]; !ok {
		t.Error("unexpired entry was evicted")
	}
}

func TestFleetHandleDiagnoseContext(t *testing.T) {
	t.Parallel()
	_, router := fleetHandler(t)
	rec := apiGet(t, router, "/api/v1/contexts/test-context/diagnose")
	// The test KubeManager may not have a working clientset for other contexts.
	// We just verify the route is wired and returns a valid HTTP response.
	if rec.Code != http.StatusOK && rec.Code != http.StatusBadRequest && rec.Code != http.StatusNotFound {
		t.Errorf("unexpected status %d", rec.Code)
	}
}
