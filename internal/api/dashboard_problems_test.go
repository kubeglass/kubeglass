// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/kubeglass/kubeglass/internal/podstatus"
)

// The dashboard said "All nodes and pods are healthy" while pods failed to
// pull images or couldn't be scheduled, because only CrashLoopBackOff was
// counted. Every pod problem counts now.
func TestDashboardSummary_CountsEveryPodProblem(t *testing.T) {
	t.Parallel()
	waiting := func(name, reason string) *corev1.Pod {
		return &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop"},
			Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "c"}}},
			Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{
				{Name: "c", State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: reason}}},
			}},
		}
	}
	healthy := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "ok", Namespace: "shop"},
		Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{
			{Name: "c", Ready: true, State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}},
		}},
	}
	unschedulable := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "big", Namespace: "shop"},
		Status: corev1.PodStatus{Phase: corev1.PodPending, Conditions: []corev1.PodCondition{
			{Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: corev1.PodReasonUnschedulable},
		}},
	}
	_, router := testAPIRouter(t, healthy, unschedulable, waiting("crash", "CrashLoopBackOff"), waiting("pull", "ImagePullBackOff"))

	rec := apiGet(t, router, "/api/v1/dashboard/summary")
	requireStatus(t, rec, http.StatusOK)
	var resp struct {
		Data DashboardSummary `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	p := resp.Data.Pods
	if p.NeedAttention != 3 || p.CrashLooping != 1 ||
		p.Problems[podstatus.ImagePull] != 1 || p.Problems[podstatus.Unschedulable] != 1 {
		t.Errorf("pods = %+v, want 3 needing attention: one each of CrashLoop, ImagePull and Unschedulable", p)
	}
}

// A finished Job's pod is neither running nor down: the Overview said
// "Every pod is running" next to "42 of 43 running". It is counted apart.
func TestDashboardSummary_CountsFinishedPods(t *testing.T) {
	t.Parallel()
	pod := func(name string, phase corev1.PodPhase) *corev1.Pod {
		return &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop"}, Status: corev1.PodStatus{Phase: phase}}
	}
	_, router := testAPIRouter(t, pod("web", corev1.PodRunning), pod("job", corev1.PodSucceeded), pod("bad", corev1.PodFailed))

	rec := apiGet(t, router, "/api/v1/dashboard/summary")
	requireStatus(t, rec, http.StatusOK)
	var resp struct {
		Data DashboardSummary `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if p := resp.Data.Pods; p.Total != 3 || p.Running != 1 || p.Succeeded != 1 || p.Failed != 1 {
		t.Errorf("pods = %+v, want 3: 1 running, 1 succeeded, 1 failed", p)
	}
}
