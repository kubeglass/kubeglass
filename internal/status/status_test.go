// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package status

import (
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/utils/ptr"
)

var now = time.Date(2026, 10, 4, 12, 0, 0, 0, time.UTC)

func ago(d time.Duration) metav1.Time { return metav1.NewTime(now.Add(-d)) }

func agoPtr(d time.Duration) *metav1.Time { t := ago(d); return &t }

func want(t *testing.T, got Summary, tone, state, problem string) {
	t.Helper()
	if got.Tone != tone || got.State != state || got.Problem != problem {
		t.Errorf("got tone=%q state=%q problem=%q, want %q %q %q (%+v)", got.Tone, got.State, got.Problem, tone, state, problem, got)
	}
}

func TestPods(t *testing.T) {
	running := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{CreationTimestamp: ago(time.Hour)},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}}},
		Status: corev1.PodStatus{
			Phase:             corev1.PodRunning,
			Conditions:        []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionTrue, LastTransitionTime: ago(time.Hour)}},
			ContainerStatuses: []corev1.ContainerStatus{{Name: "app", Ready: true, RestartCount: 2, State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}},
		},
	}
	s := Of(running, now)
	want(t, s, ToneOK, "Running", "")
	if s.Ready != "1/1" || s.Restarts != 2 || s.Since != ago(time.Hour).UTC().Format(time.RFC3339) {
		t.Errorf("running pod = %+v", s)
	}

	crashing := running.DeepCopy()
	crashing.Status.Conditions[0] = corev1.PodCondition{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: ago(10 * time.Minute)}
	crashing.Status.ContainerStatuses[0] = corev1.ContainerStatus{
		Name: "app", RestartCount: 7,
		State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff", Message: "back-off 5m0s"}},
	}
	s = Of(crashing, now)
	want(t, s, ToneError, "CrashLoopBackOff", "CrashLoop")
	if s.Container != "app" || s.Message != "back-off 5m0s" || s.Since != ago(10*time.Minute).UTC().Format(time.RFC3339) {
		t.Errorf("crashing pod = %+v", s)
	}

	pending := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{CreationTimestamp: ago(time.Minute)}, Status: corev1.PodStatus{Phase: corev1.PodPending}}
	want(t, Of(pending, now), ToneProgress, "Pending", "")

	done := &corev1.Pod{Status: corev1.PodStatus{Phase: corev1.PodSucceeded}}
	want(t, Of(done, now), ToneNeutral, "Succeeded", "")

	// A finished pod being deleted keeps the tone of how it finished, and
	// one a finalizer holds says which.
	deleted := done.DeepCopy()
	deleted.DeletionTimestamp, deleted.Finalizers = agoPtr(time.Minute), []string{"example.com/hold"}
	want(t, Of(deleted, now), ToneNeutral, "Succeeded", "")
	failed := deleted.DeepCopy()
	failed.Status.Phase = corev1.PodFailed
	want(t, Of(failed, now), ToneError, "Failed", "Failed")
	deleted.DeletionTimestamp = agoPtr(time.Hour)
	if s := Of(deleted, now); s.Problem != "StuckDeleting" || s.Message != "Finalizers: example.com/hold" {
		t.Errorf("finished pod a finalizer holds = %+v, want StuckDeleting naming the finalizer", s)
	}
	// It names only finalizers that may hold it for good, as its page's header does: a Job's job-tracking
	// on a pod stuck for its node isn't the cause.
	deleted.Finalizers = []string{"batch.kubernetes.io/job-tracking", "example.com/hold"}
	if s := Of(deleted, now); s.Problem != "StuckDeleting" || s.Message != "Finalizers: example.com/hold" {
		t.Errorf("stuck pod = %+v, want only the holding finalizer named", s)
	}
	deleted.Finalizers = []string{"batch.kubernetes.io/job-tracking"}
	if s := Of(deleted, now); s.Problem != "StuckDeleting" || s.Message != "" {
		t.Errorf("stuck pod = %+v, want no finalizer named", s)
	}

	// A pod's deletionTimestamp is already the end of its grace period: it is stuck 5 minutes after
	// that, not after the grace period again.
	graceful := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{DeletionTimestamp: agoPtr(6 * time.Minute), DeletionGracePeriodSeconds: ptr.To(int64(600))},
		Status:     corev1.PodStatus{Phase: corev1.PodRunning},
	}
	want(t, Of(graceful, now), ToneWarn, "Terminating", "StuckDeleting")
	graceful.DeletionTimestamp = agoPtr(4 * time.Minute)
	if s := Of(graceful, now); s.Problem != "" {
		t.Errorf("pod 4 minutes past its grace = %+v, want no problem yet", s)
	}
}

