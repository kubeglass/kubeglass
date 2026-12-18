// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"testing"

	corev1 "k8s.io/api/core/v1"
)

// A container the runtime can't create or start (RuntimeError on
// Problems) is a container in trouble in the fleet's counts too.
func TestCountPod_RuntimeErrorsAreWarnings(t *testing.T) {
	t.Parallel()
	for _, reason := range []string{"CreateContainerError", "RunContainerError"} {
		var result ClusterHealth
		countPod(&result, &corev1.Pod{Status: corev1.PodStatus{Phase: corev1.PodPending, ContainerStatuses: []corev1.ContainerStatus{
			{Name: "app", State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: reason}}},
		}}})
		if result.PodCount != 1 || result.WarningCount != 1 {
			t.Errorf("%s: %d pods, %d warnings; want the pod counted as a warning", reason, result.PodCount, result.WarningCount)
		}
	}
}
