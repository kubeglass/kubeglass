// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	autoscalingv1 "k8s.io/api/autoscaling/v1"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

// Dashboard summary handler tests (dashboard_handlers.go)

func dashboardObjects() []runtime.Object {
	replicas := int32(3)
	return []runtime.Object{
		&corev1.Node{
			ObjectMeta: metav1.ObjectMeta{Name: "node-1"},
			Status: corev1.NodeStatus{
				Conditions: []corev1.NodeCondition{
					{Type: corev1.NodeReady, Status: corev1.ConditionTrue},
				},
			},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "p1", Namespace: "default"},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "p2", Namespace: "default"},
			Status:     corev1.PodStatus{Phase: corev1.PodPending},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "p3", Namespace: "default"},
			Status:     corev1.PodStatus{Phase: corev1.PodFailed},
		},
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default"},
			Spec:       appsv1.DeploymentSpec{Replicas: &replicas},
			Status:     appsv1.DeploymentStatus{AvailableReplicas: 3},
		},
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "api", Namespace: "default"},
			Spec:       appsv1.DeploymentSpec{Replicas: &replicas},
			Status:     appsv1.DeploymentStatus{AvailableReplicas: 1},
		},
		&corev1.Event{
			ObjectMeta: metav1.ObjectMeta{Name: "ev1", Namespace: "default"},
			Type:       "Normal",
		},
		&corev1.Event{
			ObjectMeta: metav1.ObjectMeta{Name: "ev2", Namespace: "default"},
			Type:       "Warning",
		},
	}
}

func TestHandleGetDashboardSummary(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, dashboardObjects()...)

	rec := apiGet(t, router, "/api/v1/dashboard/summary")
	requireStatus(t, rec, http.StatusOK)

	var summary DashboardSummary
	decodeAPIResponse(t, rec, &summary)

	if summary.Nodes.Total != 1 {
		t.Errorf("nodes total = %d, want 1", summary.Nodes.Total)
	}
	if summary.Nodes.Ready != 1 {
		t.Errorf("nodes ready = %d, want 1", summary.Nodes.Ready)
	}
	if summary.Pods.Total != 3 {
		t.Errorf("pods total = %d, want 3", summary.Pods.Total)
	}
	if summary.Pods.Running != 1 {
		t.Errorf("pods running = %d, want 1", summary.Pods.Running)
	}
	if summary.Pods.Pending != 1 {
		t.Errorf("pods pending = %d, want 1", summary.Pods.Pending)
	}
	if summary.Pods.Failed != 1 {
		t.Errorf("pods failed = %d, want 1", summary.Pods.Failed)
	}
	if summary.Deployments.Total != 2 {
		t.Errorf("deployments total = %d, want 2", summary.Deployments.Total)
	}
	if summary.Deployments.Available != 1 {
		t.Errorf("deployments available = %d, want 1", summary.Deployments.Available)
	}
	if summary.Deployments.Degraded != 1 {
		t.Errorf("deployments degraded = %d, want 1", summary.Deployments.Degraded)
	}
	if summary.Events.Total != 2 {
		t.Errorf("events total = %d, want 2", summary.Events.Total)
	}
	if summary.Events.Warnings != 1 {
		t.Errorf("events warnings = %d, want 1", summary.Events.Warnings)
	}
}

func TestHandleGetDashboardSummary_Empty(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)

	rec := apiGet(t, router, "/api/v1/dashboard/summary")
	requireStatus(t, rec, http.StatusOK)

	var summary DashboardSummary
	decodeAPIResponse(t, rec, &summary)

	if summary.Nodes.Total != 0 || summary.Pods.Total != 0 {
		t.Errorf("expected zero totals for empty cluster")
	}
}

// Authorization handler tests (authz_handlers.go)

func TestHandleWhoAmI(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)

	rec := apiGet(t, router, "/api/v1/authz/whoami")
	requireStatus(t, rec, http.StatusOK)

	var resp whoamiResponse
	decodeAPIResponse(t, rec, &resp)

	// Without auth middleware, getUserFromContext returns empty user.
	if resp.AuthMode != "local" {
		t.Errorf("authMode = %q, want local", resp.AuthMode)
	}
	// Groups should never be null.
	if resp.Groups == nil {
		t.Error("groups should be non-nil empty slice")
	}
}

