// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package podstatus

import (
	"encoding/json"
	"os"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// The cases are shared with web/src/lib/pod-status.test.ts.
func TestOf(t *testing.T) {
	t.Parallel()
	raw, err := os.ReadFile("testdata/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Now   time.Time `json:"now"`
		Cases []struct {
			Name string     `json:"name"`
			Pod  corev1.Pod `json:"pod"`
			Want Status     `json:"want"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	for _, c := range file.Cases {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			got := Of(&c.Pod, file.Now)
			got.Message = "" // messages come straight from the pod
			if got != c.Want {
				t.Errorf("Of() = %+v, want %+v", got, c.Want)
			}
		})
	}
}

// A crash-looping container that is up between crashes still has the
// problem; one that crashed a while ago, or rarely, doesn't.
func TestCrashLoopWhileUp(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 10, 4, 12, 0, 0, 0, time.UTC)
	pod := func(restarts int32, lastExit time.Duration, code int32) *corev1.Pod {
		return &corev1.Pod{
			Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}}},
			Status: corev1.PodStatus{
				Phase: corev1.PodRunning,
				ContainerStatuses: []corev1.ContainerStatus{{
					Name: "app", Ready: true, RestartCount: restarts,
					State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}},
					LastTerminationState: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
						ExitCode: code, FinishedAt: metav1.NewTime(now.Add(-lastExit)),
					}},
				}},
			},
		}
	}
	for _, c := range []struct {
		name string
		pod  *corev1.Pod
		want Problem
	}{
		{"keeps crashing", pod(179, 2*time.Minute, 1), CrashLoop},
		{"crashed long ago", pod(179, time.Hour, 1), None},
		{"restarted twice", pod(2, time.Minute, 1), None},
		{"exited cleanly", pod(5, time.Minute, 0), None},
	} {
		if got := Of(c.pod, now); got.Problem != c.want || (c.want != None && got.Container != "app") {
			t.Errorf("%s: problem = %q in %q, want %q", c.name, got.Problem, got.Container, c.want)
		}
	}
}

func TestReady(t *testing.T) {
	t.Parallel()
	pod := func(status corev1.ConditionStatus) *corev1.Pod {
		return &corev1.Pod{Status: corev1.PodStatus{Conditions: []corev1.PodCondition{
			{Type: corev1.PodScheduled, Status: corev1.ConditionTrue},
			{Type: corev1.PodReady, Status: status},
		}}}
	}
	if !Ready(pod(corev1.ConditionTrue)) || Ready(pod(corev1.ConditionFalse)) || Ready(&corev1.Pod{}) {
		t.Error("Ready should follow the Ready condition, and be false without one")
	}
}

// Every caller that asks which pods a Service selects gets the same
// answer, an empty selector selecting nothing among them.
func TestServiceSelects(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name             string
		selector, labels map[string]string
		want             bool
	}{
		{"its labels and more", map[string]string{"app": "web"}, map[string]string{"app": "web", "tier": "frontend"}, true},
		{"another value", map[string]string{"app": "api"}, map[string]string{"app": "web"}, false},
		{"a missing label", map[string]string{"app": "web"}, map[string]string{}, false},
		{"a missing label with an empty value", map[string]string{"app": ""}, map[string]string{}, false},
		{"an empty selector", map[string]string{}, map[string]string{"app": "web"}, false},
		{"no selector", nil, nil, false},
	} {
		if got := ServiceSelects(tc.selector, tc.labels); got != tc.want {
			t.Errorf("%s: ServiceSelects = %v, want %v", tc.name, got, tc.want)
		}
	}
}
