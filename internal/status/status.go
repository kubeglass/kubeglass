// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package status sums up any Kubernetes object in a few fields the UI can
// show without knowing the kind: a tone, a state, a ready count and, when
// something is wrong, a problem code with the cluster's own message.
//
// Pods follow internal/podstatus, so a pod's State is kubectl's STATUS and
// its problems are podstatus's. Built-in workloads, nodes, volumes,
// autoscalers, disruption budgets and namespaces have their own rules;
// cert-manager Certificates and Argo CD Applications too. Anything else
// with Ready, Available, Healthy or Synced conditions is judged by those.
package status

import (
	"fmt"
	"slices"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/kubeglass/kubeglass/internal/podstatus"
)

// Summary is what a list or a problem view shows about one object.
type Summary struct {
	// Tone is ToneOK, ToneWarn, ToneError, ToneProgress or ToneNeutral.
	Tone string `json:"tone"`
	// State is kubectl's STATUS for pods and a PascalCase code for the rest
	// (Available, Progressing, ShortOfReplicas, Degraded, ScaledDown,
	// Complete, Failed, Running, Suspended, Active, Bound, Pending, Lost,
	// Released, Ready, NotReady, Cordoned, Terminating, Unknown), or Argo's
	// health status.
	// Kinds without a health of their own have none.
	State string `json:"state"`
	// Ready is "ready/total": a pod's containers, a workload's replicas, a
	// job's completions.
	Ready string `json:"ready,omitempty"`
	// Restarts is a pod's container restarts.
	Restarts int32 `json:"restarts,omitempty"`
	// Problem is a PascalCase code, empty when the object is fine.
	Problem   string `json:"problem,omitempty"`
	Container string `json:"container,omitempty"`
	// Message is the cluster's own words: a condition, termination or
	// scheduler message.
	Message string `json:"message,omitempty"`
	// Since is when the current state or problem began (RFC 3339), if known.
	Since string `json:"since,omitempty"`
}

// Tones.
const (
	ToneOK       = "ok"       // healthy
	ToneWarn     = "warn"     // degraded, or worth a look
	ToneError    = "error"    // a problem that needs attention now
	ToneProgress = "progress" // rolling out, pending, creating or deleting
	ToneNeutral  = "neutral"  // a kind without a health of its own, or nothing to judge
)

// Problem codes beyond podstatus's.
const (
	RolloutStuck   = "RolloutStuck"   // Progressing=False with ProgressDeadlineExceeded
	Unavailable    = "Unavailable"    // fewer replicas available than desired, for a while
	ReplicaFailure = "ReplicaFailure" // the controller can't create pods (quota, admission)
	JobFailed      = "JobFailed"
	CronJobFailing = "CronJobFailing" // its last scheduled run didn't succeed
	NodeNotReady   = "NodeNotReady"
	NodePressure   = "NodePressure" // memory, disk or PID pressure
	PVCPending     = "PVCPending"
	PVCLost        = "PVCLost"
	PVFailed       = "PVFailed"
	HPAUnable      = "HPAUnable"   // AbleToScale or ScalingActive is False
	HPAAtMax       = "HPAAtMax"    // at maxReplicas while its metrics ask for more
	PDBBlocking    = "PDBBlocking" // no disruption allowed now, so drains and evictions wait
	// PDBNeverAllows is a budget that wants every pod it covers healthy
	// (minAvailable equal to the replicas), so no drain ever gets past it.
	PDBNeverAllows = "PDBNeverAllows"
	NamespaceStuck = "NamespaceStuck"
	// DeletionStuck is an object, other than a pod or a namespace, that
	// its finalizers have kept for a while after its delete.
	DeletionStuck  = "DeletionStuck"
	CertNotReady   = "CertNotReady"
	CertExpiring   = "CertExpiring"
	ConditionFalse = "ConditionFalse" // Ready, Available, Healthy or Synced is False
	ArgoDegraded   = "ArgoDegraded"
	ArgoOutOfSync  = "ArgoOutOfSync"
	// AlertFiring is a firing Alertmanager alert about the object. State is
	// the alert's name and Message its summary.
	AlertFiring = "AlertFiring"
	// NoReadyEndpoints is a Service whose pods exist but none is ready, so
	// requests to it fail.
	NoReadyEndpoints = "NoReadyEndpoints"
)

// How long a state lasts before it counts as a problem.
const (
	// UnavailableAfter is how long a Deployment may be short of available
	// replicas, after its rollout, before that is a problem.
	UnavailableAfter    = 2 * time.Minute
	pvcPendingAfter     = time.Minute
	namespaceStuckAfter = 5 * time.Minute
	// DeletionStuckAfter is how long finalizers may hold an object after
	// its delete before that is a problem.
	DeletionStuckAfter = 5 * time.Minute
	certExpiringWithin = 14 * 24 * time.Hour
)

// severePodProblems are the pod problems with ToneError; the rest are ToneWarn.
var severePodProblems = map[podstatus.Problem]bool{
	podstatus.CrashLoop: true, podstatus.ImagePull: true, podstatus.ConfigError: true, podstatus.RuntimeError: true, podstatus.OOMKilled: true,
	podstatus.Unschedulable: true, podstatus.InitFailing: true, podstatus.Failed: true,
}

