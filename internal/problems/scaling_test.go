// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package problems

import (
	"context"
	"fmt"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/utils/ptr"
)

// scaledUp is a Deployment as the controller leaves it while a scale-up
// from available to desired starts its pods: the rollout long finished,
// its conditions as they were days ago, or, below its minimum, Available
// turned False when the scale began.
func scaledUp(desired, available int32, belowMinimumFor time.Duration) []runtime.Object {
	old := metav1.NewTime(now.Add(-5 * 24 * time.Hour))
	availableCond := appsv1.DeploymentCondition{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionTrue, Reason: "MinimumReplicasAvailable", LastUpdateTime: old, LastTransitionTime: old}
	if belowMinimumFor > 0 {
		at := metav1.NewTime(now.Add(-belowMinimumFor))
		availableCond = appsv1.DeploymentCondition{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionFalse, Reason: "MinimumReplicasUnavailable", LastUpdateTime: at, LastTransitionTime: at}
	}
	return []runtime.Object{
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: "uid-web", Generation: 4},
			Spec:       appsv1.DeploymentSpec{Replicas: ptr.To(desired)},
			Status: appsv1.DeploymentStatus{
				ObservedGeneration: 4, Replicas: desired, UpdatedReplicas: desired, ReadyReplicas: available, AvailableReplicas: available,
				Conditions: []appsv1.DeploymentCondition{
					availableCond,
					{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionTrue, Reason: "NewReplicaSetAvailable", LastUpdateTime: old, LastTransitionTime: old},
				},
			},
		},
		&appsv1.ReplicaSet{
			ObjectMeta: metav1.ObjectMeta{Name: "web-abc", Namespace: "shop", UID: "uid-rs", OwnerReferences: ownedBy("apps/v1", "Deployment", "web", "uid-web")},
			Spec:       appsv1.ReplicaSetSpec{Replicas: ptr.To(desired)},
			Status:     appsv1.ReplicaSetStatus{Replicas: desired, ReadyReplicas: available, AvailableReplicas: available},
		},
	}
}

func readyPod(i int) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("web-abc-%d", i), Namespace: "shop", UID: types.UID(fmt.Sprintf("uid-ready-%d", i)), CreationTimestamp: metav1.NewTime(now.Add(-5 * 24 * time.Hour)), OwnerReferences: ownedBy("apps/v1", "ReplicaSet", "web-abc", "uid-rs")},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}}},
		Status: corev1.PodStatus{
			Phase:             corev1.PodRunning,
			Conditions:        []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionTrue}},
			ContainerStatuses: []corev1.ContainerStatus{{Name: "app", Ready: true, State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}},
		},
	}
}

func startingPod(i int, age time.Duration) *corev1.Pod {
	at := metav1.NewTime(now.Add(-age))
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("web-abc-new%d", i), Namespace: "shop", UID: types.UID(fmt.Sprintf("uid-new-%d", i)), CreationTimestamp: at, OwnerReferences: ownedBy("apps/v1", "ReplicaSet", "web-abc", "uid-rs")},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}}},
		Status: corev1.PodStatus{
			Phase:             corev1.PodPending,
			Conditions:        []corev1.PodCondition{{Type: corev1.PodScheduled, Status: corev1.ConditionTrue, LastTransitionTime: at}},
			ContainerStatuses: []corev1.ContainerStatus{{Name: "app", State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ContainerCreating"}}}},
		},
	}
}

func deploymentRows(objs ...runtime.Object) []Row {
	return Collect(context.Background(), fixture(nil, objs...), Options{Now: now}).Rows
}

// A scale-up isn't an outage while its pods start; it is once they have
// started for longer than a rollout would allow, and is dated from them,
// not from the Deployment's days-old conditions.
func TestCollectScaleUp(t *testing.T) {
	t.Parallel()
	pods := func(starting time.Duration, ready int) []runtime.Object {
		var out []runtime.Object
		for i := range ready {
			out = append(out, readyPod(i))
		}
		return append(out, startingPod(0, starting))
	}

	if rows := deploymentRows(append(scaledUp(5, 4, 0), pods(20*time.Second, 4)...)...); len(rows) != 0 {
		t.Errorf("4 -> 5, the new pod 20 s old: rows %+v, want none", rows)
	}
	// Its progress deadline, 600 seconds by default, as for a rollout.
	if rows := deploymentRows(append(scaledUp(5, 4, 0), pods(5*time.Minute, 4)...)...); len(rows) != 0 {
		t.Errorf("4 -> 5, the new pod 5 min old: rows %+v, want none before the progress deadline", rows)
	}
	quick := scaledUp(5, 4, 0)
	quick[0].(*appsv1.Deployment).Spec.ProgressDeadlineSeconds = ptr.To[int32](240)
	rows := deploymentRows(append(quick, pods(5*time.Minute, 4)...)...)
	if len(rows) != 1 || rows[0].Name != "web" || rows[0].Summary.Problem != "Unavailable" || rows[0].Summary.Tone != "error" {
		t.Fatalf("4 -> 5 with a deadline of 240 s, the new pod 5 min old: rows %+v, want web Unavailable", rows)
	}
	if got, want := rows[0].Summary.Since, now.Add(-5*time.Minute).Format(time.RFC3339); got != want {
		t.Errorf("since %s, want the new pod's creation %s", got, want)
	}
	if rows := deploymentRows(append(scaledUp(10, 4, 20*time.Second), pods(20*time.Second, 4)...)...); len(rows) != 0 {
		t.Errorf("4 -> 10, below its minimum for 20 s: rows %+v, want none", rows)
	}
}