func TestDeployments(t *testing.T) {
	base := func() *appsv1.Deployment {
		return &appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Generation: 3},
			Spec:       appsv1.DeploymentSpec{Replicas: ptr.To[int32](3)},
			Status: appsv1.DeploymentStatus{
				ObservedGeneration: 3, Replicas: 3, UpdatedReplicas: 3, ReadyReplicas: 3, AvailableReplicas: 3,
				Conditions: []appsv1.DeploymentCondition{
					{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionTrue, LastTransitionTime: ago(time.Hour), LastUpdateTime: ago(time.Hour)},
					{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionTrue, Reason: "NewReplicaSetAvailable", LastUpdateTime: ago(time.Hour)},
				},
			},
		}
	}
	s := Of(base(), now)
	want(t, s, ToneOK, "Available", "")
	if s.Ready != "3/3" {
		t.Errorf("ready = %q", s.Ready)
	}

	rolling := base()
	rolling.Status.UpdatedReplicas = 1
	want(t, Of(rolling, now), ToneProgress, "Progressing", "")

	stuck := base()
	stuck.Status.Conditions[1] = appsv1.DeploymentCondition{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionFalse, Reason: "ProgressDeadlineExceeded", Message: "deadline", LastTransitionTime: ago(time.Hour)}
	want(t, Of(stuck, now), ToneWarn, "Degraded", RolloutStuck)
	stuck.Status.Conditions[0] = appsv1.DeploymentCondition{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionFalse}
	want(t, Of(stuck, now), ToneError, "Degraded", RolloutStuck)

	// Short of replicas above the minimum after the rollout, as while a
	// scale-up's pods start: a scale changes none of the conditions, so
	// they can't say since when, however old they are. Without the pods it
	// is short of replicas; Problems tells from them (problems.Collect).
	short := base()
	short.Status.ReadyReplicas, short.Status.AvailableReplicas = 2, 2
	want(t, Of(short, now), ToneProgress, "ShortOfReplicas", "")
	short.Status.Conditions[0].LastUpdateTime = ago(5 * 24 * time.Hour)
	short.Status.Conditions[1].LastUpdateTime = ago(5 * 24 * time.Hour)
	want(t, Of(short, now), ToneProgress, "ShortOfReplicas", "")
	if !ShortOfReplicas(short) || ShortOfReplicas(base()) || ShortOfReplicas(rolling) {
		t.Error("ShortOfReplicas should hold for the shortfall after the rollout only")
	}

	failing := base()
	failing.Status.Conditions = append(failing.Status.Conditions, appsv1.DeploymentCondition{Type: appsv1.DeploymentReplicaFailure, Status: corev1.ConditionTrue, Message: "exceeded quota"})
	s = Of(failing, now)
	want(t, s, ToneError, "Degraded", ReplicaFailure)
	if s.Message != "exceeded quota" {
		t.Errorf("message = %q", s.Message)
	}

	// Below the minimum: since Available turned False, which a scale-up to
	// many more replicas does at once too.
	down := base()
	down.Status.ReadyReplicas, down.Status.AvailableReplicas = 0, 0
	down.Status.Conditions[0] = appsv1.DeploymentCondition{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionFalse, Reason: "MinimumReplicasUnavailable", Message: "Deployment does not have minimum availability.", LastTransitionTime: ago(5 * time.Second)}
	want(t, Of(down, now), ToneProgress, "Progressing", "")
	down.Status.Conditions[0].LastTransitionTime = ago(5 * time.Minute)
	want(t, Of(down, now), ToneError, "Degraded", Unavailable)

	fresh := base()
	fresh.Status.ReadyReplicas, fresh.Status.AvailableReplicas = 0, 0
	fresh.Status.Conditions[0].Status = corev1.ConditionFalse
	fresh.Status.Conditions[1] = appsv1.DeploymentCondition{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionTrue, Reason: "ReplicaSetUpdated"}
	want(t, Of(fresh, now), ToneProgress, "Progressing", "")

	zero := base()
	zero.Spec.Replicas = ptr.To[int32](0)
	zero.Status = appsv1.DeploymentStatus{ObservedGeneration: 3}
	want(t, Of(zero, now), ToneNeutral, "ScaledDown", "")
}

