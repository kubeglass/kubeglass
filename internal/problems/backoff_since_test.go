// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package problems

import (
	"context"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"

	"github.com/kubeglass/kubeglass/internal/changes"
)

// crashLoopingSince is a pod of Deployment owner that started at start and
// crash-loops, its last crash a minute ago.
func crashLoopingSince(name string, start time.Duration) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop", UID: types.UID("uid-" + name)},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}}},
		Status: corev1.PodStatus{
			Phase:      corev1.PodRunning,
			StartTime:  &metav1.Time{Time: now.Add(-start)},
			Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: metav1.NewTime(now.Add(-time.Minute))}},
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: "app", RestartCount: 4,
				State:                corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}},
				LastTerminationState: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: 1, FinishedAt: metav1.NewTime(now.Add(-time.Minute))}},
			}},
		},
	}
}

// A crash loop that began minutes ago in a pod up for days is dated from
// the kubelet's first BackOff event about it, so it sorts as new and the
// change just before it is found; the change finder still looks only up
// to just after it began.
func TestCollectDatesACrashLoopFromItsBackOffEvent(t *testing.T) {
	api := crashLoopingSince("api", 12*24*time.Hour)
	web := crashLoopingSince("web", time.Hour)
	backOff := corev1.Event{
		ObjectMeta:     metav1.ObjectMeta{Name: "api.1", Namespace: "shop"},
		InvolvedObject: corev1.ObjectReference{Kind: "Pod", Namespace: "shop", Name: "api", UID: api.UID, FieldPath: "spec.containers{app}"},
		Reason:         "BackOff", Type: corev1.EventTypeWarning,
		FirstTimestamp: metav1.NewTime(now.Add(-6 * time.Minute)), LastTimestamp: metav1.NewTime(now.Add(-time.Minute)), Count: 5,
	}
	var asked []time.Time
	res := Collect(context.Background(), fixture(nil, api, web), Options{
		Now: now,
		Events: func(_ context.Context, namespace, reason string) ([]corev1.Event, error) {
			if reason != "BackOff" {
				t.Errorf("asked for %s events, want BackOff", reason)
			}
			return []corev1.Event{backOff}, nil
		},
		Changes: func(_ []ObjectKey, _, to time.Time, _ bool) *changes.Change {
			asked = append(asked, to)
			return nil
		},
	})

	if len(res.Rows) != 2 || res.Rows[0].Name != "api" {
		t.Fatalf("rows = %+v, want api first, its crash loop the newer", res.Rows)
	}
	if got, want := res.Rows[0].Summary.Since, now.Add(-6*time.Minute).Format(time.RFC3339); got != want {
		t.Errorf("api since %s, want %s, its first BackOff event", got, want)
	}
	for _, to := range asked {
		if to.After(now.Add(-4 * time.Minute)) {
			t.Errorf("the change finder was asked up to %s; it must stop just after the problem began, not at now", to)
		}
	}
}

// An event older than the pod is about an earlier pod of the same name.
func TestCollectDatesACrashLoopNoEarlierThanItsPod(t *testing.T) {
	web := crashLoopingSince("web", 30*time.Minute)
	old := corev1.Event{
		InvolvedObject: corev1.ObjectReference{Kind: "Pod", Namespace: "shop", Name: "web", FieldPath: "spec.containers{app}"},
		Reason:         "BackOff", FirstTimestamp: metav1.NewTime(now.Add(-3 * time.Hour)),
	}
	res := Collect(context.Background(), fixture(nil, web), Options{
		Now:    now,
		Events: func(context.Context, string, string) ([]corev1.Event, error) { return []corev1.Event{old}, nil },
	})
	if got, want := res.Rows[0].Summary.Since, now.Add(-30*time.Minute).Format(time.RFC3339); got != want {
		t.Errorf("web since %s, want the pod's start %s", got, want)
	}
}

// An image that never pulled, or an init container that fails, has been
// the problem since the pod started; on a busy node the first BackOff
// event came six minutes after the first failed pulls, and dated it then.
func TestCollectDatesAFailedStartFromThePodNotALateBackOff(t *testing.T) {
	start := now.Add(-10 * time.Minute)
	pulling := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "badimage", Namespace: "shop", UID: "uid-badimage"},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app", Image: "nginx:nope"}}},
		Status: corev1.PodStatus{
			Phase: corev1.PodPending, StartTime: &metav1.Time{Time: start},
			ContainerStatuses: []corev1.ContainerStatus{{Name: "app", State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ImagePullBackOff"}}}},
		},
	}
	initFailing := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "badinit", Namespace: "shop", UID: "uid-badinit"},
		Spec:       corev1.PodSpec{InitContainers: []corev1.Container{{Name: "wait-db"}}, Containers: []corev1.Container{{Name: "app"}}},
		Status: corev1.PodStatus{
			Phase: corev1.PodPending, StartTime: &metav1.Time{Time: start},
			InitContainerStatuses: []corev1.ContainerStatus{{
				Name: "wait-db", RestartCount: 3,
				State:                corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}},
				LastTerminationState: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: 3, FinishedAt: metav1.NewTime(now.Add(-30 * time.Second))}},
			}},
			ContainerStatuses: []corev1.ContainerStatus{{Name: "app", State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "PodInitializing"}}}},
		},
	}
	late := func(pod, container string) corev1.Event {
		return corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: pod + ".1", Namespace: "shop"},
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Namespace: "shop", Name: pod, FieldPath: "spec.containers{" + container + "}"},
			Reason:         "BackOff", Type: corev1.EventTypeWarning,
			FirstTimestamp: metav1.NewTime(now.Add(-4 * time.Minute)),
		}
	}
	initLate := late("badinit", "wait-db")
	initLate.InvolvedObject.FieldPath = "spec.initContainers{wait-db}"
	res := Collect(context.Background(), fixture(nil, pulling, initFailing), Options{
		Now: now,
		Events: func(context.Context, string, string) ([]corev1.Event, error) {
			return []corev1.Event{late("badimage", "app"), initLate}, nil
		},
	})
	if len(res.Rows) != 2 {
		t.Fatalf("rows = %+v", res.Rows)
	}
	for _, r := range res.Rows {
		if r.Summary.Since == now.Add(-4*time.Minute).Format(time.RFC3339) {
			t.Errorf("%s (%s) since %s, the late BackOff event; want no later than the pod's start %s", r.Name, r.Summary.Problem, r.Summary.Since, start.Format(time.RFC3339))
		}
	}
}
