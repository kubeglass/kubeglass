// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package problems

import (
	"context"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// One workload's crash-looping pods are one problem whatever STATUS each
// shows between restarts (CrashLoopBackOff, Error), so the row counts them
// all and Also doesn't repeat it.
func TestCollectGroupsAWorkloadsPodsByProblem(t *testing.T) {
	t.Parallel()
	rs := &appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{Name: "web-abc", Namespace: "shop", UID: "uid-rs"}}
	erroring := crashingPod("web-abc-3", "web-abc", "uid-rs", 3*time.Minute)
	erroring.Status.ContainerStatuses[0].State = corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: 1, Reason: "Error"}}
	res := Collect(context.Background(), fixture(nil, rs,
		crashingPod("web-abc-1", "web-abc", "uid-rs", 10*time.Minute),
		crashingPod("web-abc-2", "web-abc", "uid-rs", 5*time.Minute),
		erroring,
	), Options{Now: now})
	if len(res.Rows) != 1 {
		t.Fatalf("rows = %+v, want one", res.Rows)
	}
	if r := res.Rows[0]; r.Count != 3 || len(r.Also) != 0 || r.Summary.Problem != "CrashLoop" {
		t.Errorf("row count %d, also %+v, problem %s; want 3 crash-looping pods and nothing else", r.Count, r.Also, r.Summary.Problem)
	}
}
