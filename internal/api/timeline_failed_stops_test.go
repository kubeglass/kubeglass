// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

func stoppedState(reason string, code int32, at time.Time) corev1.ContainerState {
	return corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: reason, ExitCode: code, FinishedAt: metav1.NewTime(at)}}
}

// The timeline has every container that stopped with an error: a Job's
// that won't be restarted, an init container's and a native sidecar's,
// and none that finished their work, stopped for a deletion, or stopped
// with their pod.
func TestPodTransitionsCoverEveryFailedContainer(t *testing.T) {
	t.Parallel()
	at := time.Now().Add(-5 * time.Minute)
	sidecar := corev1.Container{Name: "proxy", RestartPolicy: ptr.To(corev1.ContainerRestartPolicyAlways)}
	pods := []*corev1.Pod{
		{ // A Job's pod killed for memory, never to restart.
			ObjectMeta: metav1.ObjectMeta{Name: "report-oom", Namespace: "shop"},
			Spec:       corev1.PodSpec{RestartPolicy: corev1.RestartPolicyNever},
			Status: corev1.PodStatus{Phase: corev1.PodFailed, ContainerStatuses: []corev1.ContainerStatus{
				{Name: "run", State: stoppedState("OOMKilled", 137, at)},
			}},
		},
		{ // A crash-looping init container.
			ObjectMeta: metav1.ObjectMeta{Name: "web-init", Namespace: "shop"},
			Status: corev1.PodStatus{Phase: corev1.PodPending, InitContainerStatuses: []corev1.ContainerStatus{
				{Name: "migrate", RestartCount: 6, State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}}, LastTerminationState: stoppedState("Error", 1, at)},
			}},
		},
		{ // A native sidecar killed for memory and restarted.
			ObjectMeta: metav1.ObjectMeta{Name: "web-proxy", Namespace: "shop"},
			Spec:       corev1.PodSpec{InitContainers: []corev1.Container{sidecar}},
			Status: corev1.PodStatus{Phase: corev1.PodRunning, InitContainerStatuses: []corev1.ContainerStatus{
				{Name: "proxy", RestartCount: 3, State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}, LastTerminationState: stoppedState("OOMKilled", 137, at)},
			}},
		},
		{ // A Job's pod that did its work.
			ObjectMeta: metav1.ObjectMeta{Name: "report-ok", Namespace: "shop"},
			Spec:       corev1.PodSpec{RestartPolicy: corev1.RestartPolicyNever, InitContainers: []corev1.Container{{Name: "fetch"}}},
			Status: corev1.PodStatus{
				Phase:                 corev1.PodSucceeded,
				InitContainerStatuses: []corev1.ContainerStatus{{Name: "fetch", State: stoppedState("Completed", 0, at)}},
				ContainerStatuses:     []corev1.ContainerStatus{{Name: "run", State: stoppedState("Completed", 0, at)}},
			},
		},
		{ // An old pod of a rollout, stopped for its deletion.
			ObjectMeta: metav1.ObjectMeta{Name: "web-old", Namespace: "shop", DeletionTimestamp: &metav1.Time{Time: at}},
			Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{
				{Name: "app", State: stoppedState("Error", 143, at)},
			}},
		},
		{ // A Job's pod whose sidecar stopped when the Job's container finished.
			ObjectMeta: metav1.ObjectMeta{Name: "report-mesh", Namespace: "shop"},
			Spec:       corev1.PodSpec{RestartPolicy: corev1.RestartPolicyNever, InitContainers: []corev1.Container{sidecar}},
			Status: corev1.PodStatus{
				Phase:                 corev1.PodSucceeded,
				InitContainerStatuses: []corev1.ContainerStatus{{Name: "proxy", State: stoppedState("Error", 143, at)}},
				ContainerStatuses:     []corev1.ContainerStatus{{Name: "run", State: stoppedState("Completed", 0, at)}},
			},
		},
	}
	cs := fake.NewClientset()
	for _, p := range pods {
		if err := cs.Tracker().Add(p); err != nil {
			t.Fatal(err)
		}
	}
	got, err := NewTimelineHandler(nil, nil).gatherPodTransitions(t.Context(), &k8s.Clients{Clientset: cs}, "shop", at.Add(-time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	have := map[string]string{}
	for _, e := range got {
		have[e.Resource.Name+"/"+e.Container] = e.Code
	}
	want := map[string]string{
		"report-oom/run":   TimelineCodeOOMKilled,
		"web-init/migrate": TimelineCodeExited,
		"web-proxy/proxy":  TimelineCodeOOMKilled,
	}
	if len(have) != len(want) {
		t.Errorf("entries = %v, want %v", have, want)
	}
	for k, code := range want {
		if have[k] != code {
			t.Errorf("%s: code %q, want %q", k, have[k], code)
		}
	}
}

// A stop held in both the container's state and its last state, as the
// kubelet leaves them while the container waits to be restarted, is one
// entry.
func TestPodTransitionsListAStopInBothStatesOnce(t *testing.T) {
	t.Parallel()
	at := time.Now().Add(-5 * time.Minute)
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "web-1", Namespace: "shop"},
		Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{
			{Name: "app", RestartCount: 2, State: stoppedState("Error", 1, at), LastTerminationState: stoppedState("Error", 1, at)},
		}},
	}
	cs := fake.NewClientset(pod)
	got, err := NewTimelineHandler(nil, nil).gatherPodTransitions(t.Context(), &k8s.Clients{Clientset: cs}, "shop", at.Add(-time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, e := range got {
		if e.Resource.Name == "web-1" && e.Container == "app" {
			n++
		}
	}
	if n != 1 {
		t.Errorf("web-1/app has %d entries, want one: %+v", n, got)
	}
}

// The kind filter applies to containers that stopped too: they are Pods'.
func TestTimelineKindFilterAppliesToStoppedContainers(t *testing.T) {
	t.Parallel()
	at := time.Now().Add(-5 * time.Minute)
	cs := fake.NewClientset(stoppedPod("web-1", "app", "Error", 1, 4, at))
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.DisableListCacheForTest(km)
	h := NewTimelineHandler(km, nil)
	clients := &k8s.Clients{Context: "kinds", User: "local-user", Clientset: cs}
	for kind, want := range map[string]int{"Deployment": 0, "pod": 1} {
		n := 0
		for _, e := range getTimeline(t, h, clients, "?namespace=shop&kind="+kind).Entries {
			if e.Source == TimelineSourcePodTransition && strings.EqualFold(e.Resource.Kind, "Pod") {
				n++
			}
		}
		if n != want {
			t.Errorf("kind=%s: %d stopped containers, want %d", kind, n, want)
		}
	}
}