func TestOtherWorkloads(t *testing.T) {
	ss := &appsv1.StatefulSet{
		Spec:   appsv1.StatefulSetSpec{Replicas: ptr.To[int32](2)},
		Status: appsv1.StatefulSetStatus{Replicas: 2, ReadyReplicas: 1, CurrentRevision: "a", UpdateRevision: "a"},
	}
	want(t, Of(ss, now), ToneWarn, "Degraded", "")
	ss.Status.UpdateRevision = "b"
	want(t, Of(ss, now), ToneProgress, "Progressing", "")

	ds := &appsv1.DaemonSet{Status: appsv1.DaemonSetStatus{DesiredNumberScheduled: 3, NumberReady: 3, UpdatedNumberScheduled: 3}}
	want(t, Of(ds, now), ToneOK, "Available", "")

	rs := &appsv1.ReplicaSet{Spec: appsv1.ReplicaSetSpec{Replicas: ptr.To[int32](0)}}
	want(t, Of(rs, now), ToneNeutral, "ScaledDown", "")

	failed := &batchv1.Job{Status: batchv1.JobStatus{Conditions: []batchv1.JobCondition{{Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Message: "BackoffLimitExceeded"}}}}
	want(t, Of(failed, now), ToneError, "Failed", JobFailed)
	complete := &batchv1.Job{Status: batchv1.JobStatus{Succeeded: 1, Conditions: []batchv1.JobCondition{{Type: batchv1.JobComplete, Status: corev1.ConditionTrue}}}}
	s := Of(complete, now)
	want(t, s, ToneOK, "Complete", "")
	if s.Ready != "1/1" {
		t.Errorf("job ready = %q", s.Ready)
	}

	cron := &batchv1.CronJob{Status: batchv1.CronJobStatus{LastScheduleTime: agoPtr(time.Hour), LastSuccessfulTime: agoPtr(2 * time.Hour)}}
	want(t, Of(cron, now), ToneError, "Active", CronJobFailing)
	cron.Status.LastSuccessfulTime = agoPtr(50 * time.Minute)
	want(t, Of(cron, now), ToneOK, "Active", "")
	cron.Spec.Suspend = ptr.To(true)
	want(t, Of(cron, now), ToneNeutral, "Suspended", "")
}

