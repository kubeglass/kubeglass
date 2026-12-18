// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// A node's requests count the pods that still run there, as kubectl
// describe node's "Non-terminated Pods" and the scheduler count them: a
// Job's Succeeded or Failed pod stays on the node and reserves nothing.
func TestNodeAllocationLeavesOutFinishedPods(t *testing.T) {
	t.Parallel()
	pod := func(name string, phase corev1.PodPhase, cpu, mem string) *corev1.Pod {
		return &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop"},
			Spec: corev1.PodSpec{NodeName: "n1", Containers: []corev1.Container{{Name: "c", Resources: corev1.ResourceRequirements{
				Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse(cpu), corev1.ResourceMemory: resource.MustParse(mem)},
			}}}},
			Status: corev1.PodStatus{Phase: phase},
		}
	}
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: "n1"},
		Status: corev1.NodeStatus{Allocatable: corev1.ResourceList{
			corev1.ResourceCPU: resource.MustParse("4"), corev1.ResourceMemory: resource.MustParse("8Gi"),
		}},
	}
	h := testAPIHandler(t, node,
		pod("web", corev1.PodRunning, "100m", "64Mi"),
		pod("report-done", corev1.PodSucceeded, "500m", "256Mi"),
		pod("report-failed", corev1.PodFailed, "200m", "64Mi"),
	)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/nodes/{name}/allocation", h.HandleNodeAllocation)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/nodes/n1/allocation", nil))
	requireStatus(t, rec, http.StatusOK)
	var resp struct {
		Data NodeAllocationSummary `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	s := resp.Data
	if s.TotalCPURequests != 100 || s.TotalMemoryRequests != 64<<20 || s.PodCount != 1 || len(s.Pods) != 1 {
		t.Errorf("requests %dm, %d bytes, %d pods (%d listed); want 100m, 64Mi and the running pod only",
			s.TotalCPURequests, s.TotalMemoryRequests, s.PodCount, len(s.Pods))
	}
}

// A container without limits read "0m" and "0" in Node › Allocation, a
// limit of zero, and its pod's partial limit counted in the node's sum.
// The pod is unlimited for that resource, and the sums leave it out and
// count it apart.
func TestNodeAllocationSaysWhichPodsHaveNoLimit(t *testing.T) {
	t.Parallel()
	limited := corev1.ResourceRequirements{Limits: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("500m"), corev1.ResourceMemory: resource.MustParse("256Mi")}}
	pod := func(name string, containers ...corev1.Container) *corev1.Pod {
		return &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop"}, Spec: corev1.PodSpec{NodeName: "n1", Containers: containers}, Status: corev1.PodStatus{Phase: corev1.PodRunning}}
	}
	cpuOnly := corev1.ResourceRequirements{Limits: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("200m")}}
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "n1"}, Status: corev1.NodeStatus{Allocatable: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("4"), corev1.ResourceMemory: resource.MustParse("8Gi")}}}
	h := testAPIHandler(t, node,
		pod("web", corev1.Container{Name: "app", Resources: limited}),
		pod("chatty", corev1.Container{Name: "main", Resources: limited}, corev1.Container{Name: "helper"}),
		pod("worker", corev1.Container{Name: "app", Resources: cpuOnly}),
	)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/nodes/{name}/allocation", h.HandleNodeAllocation)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/nodes/n1/allocation", nil))
	requireStatus(t, rec, http.StatusOK)
	var resp struct {
		Data NodeAllocationSummary `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	s := resp.Data
	byName := map[string]NodeAllocationPod{}
	for _, p := range s.Pods {
		byName[p.Name] = p
	}
	if p := byName["web"]; p.CPUUnlimited || p.MemoryUnlimited {
		t.Errorf("web: %+v, want limited", p)
	}
	if p := byName["chatty"]; !p.CPUUnlimited || !p.MemoryUnlimited {
		t.Errorf("chatty: %+v, want unlimited for both", p)
	}
	if p := byName["worker"]; p.CPUUnlimited || !p.MemoryUnlimited {
		t.Errorf("worker: %+v, want a CPU limit and no memory limit", p)
	}
	if s.TotalCPULimits != 700 || s.TotalMemoryLimits != 256<<20 || s.UnlimitedCPUPods != 1 || s.UnlimitedMemoryPods != 2 {
		t.Errorf("limits %dm and %d bytes, %d and %d pods without; want 700m (web, worker), 256Mi (web), 1 and 2",
			s.TotalCPULimits, s.TotalMemoryLimits, s.UnlimitedCPUPods, s.UnlimitedMemoryPods)
	}
}
