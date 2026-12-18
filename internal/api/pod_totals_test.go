// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/metrics"
)

// The usage chart's request line is what the running containers asked
// for, as the Pods list's share takes it: not a finished init container's
// request (the scheduler's max) or the sandbox's overhead, which the usage
// doesn't hold. With them, app's 100m and 128Mi read 1250m and 1184Mi.
func TestPodTotals_RunningContainersOnly(t *testing.T) {
	t.Parallel()
	pod := corev1.Pod{Spec: corev1.PodSpec{
		InitContainers: []corev1.Container{{Name: "migrate", Resources: corev1.ResourceRequirements{Requests: res("1", "1Gi"), Limits: res("1", "1Gi")}}},
		Containers:     []corev1.Container{{Name: "app", Resources: corev1.ResourceRequirements{Requests: res("100m", "128Mi"), Limits: res("500m", "256Mi")}}},
		Overhead:       res("250m", "160Mi"),
	}}
	req, lim := podTotals(&pod)
	if *req.CPUCores != 0.1 || *req.MemoryBytes != 128<<20 {
		t.Errorf("requests %v cores, %v bytes; want app's 0.1 and 128Mi", *req.CPUCores, *req.MemoryBytes)
	}
	if *lim.CPUCores != 0.5 || *lim.MemoryBytes != 256<<20 {
		t.Errorf("limits %v cores, %v bytes; want app's 0.5 and 256Mi", *lim.CPUCores, *lim.MemoryBytes)
	}

	// A pod-level limit is the pod's, as the Pods list takes it (podLimit).
	pod.Spec.Containers[0].Resources.Limits = nil
	pod.Spec.Resources = &corev1.ResourceRequirements{Limits: res("", "512Mi")}
	_, lim = podTotals(&pod)
	if lim.CPUCores != nil || lim.MemoryBytes == nil || *lim.MemoryBytes != 512<<20 {
		t.Errorf("with a pod-level memory limit, limits %+v; want no CPU limit and 512Mi", lim)
	}
}

// A node's chart has what the scheduler reserves for the pods on it, as its
// Allocation tab and kubectl describe node count it: a running init
// container's request and the overhead too. Only a pod's chart takes its
// running containers' (metrics.RunningRequests).
func TestUsageHistoryNodeRequestsAreTheSchedulers(t *testing.T) {
	t.Parallel()
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "n1"}, Status: corev1.NodeStatus{Allocatable: res("4", "8Gi")}}
	pod := historyPod("web-1", "n1", corev1.PodRunning, nil, corev1.Container{Name: "app", Resources: corev1.ResourceRequirements{Requests: res("100m", "128Mi")}})
	pod.Spec.InitContainers = []corev1.Container{{Name: "migrate", Resources: corev1.ResourceRequirements{Requests: res("1", "1Gi")}}}
	pod.Spec.Overhead = res("250m", "160Mi")
	onNode := func(cs *fake.Clientset) {
		cs.PrependReactor("list", "pods", func(act k8stesting.Action) (bool, runtime.Object, error) {
			if fs := act.(k8stesting.ListAction).GetListRestrictions().Fields; fs == nil || fs.Empty() {
				return false, nil, nil
			}
			return true, &corev1.PodList{Items: []corev1.Pod{*pod}}, nil
		})
	}

	cs := fake.NewClientset(node, pod)
	onNode(cs)
	h := testAPIHandler(t)
	h.usageSampler = historySampler(t, nil)
	h.usageSampler.Store().AddNodes("test-context", []metrics.NodeSample{{Node: "n1", At: time.Now(), CPUCores: 1, MemoryBytes: 1 << 30}})
	got := decodeHistory(t, historyRequest(t, h, cs, "", "kind=node&name=n1&range=1h"))

	alloc := testAPIHandler(t, node, pod)
	onNode(fakeClientset(t, alloc))
	rec := httptest.NewRecorder()
	alloc.HandleNodeAllocation(rec, allocationRequest("n1"))
	requireStatus(t, rec, http.StatusOK)
	var body struct{ Data NodeAllocationSummary }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}

	if got.Requests.CPUCores == nil || got.Requests.MemoryBytes == nil {
		t.Fatalf("node chart requests %+v", got.Requests)
	}
	if cpu, mem := *got.Requests.CPUCores, *got.Requests.MemoryBytes; cpu != 1.25 || mem != 1184<<20 {
		t.Errorf("node chart requests %v cores, %v bytes; want the scheduler's 1.25 and 1184Mi", cpu, mem)
	}
	if body.Data.TotalCPURequests != 1250 || body.Data.TotalMemoryRequests != 1184<<20 {
		t.Errorf("allocation %dm, %d bytes; want 1250m and 1184Mi", body.Data.TotalCPURequests, body.Data.TotalMemoryRequests)
	}
}