func TestNodesAndVolumes(t *testing.T) {
	n := &corev1.Node{Status: corev1.NodeStatus{Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: corev1.ConditionTrue}}}}
	want(t, Of(n, now), ToneOK, "Ready", "")
	n.Spec.Unschedulable = true
	want(t, Of(n, now), ToneWarn, "Cordoned", "")
	n.Status.Conditions = append(n.Status.Conditions, corev1.NodeCondition{Type: corev1.NodeDiskPressure, Status: corev1.ConditionTrue, Message: "disk"})
	want(t, Of(n, now), ToneWarn, "Ready", NodePressure)
	n.Status.Conditions[0].Status = corev1.ConditionUnknown
	want(t, Of(n, now), ToneError, "NotReady", NodeNotReady)

	claim := &corev1.PersistentVolumeClaim{ObjectMeta: metav1.ObjectMeta{CreationTimestamp: ago(10 * time.Second)}, Status: corev1.PersistentVolumeClaimStatus{Phase: corev1.ClaimPending}}
	want(t, Of(claim, now), ToneProgress, "Pending", "")
	claim.CreationTimestamp = ago(5 * time.Minute)
	want(t, Of(claim, now), ToneError, "Pending", PVCPending)

	// A claim of a class that binds when its first pod is scheduled waits
	// for that pod, and nothing is wrong with it; once the scheduler has
	// picked a node, or under a class that binds at once, or one that
	// doesn't exist, Pending for a while is.
	classes := Env{WaitsForConsumer: func(class string) (bool, bool) {
		switch class {
		case "local-path":
			return true, true
		case "gp3":
			return false, true
		}
		return false, false
	}}
	waiting := claim.DeepCopy()
	waiting.Spec.StorageClassName = ptr.To("local-path")
	want(t, OfIn(waiting, now, classes), ToneNeutral, "Pending", "")
	picked := waiting.DeepCopy()
	picked.Annotations = map[string]string{"volume.kubernetes.io/selected-node": "n1"}
	want(t, OfIn(picked, now, classes), ToneError, "Pending", PVCPending)
	for _, class := range []string{"gp3", "gone"} {
		other := waiting.DeepCopy()
		other.Spec.StorageClassName = ptr.To(class)
		want(t, OfIn(other, now, classes), ToneError, "Pending", PVCPending)
	}
	// Without the classes, as for a user who may not list them, the claim
	// alone can't tell.
	want(t, Of(waiting, now), ToneError, "Pending", PVCPending)

	vol := &corev1.PersistentVolume{Status: corev1.PersistentVolumeStatus{Phase: corev1.VolumeFailed, Message: "recycler failed"}}
	want(t, Of(vol, now), ToneError, "Failed", PVFailed)
}

func TestPoliciesAndNamespaces(t *testing.T) {
	h := &autoscalingv2.HorizontalPodAutoscaler{Status: autoscalingv2.HorizontalPodAutoscalerStatus{Conditions: []autoscalingv2.HorizontalPodAutoscalerCondition{
		{Type: autoscalingv2.ScalingActive, Status: corev1.ConditionFalse, Reason: "FailedGetResourceMetric", Message: "missing request for cpu"},
	}}}
	want(t, Of(h, now), ToneError, "Degraded", HPAUnable)
	// At the maximum and asking for more: it can't add replicas.
	atMax := &autoscalingv2.HorizontalPodAutoscaler{Spec: autoscalingv2.HorizontalPodAutoscalerSpec{MaxReplicas: 5}, Status: autoscalingv2.HorizontalPodAutoscalerStatus{CurrentReplicas: 5, Conditions: []autoscalingv2.HorizontalPodAutoscalerCondition{
		{Type: autoscalingv2.AbleToScale, Status: corev1.ConditionTrue, Reason: "ReadyForNewScale"},
		{Type: autoscalingv2.ScalingLimited, Status: corev1.ConditionTrue, Reason: "TooManyReplicas", Message: "the desired replica count is more than the maximum replica count"},
	}}}
	limited := Of(atMax, now)
	want(t, limited, ToneWarn, "Active", HPAAtMax)
	if limited.Message != "the desired replica count is more than the maximum replica count" {
		t.Errorf("message %q", limited.Message)
	}
	// At the maximum and waiting to scale down, or asking for exactly the maximum: as it should be.
	atMax.Status.Conditions = []autoscalingv2.HorizontalPodAutoscalerCondition{
		{Type: autoscalingv2.AbleToScale, Status: corev1.ConditionTrue, Reason: "ScaleDownStabilized"},
		{Type: autoscalingv2.ScalingLimited, Status: corev1.ConditionFalse, Reason: "DesiredWithinRange"},
	}
	want(t, Of(atMax, now), ToneOK, "Active", "")
	atMax.Status.Conditions = nil
	want(t, Of(atMax, now), ToneOK, "Active", "")

	// It wants both pods healthy: no drain ever gets past it.
	never := &policyv1.PodDisruptionBudget{Status: policyv1.PodDisruptionBudgetStatus{ExpectedPods: 2, CurrentHealthy: 2, DesiredHealthy: 2}}
	want(t, Of(never, now), ToneWarn, "Active", PDBNeverAllows)
	// Two of three must be healthy and only one is: drains wait until another is ready.
	blocking := &policyv1.PodDisruptionBudget{Status: policyv1.PodDisruptionBudgetStatus{ExpectedPods: 3, CurrentHealthy: 1, DesiredHealthy: 2}}
	want(t, Of(blocking, now), ToneWarn, "Active", PDBBlocking)

	ns := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{DeletionTimestamp: agoPtr(time.Hour)}, Status: corev1.NamespaceStatus{
		Phase:      corev1.NamespaceTerminating,
		Conditions: []corev1.NamespaceCondition{{Type: corev1.NamespaceFinalizersRemaining, Status: corev1.ConditionTrue, Message: "Some content in the namespace has finalizers remaining"}},
	}}
	s := Of(ns, now)
	want(t, s, ToneError, "Terminating", NamespaceStuck)
	if s.Message == "" {
		t.Error("stuck namespace has no message")
	}
	want(t, Of(&corev1.Namespace{Status: corev1.NamespaceStatus{Phase: corev1.NamespaceActive}}, now), ToneNeutral, "Active", "")
}