// Env is what a summary needs to know about the object's cluster besides
// the object. Its fields may be nil; the rules then do without.
type Env struct {
	// WaitsForConsumer reports whether the storage class called class binds
	// its claims once a pod that uses them is scheduled (volumeBindingMode
	// WaitForFirstConsumer), and whether the class is known at all.
	WaitsForConsumer func(class string) (waits, known bool)
	// NotReadyPods says when the first and the last of a Deployment's
	// pods that aren't ready stopped being ready (NotReadySince); ok is
	// false when none isn't ready, or it can't be told. A scale changes
	// none of a Deployment's conditions, so its shortfall is timed from
	// them.
	NotReadyPods func(d *appsv1.Deployment) (oldest, newest time.Time, ok bool)
}

// Of sums up obj at time now. obj may be a typed object (as the informer
// cache holds them) or unstructured (as the dynamic client returns them).
func Of(obj runtime.Object, now time.Time) Summary {
	return OfIn(obj, now, Env{})
}

// OfIn sums up obj at time now in a cluster env describes.
func OfIn(obj runtime.Object, now time.Time, env Env) Summary {
	switch o := obj.(type) {
	case *corev1.Pod:
		return pod(o, now)
	case *appsv1.Deployment:
		return deployment(o, now, env)
	case *appsv1.StatefulSet:
		return statefulSet(o, now)
	case *appsv1.DaemonSet:
		return daemonSet(o, now)
	case *appsv1.ReplicaSet:
		return replicaSet(o, now)
	case *batchv1.Job:
		return job(o, now)
	case *batchv1.CronJob:
		return cronJob(o, now)
	case *corev1.Node:
		return node(o)
	case *corev1.PersistentVolumeClaim:
		return pvc(o, now, env)
	case *corev1.PersistentVolume:
		return pv(o, now)
	case *autoscalingv2.HorizontalPodAutoscaler:
		return hpa(o)
	case *policyv1.PodDisruptionBudget:
		return pdb(o)
	case *corev1.Namespace:
		return namespace(o, now)
	case *corev1.Service:
		return service(o, now)
	case *unstructured.Unstructured:
		return ofUnstructured(o, now, env)
	case nil:
		return Summary{Tone: ToneNeutral}
	}
	m, err := runtime.DefaultUnstructuredConverter.ToUnstructured(obj)
	if err != nil {
		return Summary{Tone: ToneNeutral}
	}
	return generic(&unstructured.Unstructured{Object: m}, now)
}

// typed returns an empty typed object for the kinds with their own rules.
func typed(gvk schema.GroupVersionKind) runtime.Object {
	switch gvk {
	case corev1.SchemeGroupVersion.WithKind("Pod"):
		return &corev1.Pod{}
	case corev1.SchemeGroupVersion.WithKind("Node"):
		return &corev1.Node{}
	case corev1.SchemeGroupVersion.WithKind("PersistentVolumeClaim"):
		return &corev1.PersistentVolumeClaim{}
	case corev1.SchemeGroupVersion.WithKind("PersistentVolume"):
		return &corev1.PersistentVolume{}
	case corev1.SchemeGroupVersion.WithKind("Namespace"):
		return &corev1.Namespace{}
	case corev1.SchemeGroupVersion.WithKind("Service"):
		return &corev1.Service{}
	case appsv1.SchemeGroupVersion.WithKind("Deployment"):
		return &appsv1.Deployment{}
	case appsv1.SchemeGroupVersion.WithKind("StatefulSet"):
		return &appsv1.StatefulSet{}
	case appsv1.SchemeGroupVersion.WithKind("DaemonSet"):
		return &appsv1.DaemonSet{}
	case appsv1.SchemeGroupVersion.WithKind("ReplicaSet"):
		return &appsv1.ReplicaSet{}
	case batchv1.SchemeGroupVersion.WithKind("Job"):
		return &batchv1.Job{}
	case batchv1.SchemeGroupVersion.WithKind("CronJob"):
		return &batchv1.CronJob{}
	case autoscalingv2.SchemeGroupVersion.WithKind("HorizontalPodAutoscaler"):
		return &autoscalingv2.HorizontalPodAutoscaler{}
	case policyv1.SchemeGroupVersion.WithKind("PodDisruptionBudget"):
		return &policyv1.PodDisruptionBudget{}
	}
	return nil
}

func ofUnstructured(u *unstructured.Unstructured, now time.Time, env Env) Summary {
	gvk := u.GroupVersionKind()
	if t := typed(gvk); t != nil {
		if err := runtime.DefaultUnstructuredConverter.FromUnstructured(u.Object, t); err == nil {
			return OfIn(t, now, env)
		}
	}
	switch {
	case gvk.Group == "cert-manager.io" && gvk.Kind == "Certificate":
		return certificate(u, now)
	case gvk.Group == "argoproj.io" && gvk.Kind == "Application":
		return argoApplication(u, now)
	}
	return generic(u, now)
}

