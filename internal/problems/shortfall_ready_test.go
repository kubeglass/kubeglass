// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package problems

import (
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/utils/ptr"
)

// turnedUnready is a pod of web-abc that ran for three days and whose
// readiness began failing unreadyFor ago.
func turnedUnready(name string, unreadyFor time.Duration) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: name, Namespace: "shop", UID: types.UID("uid-" + name), CreationTimestamp: metav1.NewTime(now.Add(-72 * time.Hour)),
			OwnerReferences: ownedBy("apps/v1", "ReplicaSet", "web-abc", "uid-rs"),
		},
		Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}}},
		Status: corev1.PodStatus{
			Phase:             corev1.PodRunning,
			Conditions:        []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: metav1.NewTime(now.Add(-unreadyFor))}},
			ContainerStatuses: []corev1.ContainerStatus{{Name: "app", State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{StartedAt: metav1.NewTime(now.Add(-72 * time.Hour))}}}},
		},
	}
}

// Problems times a shortfall from when each pod stopped being ready, as the
// lists do, and leaves out the pods the ReplicaSet no longer counts: those
// being deleted and those that finished, evicted pods among them. (A pod
// unready for more than 2 minutes is a NotReady row of its own, which
// explains the Deployment; a short progress deadline shows the timing.)
func TestCollect_AShortfallIsTimedFromThePodsTurningUnready(t *testing.T) {
	t.Parallel()
	short := func(desired, available, deadline int32, pods ...runtime.Object) []runtime.Object {
		objs := scaledUp(desired, available, 0)
		if deadline > 0 {
			objs[0].(*appsv1.Deployment).Spec.ProgressDeadlineSeconds = ptr.To(deadline)
		}
		for i := range available {
			objs = append(objs, readyPod(int(i)))
		}
		return append(objs, pods...)
	}
	evicted := startingPod(0, 30*time.Minute)
	evicted.Status = corev1.PodStatus{Phase: corev1.PodFailed, Reason: "Evicted", Message: "The node was low on resource: memory."}
	deleting := turnedUnready("web-old", 70*time.Hour)
	deleting.DeletionTimestamp = &metav1.Time{Time: now.Add(-10 * time.Second)}

	for _, tc := range []struct {
		what  string
		objs  []runtime.Object
		since time.Duration // 0 for no Unavailable row
	}{
		{"a pod unready for a minute", short(10, 9, 0, turnedUnready("web-j", time.Minute)), 0},
		{"past a 30 s deadline", short(10, 9, 30, turnedUnready("web-j", time.Minute)), time.Minute},
		{"and one being deleted", short(10, 9, 30, turnedUnready("web-j", time.Minute), deleting), time.Minute},
		{"an evicted pod", short(5, 4, 0, evicted), 0},
	} {
		var row *Row
		for _, r := range deploymentRows(tc.objs...) {
			if r.Name == "web" && r.Summary.Problem == "Unavailable" {
				row = &r
			}
		}
		switch {
		case tc.since == 0 && row != nil:
			t.Errorf("%s: row %+v, want none Unavailable", tc.what, row.Summary)
		case tc.since != 0 && (row == nil || row.Summary.Since != now.Add(-tc.since).Format(time.RFC3339)):
			t.Errorf("%s: row %+v, want web Unavailable since %s", tc.what, row, now.Add(-tc.since).Format(time.RFC3339))
		}
	}
}
