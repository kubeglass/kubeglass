// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/metrics"
)

func TestRightsizingSuggestsFromTheP95OfHistory(t *testing.T) {
	t.Parallel()
	pod := historyPod("web-1", "n1", corev1.PodRunning, nil,
		corev1.Container{Name: "app", Resources: corev1.ResourceRequirements{Requests: res("1", "1Gi"), Limits: res("2", "2Gi")}},
		corev1.Container{Name: "new", Resources: corev1.ResourceRequirements{Requests: res("1", "1Gi"), Limits: res("2", "2Gi")}},
	)
	cs := fake.NewClientset(pod)
	h := testAPIHandler(t)
	h.usageSampler = historySampler(t, nil)
	now := time.Now()
	var samples []metrics.ContainerSample
	for m := range 120 {
		cpu := 0.05
		if m%20 == 0 {
			cpu = 0.9 // a spike now and then, under the 95th percentile
		}
		samples = append(samples, metrics.ContainerSample{
			ContainerRef: metrics.ContainerRef{Namespace: "shop", Pod: "web-1", Container: "app"},
			At:           now.Add(-time.Duration(120-m) * time.Minute), CPUCores: cpu, MemoryBytes: 100 << 20,
		})
	}
	// Half an hour is too little to go by.
	for m := range 30 {
		samples = append(samples, metrics.ContainerSample{
			ContainerRef: metrics.ContainerRef{Namespace: "shop", Pod: "web-1", Container: "new"},
			At:           now.Add(-time.Duration(30-m) * time.Minute), CPUCores: 0.01, MemoryBytes: 10 << 20,
		})
	}
	for _, s := range samples {
		h.usageSampler.Store().AddContainers("test-context", []metrics.ContainerSample{s})
	}

	get := func(user string) RightsizingResponse {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/rightsizing?namespace=shop", nil)
		// Nothing answers at this address, so there is no current usage.
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: "test-context", User: user, Clientset: cs, Config: &rest.Config{Host: "http://127.0.0.1:1"}}))
		rec := httptest.NewRecorder()
		h.HandleRightsizing(rec, req)
		requireStatus(t, rec, http.StatusOK)
		var body struct{ Data RightsizingResponse }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body.Data
	}

	got := get("")
	var cpuRec *RightsizingRecommendation
	for i, r := range got.Recommendations {
		if r.ContainerName == "new" && r.UsageHours != 0 {
			t.Errorf("a container with half an hour of history should not use it: %+v", r)
		}
		if r.ContainerName == "app" && r.Category == "over-provisioned" && r.SuggestedCPUMillis > 0 {
			cpuRec = &got.Recommendations[i]
		}
	}
	if cpuRec == nil {
		t.Fatalf("no CPU suggestion for app in %+v", got.Recommendations)
	}
	if cpuRec.UsageHours < 1.9 || cpuRec.UsageHours > 2.1 || got.Summary.HistoryHours != cpuRec.UsageHours {
		t.Errorf("usage hours %v, summary %v; want about 2", cpuRec.UsageHours, got.Summary.HistoryHours)
	}
	// The p95 of mostly 50m with a 900m spike every 20 minutes is 50m.
	approx(t, "p95 cpu", cpuRec.CPUUsageCores, 0.05)
	if cpuRec.SuggestedCPUMillis != 70 {
		t.Errorf("suggested %dm, want 70m (50m and 30%% headroom, rounded up to 10m)", cpuRec.SuggestedCPUMillis)
	}
	if got.Summary.PodsAnalyzed != 1 {
		t.Errorf("pods analyzed = %d, want 1", got.Summary.PodsAnalyzed)
	}

	// A user who may not read the namespace's metrics gets no history.
	cs.PrependReactor("create", "selfsubjectaccessreviews", func(a k8stesting.Action) (bool, runtime.Object, error) {
		review := a.(k8stesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		review.Status.Allowed = review.Spec.ResourceAttributes.Group != "metrics.k8s.io"
		return true, review, nil
	})
	for _, r := range get("rightsizing-carol").Recommendations {
		if r.UsageHours != 0 {
			t.Errorf("history used without access: %+v", r)
		}
	}
}