func unstructuredOf(t *testing.T, obj map[string]any) *unstructured.Unstructured {
	t.Helper()
	return &unstructured.Unstructured{Object: obj}
}

func TestUnstructured(t *testing.T) {
	// A built-in kind from the dynamic client gets the typed rules.
	d := &appsv1.Deployment{
		TypeMeta: metav1.TypeMeta{APIVersion: "apps/v1", Kind: "Deployment"},
		Spec:     appsv1.DeploymentSpec{Replicas: ptr.To[int32](0)},
	}
	m, err := runtime.DefaultUnstructuredConverter.ToUnstructured(d)
	if err != nil {
		t.Fatal(err)
	}
	want(t, Of(unstructuredOf(t, m), now), ToneNeutral, "ScaledDown", "")

	cert := unstructuredOf(t, map[string]any{
		"apiVersion": "cert-manager.io/v1", "kind": "Certificate",
		"status": map[string]any{
			"conditions": []any{map[string]any{"type": "Ready", "status": "True"}},
			"notAfter":   now.Add(48 * time.Hour).Format(time.RFC3339),
		},
	})
	want(t, Of(cert, now), ToneWarn, "Ready", CertExpiring)

	// cert-manager renews at renewalTime, so a short-lived certificate
	// isn't expiring all its life; past renewalTime (and a little longer,
	// while it reissues) it is late. Without renewalTime, less than a third
	// of its life left is, at most 14 days.
	cm := func(life, left time.Duration, renewal *time.Duration) Summary {
		st := map[string]any{
			"conditions": []any{map[string]any{"type": "Ready", "status": "True"}},
			"notBefore":  now.Add(left - life).Format(time.RFC3339),
			"notAfter":   now.Add(left).Format(time.RFC3339),
		}
		if renewal != nil {
			st["renewalTime"] = now.Add(*renewal).Format(time.RFC3339)
		}
		return Of(unstructuredOf(t, map[string]any{"apiVersion": "cert-manager.io/v1", "kind": "Certificate", "status": st}), now)
	}
	in := func(d time.Duration) *time.Duration { return &d }
	want(t, cm(7*24*time.Hour, 5*24*time.Hour, in(3*24*time.Hour)), ToneOK, "Ready", "")
	want(t, cm(48*time.Hour, 30*time.Hour, in(5*time.Hour)), ToneOK, "Ready", "")
	want(t, cm(7*24*time.Hour, 2*24*time.Hour, in(-10*time.Minute)), ToneOK, "Ready", "")
	want(t, cm(7*24*time.Hour, 2*24*time.Hour, in(-2*time.Hour)), ToneWarn, "Ready", CertExpiring)
	want(t, cm(48*time.Hour, 30*time.Hour, nil), ToneOK, "Ready", "")
	want(t, cm(48*time.Hour, 15*time.Hour, nil), ToneWarn, "Ready", CertExpiring)
	want(t, cm(90*24*time.Hour, 20*24*time.Hour, nil), ToneOK, "Ready", "")
	want(t, cm(90*24*time.Hour, 10*24*time.Hour, nil), ToneWarn, "Ready", CertExpiring)

	app := unstructuredOf(t, map[string]any{
		"apiVersion": "argoproj.io/v1alpha1", "kind": "Application",
		"status": map[string]any{"health": map[string]any{"status": "Healthy"}, "sync": map[string]any{"status": "OutOfSync"}},
	})
	want(t, Of(app, now), ToneWarn, "Healthy", ArgoOutOfSync)

	crd := unstructuredOf(t, map[string]any{
		"apiVersion": "example.com/v1", "kind": "Widget",
		"status": map[string]any{"conditions": []any{
			map[string]any{"type": "Ready", "status": "True"},
			map[string]any{"type": "Synced", "status": "False", "message": "cannot reach the provider"},
		}},
	})
	s := Of(crd, now)
	want(t, s, ToneError, "NotReady", ConditionFalse)
	if s.Message != "cannot reach the provider" {
		t.Errorf("message = %q", s.Message)
	}

	plain := unstructuredOf(t, map[string]any{"apiVersion": "v1", "kind": "ConfigMap"})
	want(t, Of(plain, now), ToneNeutral, "", "")
	want(t, Of(&corev1.ConfigMap{}, now), ToneNeutral, "", "")
}

