// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package status

import (
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
)

// NotReadySince is when pod p stopped being ready, to time a Deployment's
// shortfall from: the last change of its Ready condition, or its creation
// when the condition has no time (or there is none yet). ok is false for a
// pod that is ready, has finished (evicted pods among them) or is being
// deleted, which its ReplicaSet no longer counts.
func NotReadySince(p *corev1.Pod) (time.Time, bool) {
	if p == nil || p.DeletionTimestamp != nil || p.Status.Phase == corev1.PodSucceeded || p.Status.Phase == corev1.PodFailed {
		return time.Time{}, false
	}
	at := p.CreationTimestamp.Time
	for _, c := range p.Status.Conditions {
		if c.Type != corev1.PodReady {
			continue
		}
		if c.Status == corev1.ConditionTrue {
			return time.Time{}, false
		}
		if !c.LastTransitionTime.IsZero() {
			at = c.LastTransitionTime.Time
		}
		break
	}
	return at, !at.IsZero()
}

// NotReadySinceOf is NotReadySince of obj, a pod typed or unstructured.
func NotReadySinceOf(obj runtime.Object) (time.Time, bool) {
	switch o := obj.(type) {
	case *corev1.Pod:
		return NotReadySince(o)
	case *unstructured.Unstructured:
		phase, _, _ := unstructured.NestedString(o.Object, "status", "phase")
		p := &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{CreationTimestamp: o.GetCreationTimestamp(), DeletionTimestamp: o.GetDeletionTimestamp()},
			Status:     corev1.PodStatus{Phase: corev1.PodPhase(phase)},
		}
		conds, _, _ := unstructured.NestedSlice(o.Object, "status", "conditions")
		for _, raw := range conds {
			c, ok := raw.(map[string]any)
			if !ok || c["type"] != string(corev1.PodReady) {
				continue
			}
			cond := corev1.PodCondition{Type: corev1.PodReady}
			if s, ok := c["status"].(string); ok {
				cond.Status = corev1.ConditionStatus(s)
			}
			if s, ok := c["lastTransitionTime"].(string); ok {
				if t, err := time.Parse(time.RFC3339, s); err == nil {
					cond.LastTransitionTime = metav1.NewTime(t)
				}
			}
			p.Status.Conditions = append(p.Status.Conditions, cond)
		}
		return NotReadySince(p)
	}
	return time.Time{}, false
}