func TestHandleCanI_LocalUser(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)

	body := `{"checks":[{"verb":"get","resource":"pods","namespace":"default"}]}`
	rec := apiPost(t, router, "/api/v1/authz/can-i", body)
	requireStatus(t, rec, http.StatusOK)
}

func TestHandleCanI_EmptyChecks(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)

	rec := apiPost(t, router, "/api/v1/authz/can-i", `{"checks":[]}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHandleCanI_TooManyChecks(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)

	checks := make([]authzCheck, 51)
	for i := range checks {
		checks[i] = authzCheck{Verb: "get", Resource: "pods"}
	}
	body, _ := json.Marshal(authzBatchRequest{Checks: checks})
	rec := apiPost(t, router, "/api/v1/authz/can-i", string(body))
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHandleCanI_InvalidJSON(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)

	rec := apiPost(t, router, "/api/v1/authz/can-i", `not json`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestHandleCanI_MissingVerbResource(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)

	rec := apiPost(t, router, "/api/v1/authz/can-i", `{"checks":[{"verb":"","resource":"pods"}]}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestBuildRequiredBindingHint(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		check   authzCheck
		wantSub string
	}{
		{
			name:    "namespaced",
			check:   authzCheck{Verb: "delete", Resource: "pods", Namespace: "prod"},
			wantSub: "RoleBinding",
		},
		{
			name:    "cluster scoped",
			check:   authzCheck{Verb: "get", Resource: "nodes"},
			wantSub: "ClusterRoleBinding",
		},
		{
			name:    "with group",
			check:   authzCheck{Verb: "list", Resource: "deployments", Group: "apps", Namespace: "dev"},
			wantSub: "deployments.apps",
		},
		{
			name:    "with subresource",
			check:   authzCheck{Verb: "create", Resource: "pods", Subresource: "exec", Namespace: "sandbox"},
			wantSub: "pods/exec",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			hint := buildRequiredBindingHint(tt.check)
			if hint == "" {
				t.Fatal("expected non-empty hint")
			}
			if !contains(hint, tt.wantSub) {
				t.Errorf("hint %q should contain %q", hint, tt.wantSub)
			}
		})
	}
}

func TestBuildAllAllowed(t *testing.T) {
	t.Parallel()

	checks := []authzCheck{
		{Verb: "get", Resource: "pods"},
		{Verb: "delete", Resource: "deployments"},
	}
	resp := buildAllAllowed("test-user", checks)

	if resp.User != "test-user" {
		t.Errorf("user = %q, want test-user", resp.User)
	}
	if len(resp.Results) != 2 {
		t.Fatalf("results = %d, want 2", len(resp.Results))
	}
	for _, r := range resp.Results {
		if !r.Allowed {
			t.Errorf("result for %s/%s should be allowed", r.Verb, r.Resource)
		}
	}
}

func TestAuthzCacheKey(t *testing.T) {
	t.Parallel()

	checks1 := []authzCheck{{Verb: "get", Resource: "pods"}}
	checks2 := []authzCheck{{Verb: "delete", Resource: "pods"}}

	k1 := authzCacheKey("user1", checks1)
	k2 := authzCacheKey("user1", checks2)
	k3 := authzCacheKey("user2", checks1)

	if k1 == k2 {
		t.Error("different checks should produce different keys")
	}
	if k1 == k3 {
		t.Error("different users should produce different keys")
	}
}

// Events handler tests (events.go)

func TestHandleListEvents(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Event{ObjectMeta: metav1.ObjectMeta{Name: "ev1", Namespace: "default"}, Type: "Normal"},
		&corev1.Event{ObjectMeta: metav1.ObjectMeta{Name: "ev2", Namespace: "kube-system"}, Type: "Warning"},
	}
	_, router := testAPIRouter(t, objs...)

	t.Run("all events", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/events")
		requireStatus(t, rec, http.StatusOK)
	})

	t.Run("namespaced events", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/events")
		requireStatus(t, rec, http.StatusOK)
	})
}