func TestPodProblemSince(t *testing.T) {
	rfc := func(d time.Duration) string { return ago(d).UTC().Format(time.RFC3339) }
	// Three days of crashing: Ready and the last termination turned 44 s ago,
	// at the latest restart.
	crashing := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{CreationTimestamp: ago(72 * time.Hour)},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}}},
		Status: corev1.PodStatus{
			Phase:      corev1.PodRunning,
			StartTime:  agoPtr(72 * time.Hour),
			Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: ago(44 * time.Second)}},
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: "app", RestartCount: 383,
				State:                corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}},
				LastTerminationState: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: 1, FinishedAt: ago(44 * time.Second)}},
			}},
		},
	}
	s := Of(crashing, now)
	want(t, s, ToneError, "CrashLoopBackOff", "CrashLoop")
	if s.Since != rfc(72*time.Hour) || s.Restarts != 383 {
		t.Errorf("crash loop since %s, restarts %d; want the pod's start %s", s.Since, s.Restarts, rfc(72*time.Hour))
	}

	// Twelve days up, then a few crashes in the last minutes: the crash
	// loop can't have begun before its restarts allow, 15 minutes each at
	// most (5 of back-off and a run under the 10 that reset it).
	late := crashing.DeepCopy()
	late.Status.StartTime = agoPtr(12 * 24 * time.Hour)
	late.Status.ContainerStatuses[0].RestartCount = 3
	late.Status.ContainerStatuses[0].LastTerminationState.Terminated.FinishedAt = ago(time.Minute)
	s = Of(late, now)
	if s.Since != rfc(46*time.Minute) {
		t.Errorf("a crash loop late in a long life since %s, want %s, the earliest its 3 restarts allow", s.Since, rfc(46*time.Minute))
	}

	pulling := crashing.DeepCopy()
	pulling.Status.StartTime = agoPtr(20 * time.Minute)
	pulling.Status.ContainerStatuses[0] = corev1.ContainerStatus{Name: "app", State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ImagePullBackOff"}}}
	s = Of(pulling, now)
	want(t, s, ToneError, "ImagePullBackOff", "ImagePull")
	if s.Since != rfc(20*time.Minute) {
		t.Errorf("image pull since %s, want %s", s.Since, rfc(20*time.Minute))
	}

	// Killed for memory 5 minutes ago and running again.
	oom := crashing.DeepCopy()
	oom.Status.Conditions[0] = corev1.PodCondition{Type: corev1.PodReady, Status: corev1.ConditionTrue, LastTransitionTime: ago(4 * time.Minute)}
	oom.Status.ContainerStatuses[0] = corev1.ContainerStatus{
		Name: "app", Ready: true, RestartCount: 1,
		State:                corev1.ContainerState{Running: &corev1.ContainerStateRunning{}},
		LastTerminationState: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "OOMKilled", ExitCode: 137, FinishedAt: ago(5 * time.Minute)}},
	}
	s = Of(oom, now)
	want(t, s, ToneError, "Running", "OOMKilled")
	if s.Since != rfc(5*time.Minute) {
		t.Errorf("OOM kill since %s, want %s", s.Since, rfc(5*time.Minute))
	}

	// Not ready for a while: since it stopped being ready.
	notReady := crashing.DeepCopy()
	notReady.Status.Conditions[0].LastTransitionTime = ago(30 * time.Minute)
	notReady.Status.ContainerStatuses[0] = corev1.ContainerStatus{Name: "app", State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}
	s = Of(notReady, now)
	want(t, s, ToneWarn, "Running", "NotReady")
	if s.Since != rfc(30*time.Minute) {
		t.Errorf("not ready since %s, want %s", s.Since, rfc(30*time.Minute))
	}
}

