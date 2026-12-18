// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package status

import (
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
)

// A pod short of ready counts from when it stopped being ready: a pod that
// ran for days and whose readiness probe began failing a minute ago is a
// minute into it, not days. One that was never ready counts from its
// creation. A pod being deleted or one that has finished (evicted pods
// among them) is one the ReplicaSet no longer counts.
func TestNotReadySince(t *testing.T) {
	t.Parallel()
	created := ago(72 * time.Hour)
	pod := func(phase corev1.PodPhase, conds ...corev1.PodCondition) *corev1.Pod {
		return &corev1.Pod{ObjectMeta: metav1.ObjectMeta{CreationTimestamp: created}, Status: corev1.PodStatus{Phase: phase, Conditions: conds}}
	}
	turned := ago(time.Minute)
	deleting := pod(corev1.PodRunning, corev1.PodCondition{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: turned})
	deleting.DeletionTimestamp = &turned
	for _, tc := range []struct {
		what string
		pod  *corev1.Pod
		want metav1.Time
		ok   bool
	}{
		{"ready", pod(corev1.PodRunning, corev1.PodCondition{Type: corev1.PodReady, Status: corev1.ConditionTrue, LastTransitionTime: created}), metav1.Time{}, false},
		{"turned unready a minute ago", pod(corev1.PodRunning, corev1.PodCondition{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: turned}), turned, true},
		{"never ready, no condition", pod(corev1.PodPending), created, true},
		{"unready, no time on it", pod(corev1.PodRunning, corev1.PodCondition{Type: corev1.PodReady, Status: corev1.ConditionFalse}), created, true},
		{"evicted", pod(corev1.PodFailed, corev1.PodCondition{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: turned}), metav1.Time{}, false},
		{"completed", pod(corev1.PodSucceeded), metav1.Time{}, false},
		{"being deleted", deleting, metav1.Time{}, false},
	} {
		at, ok := NotReadySince(tc.pod)
		if ok != tc.ok || !at.Equal(tc.want.Time) {
			t.Errorf("%s: %v %v, want %v %v", tc.what, at, ok, tc.want.Time, tc.ok)
		}
		// The same of the pod as the dynamic client returns it.
		u, err := runtime.DefaultUnstructuredConverter.ToUnstructured(tc.pod)
		if err != nil {
			t.Fatal(err)
		}
		uat, uok := NotReadySinceOf(&unstructured.Unstructured{Object: u})
		if uok != tc.ok || !uat.Equal(tc.want.Truncate(time.Second)) {
			t.Errorf("%s, unstructured: %v %v, want %v %v", tc.what, uat, uok, tc.want.Time, tc.ok)
		}
	}
}
