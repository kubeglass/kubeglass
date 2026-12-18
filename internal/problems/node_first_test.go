// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package problems

import (
	"context"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8stypes "k8s.io/apimachinery/pkg/types"
)

func notReadyNode(name string, since time.Duration) *corev1.Node {
	return &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: name, UID: k8stypes.UID("uid-" + name)},
		Spec:       corev1.NodeSpec{Taints: []corev1.Taint{{Key: "node.kubernetes.io/not-ready", Effect: corev1.TaintEffectNoSchedule}}},
		Status: corev1.NodeStatus{Conditions: []corev1.NodeCondition{{
			Type: corev1.NodeReady, Status: corev1.ConditionFalse, Reason: "KubeletNotReady", LastTransitionTime: metav1.NewTime(now.Add(-since)),
		}}},
	}
}

// A node that isn't ready goes above the rows it explains, newer though
// they are, and they name it.
func TestCollectPutsANodeThatIsntReadyAboveWhatItStrands(t *testing.T) {
	t.Parallel()
	cron := &batchv1.CronJob{ObjectMeta: metav1.ObjectMeta{Name: "tick", Namespace: "shop", UID: "uid-cron"}}
	job := &batchv1.Job{ObjectMeta: metav1.ObjectMeta{Name: "tick-1", Namespace: "shop", UID: "uid-job", OwnerReferences: ownedBy("batch/v1", "CronJob", "tick", "uid-cron")}}
	stranded := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "tick-1-x", Namespace: "shop", UID: "uid-pod", OwnerReferences: ownedBy("batch/v1", "Job", "tick-1", "uid-job")},
		Status: corev1.PodStatus{Phase: corev1.PodPending, Conditions: []corev1.PodCondition{{
			Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: corev1.PodReasonUnschedulable,
			Message: "0/1 nodes are available: 1 node(s) had untolerated taint {node.kubernetes.io/not-ready: }. preemption: 0/1 nodes are available: 1 Preemption is not helpful for scheduling.", LastTransitionTime: metav1.NewTime(now.Add(-95 * time.Second)),
		}}},
	}
	rows := Collect(context.Background(), fixture(nil, notReadyNode("colima", 122*time.Second), cron, job, stranded), Options{Now: now}).Rows
	if len(rows) != 2 || rows[0].Kind != "Node" || rows[0].Name != "colima" {
		t.Fatalf("rows = %+v, want the node first", rows)
	}
	if rows[1].Name != "tick" || rows[1].NodeNotReady != "colima" {
		t.Errorf("second row = %+v, want tick naming colima", rows[1])
	}
}

// A pod that can't be scheduled for another taint, a GPU node's, isn't
// put on a node that isn't ready.
func TestCollectLeavesAPodHeldByAnotherTaintAlone(t *testing.T) {
	t.Parallel()
	gpu := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "train-1", Namespace: "ml", UID: "uid-train"},
		Status: corev1.PodStatus{Phase: corev1.PodPending, Conditions: []corev1.PodCondition{{
			Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: corev1.PodReasonUnschedulable,
			Message:            "0/3 nodes are available: 2 node(s) had untolerated taint {nvidia.com/gpu: present}, 1 node(s) didn't match Pod's node affinity/selector.",
			LastTransitionTime: metav1.NewTime(now.Add(-time.Minute)),
		}}},
	}
	rows := Collect(context.Background(), fixture(nil, notReadyNode("edge-1", time.Hour), gpu), Options{Now: now}).Rows
	if len(rows) != 2 || rows[0].Name != "train-1" || rows[0].NodeNotReady != "" {
		t.Errorf("rows = %+v, want the newer pod first, naming no node", rows)
	}
}

// The newest-first order stands for what the node doesn't explain.
func TestCollectKeepsANodeThatIsntReadyInItsPlaceOtherwise(t *testing.T) {
	t.Parallel()
	crashing := crashingPod("api-1", "api-abc", "uid-rs", time.Minute)
	crashing.Spec.NodeName = "n2"
	rows := Collect(context.Background(), fixture(nil, notReadyNode("n1", time.Hour), crashing), Options{Now: now}).Rows
	if len(rows) != 2 || rows[0].Kind == "Node" || rows[0].NodeNotReady != "" {
		t.Errorf("rows = %+v, want the newer crash first, naming no node", rows)
	}
}

// A pod on the node is stranded by it too.
func TestCollectNamesTheNodeOfAPodOnIt(t *testing.T) {
	t.Parallel()
	pod := crashingPod("db-0", "db", "uid-db", 30*time.Second)
	pod.Spec.NodeName = "n1"
	rows := Collect(context.Background(), fixture(nil, notReadyNode("n1", time.Hour), pod), Options{Now: now}).Rows
	if len(rows) != 2 || rows[0].Kind != "Node" || rows[1].NodeNotReady != "n1" {
		t.Errorf("rows = %+v, want n1 first and the pod's row naming it", rows)
	}
}