// An object other than a pod or a namespace that its finalizers have kept
// for a while after its delete is a problem that names them; until then,
// or with no finalizer, it is just going.
func TestDeletionHeldByFinalizers(t *testing.T) {
	held := func(ago time.Duration, finalizers ...string) metav1.ObjectMeta {
		return metav1.ObjectMeta{Name: "x", Namespace: "shop", DeletionTimestamp: agoPtr(ago), Finalizers: finalizers}
	}
	const stuck = "DeletionStuck"
	s := Of(&appsv1.Deployment{ObjectMeta: held(10*time.Minute, "example.com/hold", "example.com/other")}, now)
	want(t, s, ToneWarn, "Terminating", stuck)
	if s.Message != "Waiting for finalizers: example.com/hold, example.com/other" || s.Since != now.Add(-10*time.Minute).Format(time.RFC3339) {
		t.Errorf("message %q since %q", s.Message, s.Since)
	}
	want(t, Of(&appsv1.Deployment{ObjectMeta: held(time.Minute, "example.com/hold")}, now), ToneProgress, "Terminating", "")
	want(t, Of(&appsv1.Deployment{ObjectMeta: held(10 * time.Minute)}, now), ToneProgress, "Terminating", "")

	// Finalizers Kubernetes's own controllers remove by themselves say nothing is stuck: a claim a pod
	// mounts waits for it (problems names it), and stripping that finalizer would delete the volume under it.
	selfClearing := []string{
		"kubernetes.io/pvc-protection", "kubernetes.io/pv-protection", "foregroundDeletion", "orphan", "batch.kubernetes.io/job-tracking",
		"service.kubernetes.io/load-balancer-cleanup", "customresourcecleanup.apiextensions.k8s.io", "resource.kubernetes.io/delete-protection",
	}
	for _, f := range selfClearing {
		want(t, Of(&corev1.PersistentVolumeClaim{ObjectMeta: held(10*time.Minute, f)}, now), ToneProgress, "Terminating", "")
	}
	mixed := Of(&appsv1.Deployment{ObjectMeta: held(10*time.Minute, "foregroundDeletion", "example.com/hold")}, now)
	want(t, mixed, ToneWarn, "Terminating", stuck)
	if mixed.Message != "Waiting for finalizers: example.com/hold" {
		t.Errorf("message %q, want only the finalizer that may not clear", mixed.Message)
	}
	// A volume its claim still holds says it waits for that claim.
	pv := &corev1.PersistentVolume{ObjectMeta: held(10*time.Minute, "kubernetes.io/pv-protection"), Spec: corev1.PersistentVolumeSpec{ClaimRef: &corev1.ObjectReference{Namespace: "shop", Name: "data"}}}
	if got := Of(pv, now); got.Tone != ToneProgress || got.Message != "Waiting for its claim shop/data to go" {
		t.Errorf("pv = %+v", got)
	}
	want(t, Of(&batchv1.Job{ObjectMeta: held(10*time.Minute, "example.com/hold")}, now), ToneWarn, "Terminating", stuck)
	want(t, Of(&corev1.ConfigMap{ObjectMeta: held(10*time.Minute, "example.com/hold")}, now), ToneWarn, "Terminating", stuck)
	cr := unstructuredOf(t, map[string]any{"apiVersion": "example.com/v1", "kind": "Widget", "metadata": map[string]any{
		"name": "w", "deletionTimestamp": now.Add(-10 * time.Minute).Format(time.RFC3339), "finalizers": []any{"example.com/cleanup"},
	}})
	want(t, Of(cr, now), ToneWarn, "Terminating", stuck)
}
