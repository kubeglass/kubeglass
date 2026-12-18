// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package status

import (
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"
)

// A Deployment short of replicas above its minimum after its rollout (a
// scale-up whose pods don't all become ready) is progressing for its
// progress deadline, from its pods that aren't ready, and then an error:
// it read Progressing for as long as it stayed short.
func TestDeployment_ShortOfReplicasPastItsProgressDeadline(t *testing.T) {
	short := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Generation: 3, Namespace: "shop", Name: "web"},
		Spec:       appsv1.DeploymentSpec{Replicas: ptr.To[int32](10)},
		Status: appsv1.DeploymentStatus{
			ObservedGeneration: 3, Replicas: 10, UpdatedReplicas: 10, ReadyReplicas: 8, AvailableReplicas: 8,
			Conditions: []appsv1.DeploymentCondition{
				{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionTrue, LastTransitionTime: ago(7 * 24 * time.Hour)},
				{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionTrue, Reason: "NewReplicaSetAvailable", LastUpdateTime: ago(7 * 24 * time.Hour)},
			},
		},
	}
	notReady := func(oldest, newest time.Duration) Env {
		return Env{NotReadyPods: func(d *appsv1.Deployment) (time.Time, time.Time, bool) {
			if d.Name != "web" {
				t.Errorf("asked for the pods of %s", d.Name)
			}
			return now.Add(-oldest), now.Add(-newest), true
		}}
	}
	since := func(d time.Duration) string { return now.Add(-d).UTC().Format(time.RFC3339) }

	s := OfIn(short, now, notReady(5*time.Minute, 4*time.Minute))
	want(t, s, ToneProgress, "Progressing", "")
	if s.Since != since(5*time.Minute) {
		t.Errorf("since = %q, want the oldest pod that isn't ready", s.Since)
	}

	// Past the default deadline of 600 seconds, from the newest pod that
	// isn't ready: the scale-up's pods have had their time.
	s = OfIn(short, now, notReady(time.Hour, 11*time.Minute))
	want(t, s, ToneError, "Degraded", Unavailable)
	if s.Since != since(time.Hour) {
		t.Errorf("since = %q, want the oldest pod that isn't ready", s.Since)
	}

	// The Deployment's own deadline.
	short.Spec.ProgressDeadlineSeconds = ptr.To[int32](120)
	want(t, OfIn(short, now, notReady(3*time.Minute, 3*time.Minute)), ToneError, "Degraded", Unavailable)

	// Without its pods (or none that isn't ready) it can't be told since
	// when, nor that it is under way: short of replicas, in the progress
	// tone.
	want(t, Of(short, now), ToneProgress, "ShortOfReplicas", "")
	none := Env{NotReadyPods: func(*appsv1.Deployment) (time.Time, time.Time, bool) { return time.Time{}, time.Time{}, false }}
	want(t, OfIn(short, now, none), ToneProgress, "ShortOfReplicas", "")
}

// ChangesAt says when a Deployment's summary changes with time alone, for
// the watch to send it again then: nothing in the object changes when its
// progress deadline passes.
func TestChangesAt(t *testing.T) {
	short := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Generation: 3, Namespace: "shop", Name: "web"},
		Spec:       appsv1.DeploymentSpec{Replicas: ptr.To[int32](10)},
		Status: appsv1.DeploymentStatus{
			ObservedGeneration: 3, Replicas: 10, UpdatedReplicas: 10, ReadyReplicas: 8, AvailableReplicas: 8,
			Conditions: []appsv1.DeploymentCondition{
				{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionTrue, LastTransitionTime: ago(7 * 24 * time.Hour)},
				{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionTrue, Reason: "NewReplicaSetAvailable", LastUpdateTime: ago(7 * 24 * time.Hour)},
			},
		},
	}
	pods := Env{NotReadyPods: func(*appsv1.Deployment) (time.Time, time.Time, bool) {
		return now.Add(-5 * time.Minute), now.Add(-4 * time.Minute), true
	}}
	if at, want := ChangesAt(short, now, pods), now.Add(-4*time.Minute+600*time.Second); !at.Equal(want) {
		t.Errorf("short, its last pod unready for 4 min: %v, want %v, at its deadline", at, want)
	}
	if at := ChangesAt(short, now.Add(time.Hour), pods); !at.IsZero() {
		t.Errorf("past its deadline: %v, want none", at)
	}
	// TurnedAt says when it did, once it has.
	if at, want := TurnedAt(short, now.Add(time.Hour), pods), now.Add(-4*time.Minute+600*time.Second); !at.Equal(want) {
		t.Errorf("TurnedAt past its deadline: %v, want %v", at, want)
	}
	if at := TurnedAt(short, now, pods); !at.IsZero() {
		t.Errorf("TurnedAt before its deadline: %v, want none", at)
	}
	if at := ChangesAt(short, now, Env{}); !at.IsZero() {
		t.Errorf("without its pods: %v, want none", at)
	}
	below := short.DeepCopy()
	below.Status.Conditions[0] = appsv1.DeploymentCondition{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionFalse, LastTransitionTime: ago(time.Minute)}
	if at, want := ChangesAt(below, now, Env{}), now.Add(-time.Minute+UnavailableAfter); !at.Equal(want) {
		t.Errorf("below its minimum for a minute: %v, want %v", at, want)
	}
	full := short.DeepCopy()
	full.Status.ReadyReplicas, full.Status.AvailableReplicas = 10, 10
	if at := ChangesAt(full, now, pods); !at.IsZero() {
		t.Errorf("available: %v, want none", at)
	}
}