// Context handler tests (context.go)

func TestHandleListContexts(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)

	rec := apiGet(t, router, "/api/v1/contexts")
	requireStatus(t, rec, http.StatusOK)
}

// Image handler tests (image_handlers.go)

func TestHandleImages(t *testing.T) {
	t.Parallel()
	objs := []runtime.Object{
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "p1", Namespace: "default"},
			Spec: corev1.PodSpec{
				Containers: []corev1.Container{
					{Name: "app", Image: "nginx:1.25"},
				},
			},
		},
	}
	h := testAPIHandler(t, objs...)
	router := http.NewServeMux()
	api := router
	api.HandleFunc("GET /api/v1/images", h.HandleImages)

	rec := apiGet(t, router, "/api/v1/images")
	requireStatus(t, rec, http.StatusOK)
}

// Metrics handler tests (metrics_handlers.go)

func TestHandleClusterMetrics_NoProvider(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)

	rec := apiGet(t, router, "/api/v1/metrics/cluster")
	// With nil metricsProvider, should return 503.
	if rec.Code != http.StatusServiceUnavailable && rec.Code != http.StatusOK {
		t.Fatalf("unexpected status %d; body=%s", rec.Code, rec.Body.String())
	}
}

func TestHandleListAlerts_NoProvider(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)

	rec := apiGet(t, router, "/api/v1/metrics/alerts")
	// With nil alertManager, handler should still return a valid response.
	if rec.Code != http.StatusOK && rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("unexpected status %d; body=%s", rec.Code, rec.Body.String())
	}
}

// ReplicaSet / HPA / PDB / ResourceQuota / LimitRange tests

func extendedSeedObjects() []runtime.Object {
	return []runtime.Object{
		&appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{Name: "web-abc123", Namespace: "default"}},
		&autoscalingv1.HorizontalPodAutoscaler{ObjectMeta: metav1.ObjectMeta{Name: "web-hpa", Namespace: "default"}},
		&policyv1.PodDisruptionBudget{ObjectMeta: metav1.ObjectMeta{Name: "web-pdb", Namespace: "default"}},
		&corev1.ResourceQuota{ObjectMeta: metav1.ObjectMeta{Name: "default-quota", Namespace: "default"}},
		&corev1.LimitRange{ObjectMeta: metav1.ObjectMeta{Name: "default-limits", Namespace: "default"}},
	}
}

func TestHandleListReplicaSets(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, extendedSeedObjects()...)

	t.Run("namespaced", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/replicasets")
		requireStatus(t, rec, http.StatusOK)
	})

	t.Run("all namespaces", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/replicasets")
		requireStatus(t, rec, http.StatusOK)
	})
}

func TestHandleListHPAs(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, extendedSeedObjects()...)

	t.Run("namespaced", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/horizontalpodautoscalers")
		requireStatus(t, rec, http.StatusOK)
	})

	t.Run("all namespaces", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/horizontalpodautoscalers")
		requireStatus(t, rec, http.StatusOK)
	})
}

func TestHandleListPDBs(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, extendedSeedObjects()...)

	t.Run("namespaced", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/poddisruptionbudgets")
		requireStatus(t, rec, http.StatusOK)
	})

	t.Run("all namespaces", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/poddisruptionbudgets")
		requireStatus(t, rec, http.StatusOK)
	})
}

func TestHandleListLimitRanges(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, extendedSeedObjects()...)

	t.Run("namespaced", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/namespaces/default/limitranges")
		requireStatus(t, rec, http.StatusOK)
	})

	t.Run("all namespaces", func(t *testing.T) {
		t.Parallel()
		rec := apiGet(t, router, "/api/v1/limitranges")
		requireStatus(t, rec, http.StatusOK)
	})
}

// contains checks if a string contains a substring.
func contains(s, sub string) bool {
	return len(s) >= len(sub) && (s == sub || len(s) > 0 && containsHelper(s, sub))
}

func containsHelper(s, sub string) bool {
	for i := 0; i <= len(s)-len(sub); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