// at formats t as RFC 3339, or "" when it's unset.
func at(t *metav1.Time) string {
	if t == nil || t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

// SelfClearingFinalizers and HoldingFinalizers are podstatus's, which
// says a stuck pod's finalizers by them too.
var SelfClearingFinalizers = podstatus.SelfClearingFinalizers

// HoldingFinalizers are those of finalizers no Kubernetes controller
// removes by itself (podstatus.HoldingFinalizers).
func HoldingFinalizers(finalizers []string) []string { return podstatus.HoldingFinalizers(finalizers) }

// terminating sums up an object being deleted, other than a pod or a
// namespace: Terminating, and a problem once finalizers no Kubernetes
// controller removes by itself have held it for DeletionStuckAfter. Those
// a controller does remove are waited for (internal/problems says for
// what).
func terminating(m metav1.Object, now time.Time) (Summary, bool) {
	ts := m.GetDeletionTimestamp()
	if ts == nil {
		return Summary{}, false
	}
	s := Summary{Tone: ToneProgress, State: "Terminating", Since: at(ts)}
	if f := HoldingFinalizers(m.GetFinalizers()); len(f) > 0 && now.Sub(ts.Time) > DeletionStuckAfter {
		s.Tone, s.Problem, s.Message = ToneWarn, DeletionStuck, "Waiting for finalizers: "+strings.Join(f, ", ")
	}
	return s, true
}

func pod(p *corev1.Pod, now time.Time) Summary {
	st := podstatus.Of(p, now)
	s := Summary{
		State:     st.Reason,
		Ready:     fmt.Sprintf("%d/%d", st.Ready, st.Total),
		Restarts:  st.Restarts,
		Problem:   string(st.Problem),
		Container: st.Container,
		Message:   st.Message,
	}
	readyCond := podCondition(p, corev1.PodReady)
	switch {
	case st.Problem != podstatus.None:
		s.Tone = ToneWarn
		if severePodProblems[st.Problem] {
			s.Tone = ToneError
		}
		s.Since = podProblemSince(p, st.Problem, st.Container, readyCond)
	case p.Status.Phase == corev1.PodSucceeded:
		// Also while it is deleted: it keeps the tone of how it finished.
		s.Tone = ToneNeutral
	case p.DeletionTimestamp != nil:
		s.Tone, s.Since = ToneProgress, at(p.DeletionTimestamp)
	case p.Status.Phase == corev1.PodRunning && st.Total > 0 && st.Ready == st.Total:
		s.Tone = ToneOK
		if readyCond != nil {
			s.Since = at(&readyCond.LastTransitionTime)
		}
	case p.Status.Phase == corev1.PodRunning, p.Status.Phase == corev1.PodPending:
		s.Tone, s.Since = ToneProgress, at(&p.CreationTimestamp)
	default:
		s.Tone = ToneWarn
	}
	return s
}

// containerStatus is the status of the container or init container called name.
func containerStatus(p *corev1.Pod, name string) *corev1.ContainerStatus {
	for _, list := range [][]corev1.ContainerStatus{p.Status.ContainerStatuses, p.Status.InitContainerStatuses} {
		for i := range list {
			if list[i].Name == name {
				return &list[i]
			}
		}
	}
	return nil
}

func podCondition(p *corev1.Pod, t corev1.PodConditionType) *corev1.PodCondition {
	for i := range p.Status.Conditions {
		if p.Status.Conditions[i].Type == t {
			return &p.Status.Conditions[i]
		}
	}
	return nil
}

// crashLoopCycle is the longest a crash loop's restart can come after the
// one before: the kubelet's back-off is at most 5 minutes, and a run of 10
// minutes resets it, so a container that ran longer wasn't in the loop.
const crashLoopCycle = 15 * time.Minute

// podProblemSince is when a pod's problem probably began: the condition
// that turned with it, or the last time a container stopped.
//
// A container that keeps failing (a crash loop, an image that won't pull,
// config it can't find) turns the Ready condition and its last termination
// over at every attempt, so those say when the latest attempt began: a pod
// crashing for three days would read "for 44s". The pod's start is the
// first time it could have been in that state; for a crash loop, so is the
// last crash less a cycle per restart, which is later in a pod that ran
// for days before it began to crash. Problems dates it from the kubelet's
// BackOff event where it can read them.
func podProblemSince(p *corev1.Pod, problem podstatus.Problem, container string, ready *corev1.PodCondition) string {
	switch problem {
	case podstatus.Unschedulable, podstatus.StuckStarting:
		if c := podCondition(p, corev1.PodScheduled); c != nil {
			return at(&c.LastTransitionTime)
		}
	case podstatus.StuckDeleting:
		return at(p.DeletionTimestamp)
	case podstatus.OOMKilled:
		// Killed once and running again: the problem is that kill.
		if cs := containerStatus(p, container); cs != nil && cs.State.Running != nil && cs.LastTerminationState.Terminated != nil {
			return at(&cs.LastTerminationState.Terminated.FinishedAt)
		}
		if s := at(p.Status.StartTime); s != "" {
			return s
		}
	case podstatus.CrashLoop, podstatus.InitFailing:
		if s := crashLoopSince(p, container); s != "" {
			return s
		}
		if s := at(p.Status.StartTime); s != "" {
			return s
		}
	case podstatus.ImagePull, podstatus.ConfigError, podstatus.RuntimeError:
		if s := at(p.Status.StartTime); s != "" {
			return s
		}
	}
	if ready != nil && ready.Status != corev1.ConditionTrue {
		return at(&ready.LastTransitionTime)
	}
	for _, c := range p.Status.ContainerStatuses {
		if t := c.LastTerminationState.Terminated; t != nil {
			return at(&t.FinishedAt)
		}
	}
	return at(p.Status.StartTime)
}

// crashLoopSince is the earliest the crash loop of container can have
// begun: its last crash less crashLoopCycle for each restart, and not
// before the pod started. It is "" when the container hasn't stopped yet.
func crashLoopSince(p *corev1.Pod, container string) string {
	cs := containerStatus(p, container)
	if cs == nil {
		return ""
	}
	t := cs.State.Terminated
	if t == nil {
		t = cs.LastTerminationState.Terminated
	}
	if t == nil || t.FinishedAt.IsZero() {
		return ""
	}
	earliest := metav1.NewTime(t.FinishedAt.Add(-time.Duration(cs.RestartCount) * crashLoopCycle))
	if start := p.Status.StartTime; start != nil && earliest.Before(start) {
		return at(start)
	}
	return at(&earliest)
}

func replicasOf(r *int32) int32 {
	if r == nil {
		return 1
	}
	return *r
}

func deploymentCondition(d *appsv1.Deployment, t appsv1.DeploymentConditionType) *appsv1.DeploymentCondition {
	for i := range d.Status.Conditions {
		if d.Status.Conditions[i].Type == t {
			return &d.Status.Conditions[i]
		}
	}
	return nil
}

func deployment(d *appsv1.Deployment, now time.Time, env Env) Summary {
	s, _ := deploymentAt(d, now, env)
	return s
}

// deploymentAt is deployment's summary of d, and when it turns with time
// alone, whether that is still to come or has passed, or the zero time:
// when a shortfall passes its progress deadline, or one below the minimum
// its UnavailableAfter.
func deploymentAt(d *appsv1.Deployment, now time.Time, env Env) (Summary, time.Time) {
	desired := replicasOf(d.Spec.Replicas)
	st := d.Status
	ready := fmt.Sprintf("%d/%d", st.ReadyReplicas, desired)
	if s, ok := terminating(&d.ObjectMeta, now); ok {
		s.Ready = ready
		return s, time.Time{}
	}
	if c := deploymentCondition(d, appsv1.DeploymentReplicaFailure); c != nil && c.Status == corev1.ConditionTrue {
		return Summary{Tone: ToneError, State: "Degraded", Ready: ready, Problem: ReplicaFailure, Message: c.Message, Since: at(&c.LastTransitionTime)}, time.Time{}
	}
	progressing := deploymentCondition(d, appsv1.DeploymentProgressing)
	available := deploymentCondition(d, appsv1.DeploymentAvailable)
	if progressing != nil && progressing.Status == corev1.ConditionFalse && progressing.Reason == "ProgressDeadlineExceeded" {
		// While the old replicas serve it's worth a look; when the
		// Deployment is below its minimum too, it's down.
		tone := ToneWarn
		if available != nil && available.Status == corev1.ConditionFalse {
			tone = ToneError
		}
		return Summary{Tone: tone, State: "Degraded", Ready: ready, Problem: RolloutStuck, Message: progressing.Message, Since: at(&progressing.LastTransitionTime)}, time.Time{}
	}
	if desired == 0 {
		if st.Replicas > 0 {
			return Summary{Tone: ToneProgress, State: "Progressing", Ready: ready}, time.Time{}
		}
		return Summary{Tone: ToneNeutral, State: "ScaledDown", Ready: ready}, time.Time{}
	}
	// Until the controller reports NewReplicaSetAvailable, a rollout (or a
	// new Deployment) is still under way.
	rollingOut := progressing != nil && progressing.Status == corev1.ConditionTrue && progressing.Reason != "NewReplicaSetAvailable"
	if rollingOut || d.Generation > st.ObservedGeneration || st.UpdatedReplicas < desired || st.Replicas > st.UpdatedReplicas {
		s := Summary{Tone: ToneProgress, State: "Progressing", Ready: ready}
		if progressing != nil {
			s.Since = at(&progressing.LastUpdateTime)
		}
		return s, time.Time{}
	}
	if available != nil && available.Status == corev1.ConditionFalse {
		// Below the minimum available after the rollout finished, as when a
		// scale-up asks for many more pods than run, since the condition
		// turned. A pod that keeps crashing flips it back and forth; its own
		// problem says so meanwhile.
		s := Summary{Tone: ToneProgress, State: "Progressing", Ready: ready, Message: available.Message, Since: at(&available.LastTransitionTime)}
		turns := available.LastTransitionTime.Add(UnavailableAfter)
		if now.After(turns) {
			s.Tone, s.State, s.Problem = ToneError, "Degraded", Unavailable
		}
		return s, turns
	}
	if st.AvailableReplicas < desired {
		// Short of replicas but above the minimum, as while a scale-up's
		// pods start or after a pod turned unready. A scale changes none of
		// the conditions, so they don't say since when; the pods that
		// aren't ready do, when env has them. It is progressing for the
		// Deployment's progress deadline from the last of them to stop
		// being ready, and then an error, as a rollout past it is: the
		// controller never sets ProgressDeadlineExceeded for a scale.
		// Without them, or with none that isn't ready (pods a quota holds
		// back), nothing says since when or that it is under way: it is
		// short of replicas, and problems.Collect, which sees the pods,
		// tells when that is a problem.
		s := Summary{Tone: ToneProgress, State: "ShortOfReplicas", Ready: ready}
		if env.NotReadyPods == nil {
			return s, time.Time{}
		}
		oldest, newest, ok := env.NotReadyPods(d)
		if !ok {
			return s, time.Time{}
		}
		s.State, s.Since = "Progressing", oldest.UTC().Format(time.RFC3339)
		turns := newest.Add(ProgressDeadline(d))
		if now.After(turns) {
			s.Tone, s.State, s.Problem = ToneError, "Degraded", Unavailable
		}
		return s, turns
	}
	s := Summary{Tone: ToneOK, State: "Available", Ready: ready}
	if available != nil {
		s.Since = at(&available.LastTransitionTime)
	}
	return s, time.Time{}
}

// ProgressDeadline is how long the Deployment's rollout may take to make
// progress, progressDeadlineSeconds (600 by default).
func ProgressDeadline(d *appsv1.Deployment) time.Duration {
	if d.Spec.ProgressDeadlineSeconds != nil && *d.Spec.ProgressDeadlineSeconds > 0 {
		return time.Duration(*d.Spec.ProgressDeadlineSeconds) * time.Second
	}
	return 600 * time.Second
}

// ProgressDeadlineOf is ProgressDeadline of obj, a Deployment typed or
// unstructured; the default for anything else.
func ProgressDeadlineOf(obj runtime.Object) time.Duration {
	if d := asDeployment(obj); d != nil {
		return ProgressDeadline(d)
	}
	return ProgressDeadline(&appsv1.Deployment{})
}

// ChangesAt is when obj's summary in env changes with time alone, nothing in
// obj changing: a Deployment short of replicas at its progress deadline, or
// one below its minimum UnavailableAfter it fell there. The zero time when
// it doesn't, or obj isn't a Deployment.
func ChangesAt(obj runtime.Object, now time.Time, env Env) time.Time {
	d := asDeployment(obj)
	if d == nil {
		return time.Time{}
	}
	if _, at := deploymentAt(d, now, env); at.After(now) {
		return at
	}
	return time.Time{}
}

// TurnedAt is when obj's summary in env last changed with time alone, by
// now, as a Deployment short of replicas turned Unavailable at its progress
// deadline: ChangesAt once that has come. The zero time when it hasn't, or
// obj isn't a Deployment.
func TurnedAt(obj runtime.Object, now time.Time, env Env) time.Time {
	d := asDeployment(obj)
	if d == nil {
		return time.Time{}
	}
	if _, at := deploymentAt(d, now, env); !at.IsZero() && !at.After(now) {
		return at
	}
	return time.Time{}
}

// AsDeployment is obj, typed or unstructured, as a typed Deployment; nil
// for anything else.
func AsDeployment(obj runtime.Object) *appsv1.Deployment { return asDeployment(obj) }

// asDeployment is obj as a typed Deployment, or nil.
func asDeployment(obj runtime.Object) *appsv1.Deployment {
	if d, ok := obj.(*appsv1.Deployment); ok {
		return d
	}
	u, ok := obj.(*unstructured.Unstructured)
	if !ok || u.GetKind() != "Deployment" {
		return nil
	}
	d := &appsv1.Deployment{}
	if err := runtime.DefaultUnstructuredConverter.FromUnstructured(u.Object, d); err != nil {
		return nil
	}
	return d
}

// ShortOfReplicas reports whether obj is a Deployment whose rollout has
// finished with fewer available replicas than it asks for, yet above its
// minimum: the shortfall its summary leaves in progress.
func ShortOfReplicas(obj runtime.Object) bool {
	d := asDeployment(obj)
	if d == nil {
		return false
	}
	s := deployment(d, time.Now(), Env{})
	if s.Tone != ToneProgress || d.Status.AvailableReplicas >= replicasOf(d.Spec.Replicas) {
		return false
	}
	available := deploymentCondition(d, appsv1.DeploymentAvailable)
	progressing := deploymentCondition(d, appsv1.DeploymentProgressing)
	return (available == nil || available.Status != corev1.ConditionFalse) &&
		progressing != nil && progressing.Reason == "NewReplicaSetAvailable" &&
		d.Generation <= d.Status.ObservedGeneration && d.Status.UpdatedReplicas >= replicasOf(d.Spec.Replicas) && d.Status.Replicas <= d.Status.UpdatedReplicas
}

// A StatefulSet or DaemonSet doesn't say since when it has been short of
// pods, so it is Degraded (warn) rather than Unavailable; its pods carry
// the problem.
func statefulSet(s *appsv1.StatefulSet, now time.Time) Summary {
	desired := replicasOf(s.Spec.Replicas)
	st := s.Status
	ready := fmt.Sprintf("%d/%d", st.ReadyReplicas, desired)
	if out, ok := terminating(&s.ObjectMeta, now); ok {
		out.Ready = ready
		return out
	}
	switch {
	case desired == 0 && st.Replicas == 0:
		return Summary{Tone: ToneNeutral, State: "ScaledDown", Ready: ready}
	case s.Generation > st.ObservedGeneration, st.UpdateRevision != "" && st.CurrentRevision != st.UpdateRevision, st.Replicas != desired:
		return Summary{Tone: ToneProgress, State: "Progressing", Ready: ready}
	case st.ReadyReplicas < desired:
		return Summary{Tone: ToneWarn, State: "Degraded", Ready: ready}
	}
	return Summary{Tone: ToneOK, State: "Available", Ready: ready}
}

func daemonSet(d *appsv1.DaemonSet, now time.Time) Summary {
	st := d.Status
	desired := st.DesiredNumberScheduled
	ready := fmt.Sprintf("%d/%d", st.NumberReady, desired)
	if s, ok := terminating(&d.ObjectMeta, now); ok {
		s.Ready = ready
		return s
	}
	switch {
	case desired == 0:
		return Summary{Tone: ToneNeutral, State: "ScaledDown", Ready: ready}
	case d.Generation > st.ObservedGeneration, st.UpdatedNumberScheduled < desired:
		return Summary{Tone: ToneProgress, State: "Progressing", Ready: ready}
	case st.NumberReady < desired, st.NumberUnavailable > 0, st.NumberMisscheduled > 0:
		return Summary{Tone: ToneWarn, State: "Degraded", Ready: ready}
	}
	return Summary{Tone: ToneOK, State: "Available", Ready: ready}
}

func replicaSet(r *appsv1.ReplicaSet, now time.Time) Summary {
	desired := replicasOf(r.Spec.Replicas)
	st := r.Status
	ready := fmt.Sprintf("%d/%d", st.ReadyReplicas, desired)
	if s, ok := terminating(&r.ObjectMeta, now); ok {
		s.Ready = ready
		return s
	}
	for _, c := range st.Conditions {
		if c.Type == appsv1.ReplicaSetReplicaFailure && c.Status == corev1.ConditionTrue {
			return Summary{Tone: ToneError, State: "Degraded", Ready: ready, Problem: ReplicaFailure, Message: c.Message, Since: at(&c.LastTransitionTime)}
		}
	}
	switch {
	case desired == 0 && st.Replicas == 0:
		return Summary{Tone: ToneNeutral, State: "ScaledDown", Ready: ready}
	case st.ReadyReplicas < desired || st.Replicas != desired:
		return Summary{Tone: ToneProgress, State: "Progressing", Ready: ready}
	}
	return Summary{Tone: ToneOK, State: "Available", Ready: ready}
}

func job(j *batchv1.Job, now time.Time) Summary {
	completions := int32(1)
	if j.Spec.Completions != nil {
		completions = *j.Spec.Completions
	}
	ready := fmt.Sprintf("%d/%d", j.Status.Succeeded, completions)
	if s, ok := terminating(&j.ObjectMeta, now); ok {
		s.Ready = ready
		return s
	}
	for _, c := range j.Status.Conditions {
		if c.Status != corev1.ConditionTrue {
			continue
		}
		switch c.Type {
		case batchv1.JobFailed:
			return Summary{Tone: ToneError, State: "Failed", Ready: ready, Problem: JobFailed, Message: c.Message, Since: at(&c.LastTransitionTime)}
		case batchv1.JobComplete:
			return Summary{Tone: ToneOK, State: "Complete", Ready: ready, Since: at(&c.LastTransitionTime)}
		}
	}
	switch {
	case j.Spec.Suspend != nil && *j.Spec.Suspend:
		return Summary{Tone: ToneNeutral, State: "Suspended", Ready: ready}
	case j.Status.Active > 0:
		return Summary{Tone: ToneProgress, State: "Running", Ready: ready, Since: at(j.Status.StartTime)}
	}
	return Summary{Tone: ToneProgress, State: "Pending", Ready: ready, Since: at(&j.CreationTimestamp)}
}

func cronJob(c *batchv1.CronJob, now time.Time) Summary {
	if s, ok := terminating(&c.ObjectMeta, now); ok {
		return s
	}
	st := c.Status
	switch {
	case c.Spec.Suspend != nil && *c.Spec.Suspend:
		return Summary{Tone: ToneNeutral, State: "Suspended"}
	case len(st.Active) > 0:
		return Summary{Tone: ToneProgress, State: "Running", Since: at(st.LastScheduleTime)}
	case st.LastScheduleTime != nil && (st.LastSuccessfulTime == nil || st.LastSuccessfulTime.Before(st.LastScheduleTime)):
		// Nothing runs, and the last scheduled run never succeeded.
		return Summary{Tone: ToneError, State: "Active", Problem: CronJobFailing, Since: at(st.LastScheduleTime)}
	}
	return Summary{Tone: ToneOK, State: "Active", Since: at(st.LastSuccessfulTime)}
}

var pressures = []corev1.NodeConditionType{corev1.NodeMemoryPressure, corev1.NodeDiskPressure, corev1.NodePIDPressure}

func node(n *corev1.Node) Summary {
	var ready *corev1.NodeCondition
	for i := range n.Status.Conditions {
		if n.Status.Conditions[i].Type == corev1.NodeReady {
			ready = &n.Status.Conditions[i]
		}
	}
	if ready == nil {
		return Summary{Tone: ToneNeutral, State: "Unknown"}
	}
	if ready.Status != corev1.ConditionTrue {
		return Summary{Tone: ToneError, State: "NotReady", Problem: NodeNotReady, Message: ready.Message, Since: at(&ready.LastTransitionTime)}
	}
	for _, p := range pressures {
		for _, c := range n.Status.Conditions {
			if c.Type == p && c.Status == corev1.ConditionTrue {
				return Summary{Tone: ToneWarn, State: "Ready", Problem: NodePressure, Message: c.Message, Since: at(&c.LastTransitionTime)}
			}
		}
	}
	if n.Spec.Unschedulable {
		return Summary{Tone: ToneWarn, State: "Cordoned"}
	}
	return Summary{Tone: ToneOK, State: "Ready", Since: at(&ready.LastTransitionTime)}
}

func pvc(c *corev1.PersistentVolumeClaim, now time.Time, env Env) Summary {
	if s, ok := terminating(&c.ObjectMeta, now); ok {
		return s
	}
	switch c.Status.Phase {
	case corev1.ClaimBound:
		return Summary{Tone: ToneOK, State: "Bound"}
	case corev1.ClaimLost:
		return Summary{Tone: ToneError, State: "Lost", Problem: PVCLost}
	}
	s := Summary{Tone: ToneProgress, State: "Pending", Since: at(&c.CreationTimestamp)}
	if waitsForConsumer(c, env) {
		// Pending is how it waits, in the PV controller's own words.
		s.Tone, s.Message = ToneNeutral, "waiting for first consumer to be created before binding"
		return s
	}
	if now.Sub(c.CreationTimestamp.Time) > pvcPendingAfter {
		s.Tone, s.Problem = ToneError, PVCPending
	}
	return s
}

// waitsForConsumer reports whether a Pending claim waits for a pod that
// uses it to be scheduled: its class binds then, and the scheduler hasn't
// picked a node for it yet. Once it has, provisioning for that node should
// follow at once.
func waitsForConsumer(c *corev1.PersistentVolumeClaim, env Env) bool {
	if env.WaitsForConsumer == nil || c.Spec.StorageClassName == nil || *c.Spec.StorageClassName == "" {
		return false
	}
	if c.Annotations["volume.kubernetes.io/selected-node"] != "" {
		return false
	}
	waits, known := env.WaitsForConsumer(*c.Spec.StorageClassName)
	return known && waits
}

func pv(v *corev1.PersistentVolume, now time.Time) Summary {
	if s, ok := terminating(&v.ObjectMeta, now); ok {
		// Its claim keeps it (pv-protection) until the claim goes.
		if c := v.Spec.ClaimRef; s.Problem == "" && c != nil && slices.Contains(v.Finalizers, "kubernetes.io/pv-protection") {
			s.Message = fmt.Sprintf("Waiting for its claim %s/%s to go", c.Namespace, c.Name)
		}
		return s
	}
	switch v.Status.Phase {
	case corev1.VolumeBound:
		return Summary{Tone: ToneOK, State: "Bound"}
	case corev1.VolumeAvailable:
		return Summary{Tone: ToneNeutral, State: "Available"}
	case corev1.VolumeReleased:
		return Summary{Tone: ToneWarn, State: "Released", Message: v.Status.Message}
	case corev1.VolumeFailed:
		return Summary{Tone: ToneError, State: "Failed", Problem: PVFailed, Message: v.Status.Message}
	}
	return Summary{Tone: ToneProgress, State: "Pending"}
}

func hpa(h *autoscalingv2.HorizontalPodAutoscaler) Summary {
	for _, c := range h.Status.Conditions {
		if c.Status != corev1.ConditionFalse {
			continue
		}
		if c.Type == autoscalingv2.ScalingActive && c.Reason == "ScalingDisabled" {
			// The target was scaled to zero on purpose.
			return Summary{Tone: ToneNeutral, State: "ScaledDown", Message: c.Message}
		}
		if c.Type == autoscalingv2.AbleToScale || c.Type == autoscalingv2.ScalingActive {
			return Summary{Tone: ToneError, State: "Degraded", Problem: HPAUnable, Message: c.Message, Since: at(&c.LastTransitionTime)}
		}
	}
	// At its maximum is a problem only while its metrics ask for more; at the
	// maximum and waiting to scale down, or asking for exactly the maximum,
	// it scales as it should.
	if h.Spec.MaxReplicas > 0 && h.Status.CurrentReplicas >= h.Spec.MaxReplicas {
		for _, c := range h.Status.Conditions {
			if c.Type == autoscalingv2.ScalingLimited && c.Status == corev1.ConditionTrue && c.Reason == "TooManyReplicas" {
				return Summary{Tone: ToneWarn, State: "Active", Problem: HPAAtMax, Message: c.Message, Since: at(&c.LastTransitionTime)}
			}
		}
	}
	return Summary{Tone: ToneOK, State: "Active"}
}

func pdb(p *policyv1.PodDisruptionBudget) Summary {
	st := p.Status
	ready := fmt.Sprintf("%d/%d", st.CurrentHealthy, st.DesiredHealthy)
	if st.ExpectedPods == 0 {
		return Summary{Tone: ToneNeutral, State: "Active", Ready: ready}
	}
	if st.DisruptionsAllowed == 0 {
		s := Summary{Tone: ToneWarn, State: "Active", Ready: ready, Problem: PDBBlocking}
		if st.DesiredHealthy >= st.ExpectedPods {
			s.Problem = PDBNeverAllows
		}
		for _, c := range st.Conditions {
			if c.Type == policyv1.DisruptionAllowedCondition && c.Status == metav1.ConditionFalse {
				s.Message, s.Since = c.Message, at(&c.LastTransitionTime)
			}
		}
		return s
	}
	return Summary{Tone: ToneOK, State: "Active", Ready: ready}
}

func namespace(n *corev1.Namespace, now time.Time) Summary {
	if n.DeletionTimestamp == nil && n.Status.Phase != corev1.NamespaceTerminating {
		return Summary{Tone: ToneNeutral, State: "Active"}
	}
	s := Summary{Tone: ToneProgress, State: "Terminating", Since: at(n.DeletionTimestamp)}
	if n.DeletionTimestamp != nil && now.Sub(n.DeletionTimestamp.Time) > namespaceStuckAfter {
		s.Tone, s.Problem = ToneError, NamespaceStuck
		for _, c := range n.Status.Conditions {
			// These say what is still in the way.
			if c.Status == corev1.ConditionTrue && c.Message != "" {
				s.Message = c.Message
				break
			}
		}
	}
	return s
}

func service(s *corev1.Service, now time.Time) Summary {
	if out, ok := terminating(&s.ObjectMeta, now); ok {
		return out
	}
	if s.Spec.Type == corev1.ServiceTypeLoadBalancer && len(s.Status.LoadBalancer.Ingress) == 0 {
		return Summary{Tone: ToneProgress, State: "Pending", Since: at(&s.CreationTimestamp)}
	}
	return Summary{Tone: ToneNeutral}
}

// condition is a status condition read from an unstructured object.
type condition struct {
	Type, Status, Reason, Message string
	LastTransitionTime            *metav1.Time
}

func conditionsOf(u *unstructured.Unstructured) []condition {
	raw, _, _ := unstructured.NestedSlice(u.Object, "status", "conditions")
	out := make([]condition, 0, len(raw))
	for _, item := range raw {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		c := condition{}
		c.Type, _ = m["type"].(string)
		c.Status, _ = m["status"].(string)
		c.Reason, _ = m["reason"].(string)
		c.Message, _ = m["message"].(string)
		if ts, ok := m["lastTransitionTime"].(string); ok {
			if t, err := time.Parse(time.RFC3339, ts); err == nil {
				c.LastTransitionTime = &metav1.Time{Time: t}
			}
		}
		out = append(out, c)
	}
	return out
}

func certificate(u *unstructured.Unstructured, now time.Time) Summary {
	if s, ok := terminating(u, now); ok {
		return s
	}
	for _, c := range conditionsOf(u) {
		if c.Type != "Ready" {
			continue
		}
		switch c.Status {
		case "False":
			return Summary{Tone: ToneError, State: "NotReady", Problem: CertNotReady, Message: c.Message, Since: at(c.LastTransitionTime)}
		case "True":
			if certRenewalLate(u, now) {
				return Summary{Tone: ToneWarn, State: "Ready", Problem: CertExpiring, Message: c.Message}
			}
			return Summary{Tone: ToneOK, State: "Ready", Since: at(c.LastTransitionTime)}
		}
	}
	return Summary{Tone: ToneProgress, State: "Pending"}
}

// certRenewalGrace is how long past its renewalTime a certificate may
// take to be reissued before it counts as late: the issuer, an ACME one
// especially, can take minutes.
const certRenewalGrace = time.Hour

// certRenewalLate reports whether a ready cert-manager Certificate should
// have been renewed by now. cert-manager renews at status.renewalTime, by
// default when a third of the lifetime is left, so a certificate that
// lives less than 14 days isn't expiring all its life. Without renewalTime
// it is late when less than a third of its life is left, and no more than
// certExpiringWithin.
func certRenewalLate(u *unstructured.Unstructured, now time.Time) bool {
	timeOf := func(field string) (time.Time, bool) {
		s, ok, _ := unstructured.NestedString(u.Object, "status", field)
		if !ok {
			return time.Time{}, false
		}
		t, err := time.Parse(time.RFC3339, s)
		return t, err == nil
	}
	if renewal, ok := timeOf("renewalTime"); ok {
		return now.After(renewal.Add(certRenewalGrace))
	}
	notAfter, ok := timeOf("notAfter")
	if !ok {
		return false
	}
	window := certExpiringWithin
	if notBefore, ok := timeOf("notBefore"); ok && notAfter.After(notBefore) {
		window = min(window, notAfter.Sub(notBefore)/3)
	}
	return notAfter.Sub(now) < window
}

func argoApplication(u *unstructured.Unstructured, now time.Time) Summary {
	if s, ok := terminating(u, now); ok {
		return s
	}
	health, _, _ := unstructured.NestedString(u.Object, "status", "health", "status")
	healthMessage, _, _ := unstructured.NestedString(u.Object, "status", "health", "message")
	sync, _, _ := unstructured.NestedString(u.Object, "status", "sync", "status")
	switch health {
	case "Degraded", "Missing":
		return Summary{Tone: ToneError, State: health, Problem: ArgoDegraded, Message: healthMessage}
	case "Progressing":
		return Summary{Tone: ToneProgress, State: health, Message: healthMessage}
	case "Healthy":
		if sync == "OutOfSync" {
			return Summary{Tone: ToneWarn, State: health, Problem: ArgoOutOfSync}
		}
		return Summary{Tone: ToneOK, State: health}
	case "":
		return Summary{Tone: ToneNeutral, State: "Unknown"}
	}
	return Summary{Tone: ToneNeutral, State: health, Message: healthMessage}
}

// healthConditions are the condition types that say whether an object of
// an unknown kind works, in the order they are read.
var healthConditions = []string{"Ready", "Available", "Healthy", "Synced"}

func generic(u *unstructured.Unstructured, now time.Time) Summary {
	if s, ok := terminating(u, now); ok {
		return s
	}
	conds := conditionsOf(u)
	found := false
	for _, want := range healthConditions {
		for _, c := range conds {
			if c.Type != want {
				continue
			}
			found = true
			switch c.Status {
			case "False":
				return Summary{Tone: ToneError, State: "NotReady", Problem: ConditionFalse, Message: c.Message, Since: at(c.LastTransitionTime)}
			case "Unknown":
				return Summary{Tone: ToneProgress, State: "Unknown", Message: c.Message, Since: at(c.LastTransitionTime)}
			}
		}
	}
	if found {
		return Summary{Tone: ToneOK, State: "Ready"}
	}
	return Summary{Tone: ToneNeutral}
}
