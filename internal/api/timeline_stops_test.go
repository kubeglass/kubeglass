// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"maps"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

func stoppedPod(name, container, reason string, exitCode, restarts int32, at time.Time) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop"},
		Status: corev1.PodStatus{ContainerStatuses: []corev1.ContainerStatus{{
			Name:         container,
			RestartCount: restarts,
			LastTerminationState: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
				Reason: reason, ExitCode: exitCode, FinishedAt: metav1.NewTime(at),
			}},
		}}},
	}
}

// A container that stopped comes with a code and its values, which the UI
// words in its own language; the English stays for other clients.
func TestPodTransitionsCarryACodeAndParams(t *testing.T) {
	t.Parallel()
	at := time.Now().Add(-time.Minute)
	cs := fake.NewClientset(
		stoppedPod("api-1", "api", "Error", 1, 4, at),
		stoppedPod("api-2", "app", "OOMKilled", 137, 2, at),
		stoppedPod("api-3", "worker", "Completed", 0, 7, at),
	)
	h := NewTimelineHandler(nil, nil)
	got, err := h.gatherPodTransitions(t.Context(), &k8s.Clients{Clientset: cs}, "shop", at.Add(-time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]struct {
		code, title, detail string
		params              map[string]string
	}{
		"api-1": {TimelineCodeExited, "Container restarted", "Container api exited with code 1", map[string]string{"container": "api", "exitCode": "1"}},
		"api-2": {TimelineCodeOOMKilled, "OOMKilled", "Container app went over its memory limit and was killed (exit code 137)", map[string]string{"container": "app", "exitCode": "137"}},
		"api-3": {TimelineCodeRestarted, "Container restarted", "Container worker restarted (restart count: 7)", map[string]string{"container": "worker", "exitCode": "0", "restarts": "7"}},
	}
	if len(got) != len(want) {
		t.Fatalf("got %d entries, want %d: %+v", len(got), len(want), got)
	}
	for _, e := range got {
		w, ok := want[e.Resource.Name]
		if !ok {
			t.Fatalf("unexpected entry %+v", e)
		}
		if e.Code != w.code || e.Title != w.title || e.Detail != w.detail || !maps.Equal(e.Params, w.params) {
			t.Errorf("%s = code %q title %q detail %q params %v, want %q %q %q %v", e.Resource.Name, e.Code, e.Title, e.Detail, e.Params, w.code, w.title, w.detail, w.params)
		}
	}
}
