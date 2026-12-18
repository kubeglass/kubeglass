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
	"k8s.io/apimachinery/pkg/runtime"
	k8stypes "k8s.io/apimachinery/pkg/types"
)

func failedJob(name string, failedAgo time.Duration, owner []metav1.OwnerReference) *batchv1.Job {
	return &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop", UID: k8stypes.UID("uid-" + name), OwnerReferences: owner},
		Status: batchv1.JobStatus{Failed: 1, Conditions: []batchv1.JobCondition{{
			Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Reason: "BackoffLimitExceeded", LastTransitionTime: metav1.NewTime(now.Add(-failedAgo)),
		}}},
	}
}

func failedPodOf(job string) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: job + "-x", Namespace: "shop", UID: k8stypes.UID("uid-" + job + "-x"), OwnerReferences: ownedBy("batch/v1", "Job", job, "uid-"+job)},
		Spec:       corev1.PodSpec{RestartPolicy: corev1.RestartPolicyNever, Containers: []corev1.Container{{Name: "run"}}},
		Status: corev1.PodStatus{Phase: corev1.PodFailed, ContainerStatuses: []corev1.ContainerStatus{{
			Name: "run", State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: 1, Reason: "Error"}},
		}}},
	}
}

func rowsOf(objs ...runtime.Object) []Row {
	return Collect(context.Background(), fixture(nil, objs...), Options{Namespace: "shop", Now: now}).Rows
}

// A CronJob that has run fine since an old failure, whose failed Job its
// history limit keeps, isn't failing.
func TestCollectDropsACronJobsFailureItHasSinceRecoveredFrom(t *testing.T) {
	t.Parallel()
	cron := &batchv1.CronJob{
		ObjectMeta: metav1.ObjectMeta{Name: "nightly", Namespace: "shop", UID: "uid-cron"},
		Status:     batchv1.CronJobStatus{LastScheduleTime: &metav1.Time{Time: now.Add(-time.Hour)}, LastSuccessfulTime: &metav1.Time{Time: now.Add(-55 * time.Minute)}},
	}
	old := failedJob("nightly-old", 50*time.Hour, ownedBy("batch/v1", "CronJob", "nightly", "uid-cron"))
	if rows := rowsOf(cron, old, failedPodOf("nightly-old")); len(rows) != 0 {
		t.Errorf("rows = %+v, want none: the CronJob has succeeded since", rows)
	}

	// A failure after its last success still is.
	recent := failedJob("nightly-recent", 30*time.Minute, ownedBy("batch/v1", "CronJob", "nightly", "uid-cron"))
	rows := rowsOf(cron, recent, failedPodOf("nightly-recent"))
	if len(rows) != 1 || rows[0].Name != "nightly" || rows[0].Summary.Problem != "JobFailed" {
		t.Errorf("rows = %+v, want the CronJob with its Job's failure", rows)
	}
}

// A Job that passed on a retry keeps its failed pod while it is kept; the
// pod is history, not a problem.
func TestCollectDropsTheFailedPodsOfAJobThatCompleted(t *testing.T) {
	t.Parallel()
	for _, owner := range [][]metav1.OwnerReference{nil, ownedBy("batch/v1", "CronJob", "report", "uid-cron")} {
		job := &batchv1.Job{
			ObjectMeta: metav1.ObjectMeta{Name: "report-1", Namespace: "shop", UID: "uid-report-1", OwnerReferences: owner},
			Status: batchv1.JobStatus{Failed: 1, Succeeded: 1, Conditions: []batchv1.JobCondition{
				{Type: batchv1.JobSuccessCriteriaMet, Status: corev1.ConditionTrue},
				{Type: batchv1.JobComplete, Status: corev1.ConditionTrue, LastTransitionTime: metav1.NewTime(now.Add(-time.Hour))},
			}},
		}
		objs := []runtime.Object{job, failedPodOf("report-1")}
		if owner != nil {
			objs = append(objs, &batchv1.CronJob{ObjectMeta: metav1.ObjectMeta{Name: "report", Namespace: "shop", UID: "uid-cron"}})
		}
		if rows := rowsOf(objs...); len(rows) != 0 {
			t.Errorf("owner %v: rows = %+v, want none: the Job completed", owner, rows)
		}
	}
}
