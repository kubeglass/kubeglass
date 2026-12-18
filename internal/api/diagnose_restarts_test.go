// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// A diagnosed pod's restarts counted its main containers only, where the
// pod list (kubectl get pods) counts a native sidecar's too.
func TestAnalyzePods_CountsRestartsAsThePodListDoes(t *testing.T) {
	always := corev1.ContainerRestartPolicyAlways
	started := true
	pod := corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "web-1", Namespace: "shop"},
		Spec: corev1.PodSpec{
			InitContainers: []corev1.Container{{Name: "proxy", RestartPolicy: &always}},
			Containers:     []corev1.Container{{Name: "app"}},
		},
		Status: corev1.PodStatus{
			Phase:      corev1.PodRunning,
			Conditions: []corev1.PodCondition{{Type: corev1.PodInitialized, Status: corev1.ConditionTrue}},
			InitContainerStatuses: []corev1.ContainerStatus{{
				Name: "proxy", Ready: true, Started: &started, RestartCount: 4,
				State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}},
			}},
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: "app", Ready: true, RestartCount: 1,
				State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}},
			}},
		},
	}
	report := &DiagnoseReport{}
	analyzePods(report, []corev1.Pod{pod})
	if len(report.PodStatuses) != 1 {
		t.Fatalf("got %d pod statuses, want 1", len(report.PodStatuses))
	}
	if got := report.PodStatuses[0].RestartCount; got != 5 {
		t.Errorf("RestartCount = %d, want 5, the sidecar's 4 and the app's 1", got)
	}
}
