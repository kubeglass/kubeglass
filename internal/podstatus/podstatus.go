// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package podstatus works out what state a pod is in and whether it needs
// attention. Status matches the STATUS column of kubectl get pods; Problem
// says what is wrong in terms a person can act on.
//
// web/src/lib/pod-status.ts implements the same rules for the UI. Both are
// tested against testdata/cases.json, so change them together.
package podstatus

import (
	"fmt"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
)

// Problem names what is wrong with a pod. The empty Problem means nothing is.
type Problem string

// The problems Of reports.
const (
	None          Problem = ""
	CrashLoop     Problem = "CrashLoop"     // a container keeps exiting and is restarted with back-off
	ImagePull     Problem = "ImagePull"     // the image can't be pulled
	ConfigError   Problem = "ConfigError"   // the container can't be created, e.g. a missing ConfigMap or Secret
	RuntimeError  Problem = "RuntimeError"  // the container runtime can't create or start the container
	OOMKilled     Problem = "OOMKilled"     // a container was killed for using more memory than its limit
	Unschedulable Problem = "Unschedulable" // no node can run the pod
	InitFailing   Problem = "InitFailing"   // an init container fails, so the pod can't start
	Failed        Problem = "Failed"        // the pod stopped and won't be restarted
	Evicted       Problem = "Evicted"       // the kubelet evicted the pod, usually for lack of memory or disk
	NotReady      Problem = "NotReady"      // running, but readiness checks have failed for a while
	StuckStarting Problem = "StuckStarting" // scheduled long ago and still not running
	StuckDeleting Problem = "StuckDeleting" // deleted long ago and still not gone
)

// Thresholds for problems that are only problems once they last.
const (
	notReadyAfter      = 2 * time.Minute
	stuckStartingAfter = 10 * time.Minute
	// StuckDeletingAfter is how long past its grace period (its
	// deletionTimestamp) a pod being deleted may take before it counts as
	// stuck.
	StuckDeletingAfter = 5 * time.Minute
	recentOOM          = time.Hour
	// A container that has crashed this often, last within recentCrash
	// after a run shorter than crashLoopRun, is crash-looping even while it
	// is up between crashes. The kubelet resets its back-off once a
	// container has run for 10 minutes, so a longer run, as before a node
	// restart, isn't part of a crash loop.
	crashLoopRestarts = 3
	recentCrash       = 10 * time.Minute
	crashLoopRun      = 10 * time.Minute
)

// Status describes a pod.
type Status struct {
	// Reason is what kubectl get pods shows in STATUS, e.g. "Running",
	// "CrashLoopBackOff", "Init:0/2" or "Terminating".
	Reason   string `json:"reason"`
	Ready    int    `json:"ready"`
	Total    int    `json:"total"`
	Restarts int32  `json:"restarts"`
	// Problem is empty when the pod is fine.
	Problem Problem `json:"problem,omitempty"`
	// Container is the container the problem is about, if any.
	Container string `json:"container,omitempty"`
	// Message is the cluster's own explanation, e.g. the scheduler's
	// "0/3 nodes are available: 3 Insufficient cpu."
	Message string `json:"message,omitempty"`
}

// Of returns the status of pod at time now. Ready, Total and Restarts
// follow kubectl get pods (printPod, 1.29 and later): native sidecars
// (init containers with restartPolicy Always) count with the pod's own
// containers, a sidecar that started and is ready as ready; while the pod
// initializes its restarts are its init containers', and once it has
// initialized, its sidecars' and its own containers'.
func Of(pod *corev1.Pod, now time.Time) Status {
	s := Status{Reason: reason(pod), Total: len(pod.Spec.Containers)}
	for i := range pod.Spec.InitContainers {
		if restartable(&pod.Spec.InitContainers[i]) {
			s.Total++
		}
	}
	// The init containers in order, as kubectl reads them, up to the first
	// that hasn't finished (or, for a sidecar, started).
	var restarts, sidecarRestarts int32
	initializing := false
	for _, c := range pod.Status.InitContainerStatuses {
		restarts += c.RestartCount
		sidecar := isSidecar(pod, c.Name)
		if sidecar {
			sidecarRestarts += c.RestartCount
		}
		if t := c.State.Terminated; t != nil && t.ExitCode == 0 {
			continue
		}
		if sidecar && c.Started != nil && *c.Started {
			if c.Ready {
				s.Ready++
			}
			continue
		}
		initializing = true
		break
	}
	for _, c := range pod.Status.ContainerStatuses {
		if c.Ready {
			s.Ready++
		}
	}
	if !initializing || isInitialized(pod) {
		restarts = sidecarRestarts
		for _, c := range pod.Status.ContainerStatuses {
			restarts += c.RestartCount
		}
	}
	s.Restarts = restarts
	s.Problem, s.Container, s.Message = problem(pod, now)
	return s
}

// reason follows the STATUS column logic of kubectl get pods
// (printPod in k8s.io/kubernetes/pkg/printers/internalversion).
func reason(pod *corev1.Pod) string {
	r := string(pod.Status.Phase)
	if pod.Status.Reason != "" {
		r = pod.Status.Reason
	}
	for _, c := range pod.Status.Conditions {
		if c.Type == corev1.PodScheduled && c.Reason == corev1.PodReasonSchedulingGated {
			r = corev1.PodReasonSchedulingGated
		}
	}

	initializing := false
	for i, c := range pod.Status.InitContainerStatuses {
		switch {
		case c.State.Terminated != nil && c.State.Terminated.ExitCode == 0:
			continue
		case isSidecar(pod, c.Name) && c.Started != nil && *c.Started:
			continue
		case c.State.Terminated != nil:
			r = "Init:" + terminatedReason(c.State.Terminated)
		case c.State.Waiting != nil && c.State.Waiting.Reason != "" && c.State.Waiting.Reason != "PodInitializing":
			r = "Init:" + c.State.Waiting.Reason
		default:
			r = fmt.Sprintf("Init:%d/%d", i, len(pod.Spec.InitContainers))
		}
		initializing = true
		break
	}

	if !initializing || isInitialized(pod) {
		hasRunning := false
		// A container that exited with an error names the pod's state in
		// place of one that completed (kubectl 1.35 and later).
		errorReason := ""
		for i := len(pod.Status.ContainerStatuses) - 1; i >= 0; i-- {
			c := pod.Status.ContainerStatuses[i]
			switch {
			case c.State.Waiting != nil && c.State.Waiting.Reason != "":
				r = c.State.Waiting.Reason
			case c.State.Terminated != nil:
				r = terminatedReason(c.State.Terminated)
				if c.State.Terminated.ExitCode != 0 {
					errorReason = r
				}
			case c.Ready && c.State.Running != nil:
				hasRunning = true
			}
		}
		if r == "Completed" {
			switch {
			case hasRunning && conditionTrue(pod, corev1.PodReady):
				r = string(corev1.PodRunning)
			case errorReason != "":
				r = errorReason
			case hasRunning:
				r = "NotReady"
			}
		}
	}

	// A pod that has finished keeps its state while it is deleted
	// (kubectl 1.31 and later).
	if pod.DeletionTimestamp != nil {
		if pod.Status.Reason == "NodeLost" {
			return string(corev1.PodUnknown)
		}
		if !finished(pod) {
			return "Terminating"
		}
	}
	return r
}

// finished reports whether the pod's phase is one it never leaves.
func finished(pod *corev1.Pod) bool {
	return pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed
}

func terminatedReason(t *corev1.ContainerStateTerminated) string {
	switch {
	case t.Reason != "":
		return t.Reason
	case t.Signal != 0:
		return fmt.Sprintf("Signal:%d", t.Signal)
	default:
		return fmt.Sprintf("ExitCode:%d", t.ExitCode)
	}
}

// SelfClearingFinalizers are the finalizers Kubernetes's own controllers
// remove by themselves once what they wait for is done: a claim's pods
// stop using it (pvc-protection), a volume's claim goes (pv-protection),
// what the object owns is deleted or let go (foregroundDeletion, orphan),
// a Job counts its pod (job-tracking), a cloud load balancer is removed,
// a namespace is emptied, a CRD's custom resources are deleted
// (customresourcecleanup), a DRA claim is no longer allocated
// (delete-protection). Waiting for them is not being stuck, and removing
// one by hand can lose data in use.
var SelfClearingFinalizers = map[string]bool{
	"kubernetes.io/pvc-protection":                true,
	"kubernetes.io/pv-protection":                 true,
	"foregroundDeletion":                          true,
	"orphan":                                      true,
	"batch.kubernetes.io/job-tracking":            true,
	"service.kubernetes.io/load-balancer-cleanup": true,
	"kubernetes":                                  true,
	"customresourcecleanup.apiextensions.k8s.io":  true,
	"resource.kubernetes.io/delete-protection":    true,
}

// HoldingFinalizers are those of finalizers no Kubernetes controller
// removes by itself (SelfClearingFinalizers).
func HoldingFinalizers(finalizers []string) []string {
	var out []string
	for _, f := range finalizers {
		if !SelfClearingFinalizers[f] {
			out = append(out, f)
		}
	}
	return out
}

func problem(pod *corev1.Pod, now time.Time) (Problem, string, string) {
	if pod.DeletionTimestamp != nil {
		// A pod's deletionTimestamp is already the end of its grace period.
		if now.Sub(pod.DeletionTimestamp.Time) > StuckDeletingAfter {
			// What may hold it for good, of its finalizers; those Kubernetes
			// removes by itself aren't the cause (a node that doesn't answer is).
			msg := ""
			if f := HoldingFinalizers(pod.Finalizers); len(f) > 0 {
				msg = "Finalizers: " + strings.Join(f, ", ")
			}
			return StuckDeleting, "", msg
		}
		// A pod being deleted that still runs is going away; one that
		// has finished is as it finished.
		if !finished(pod) {
			return None, "", ""
		}
	}
	if pod.Status.Phase == corev1.PodSucceeded {
		return None, "", ""
	}
	if pod.Status.Reason == "Evicted" {
		return Evicted, "", pod.Status.Message
	}
	for _, c := range pod.Status.Conditions {
		if c.Type == corev1.PodScheduled && c.Status == corev1.ConditionFalse && c.Reason == corev1.PodReasonUnschedulable {
			return Unschedulable, "", c.Message
		}
	}

	for _, c := range pod.Status.InitContainerStatuses {
		if p, msg := containerProblem(pod, c, now); p != None {
			// A sidecar of a pod that has started fails as the pod's own
			// containers do; before it started it keeps the pod from starting.
			if isSidecar(pod, c.Name) && isInitialized(pod) {
				return p, c.Name, msg
			}
			return InitFailing, c.Name, msg
		}
		if t := c.State.Terminated; t != nil && t.ExitCode != 0 && !isSidecar(pod, c.Name) {
			return InitFailing, c.Name, t.Message
		}
	}
	for _, c := range pod.Status.ContainerStatuses {
		if p, msg := containerProblem(pod, c, now); p != None {
			return p, c.Name, msg
		}
	}

	if pod.Status.Phase == corev1.PodFailed {
		for _, c := range pod.Status.ContainerStatuses {
			if t := c.State.Terminated; t != nil && t.ExitCode != 0 {
				return Failed, c.Name, t.Message
			}
		}
		return Failed, "", pod.Status.Message
	}

	if pod.Status.Phase == corev1.PodRunning {
		for _, c := range pod.Status.Conditions {
			if c.Type == corev1.PodReady && c.Status == corev1.ConditionFalse && now.Sub(c.LastTransitionTime.Time) > notReadyAfter {
				for _, cs := range pod.Status.ContainerStatuses {
					if !cs.Ready {
						return NotReady, cs.Name, c.Message
					}
				}
				return NotReady, "", c.Message
			}
		}
	}

	if pod.Status.Phase == corev1.PodPending && conditionTrue(pod, corev1.PodScheduled) {
		for _, c := range pod.Status.Conditions {
			if c.Type == corev1.PodScheduled && now.Sub(c.LastTransitionTime.Time) > stuckStartingAfter {
				return StuckStarting, "", ""
			}
		}
	}
	return None, "", ""
}

// containerProblem reports a problem visible in one container's status.
func containerProblem(pod *corev1.Pod, c corev1.ContainerStatus, now time.Time) (Problem, string) {
	if w := c.State.Waiting; w != nil {
		switch w.Reason {
		case "CrashLoopBackOff":
			if t := c.LastTerminationState.Terminated; t != nil && t.Reason == "OOMKilled" {
				return OOMKilled, w.Message
			}
			return CrashLoop, w.Message
		case "ImagePullBackOff", "ErrImagePull", "InvalidImageName", "ErrImageNeverPull":
			return ImagePull, w.Message
		case "CreateContainerConfigError":
			return ConfigError, w.Message
		case "CreateContainerError", "RunContainerError":
			// The kubelet built the container's config; the runtime failed
			// to create or to start it.
			return RuntimeError, w.Message
		}
	}
	if t := c.State.Terminated; t != nil && t.Reason == "OOMKilled" {
		return OOMKilled, t.Message
	}
	// Exited with an error in a pod that is still running: the kubelet
	// restarts it, and between restarts kubectl shows "Error". Under
	// restartPolicy Never it stays stopped, though the pod's other
	// containers run on.
	if t := c.State.Terminated; t != nil && t.ExitCode != 0 && pod.Status.Phase == corev1.PodRunning {
		if !restartedOnFailure(pod, c.Name) {
			return Failed, t.Message
		}
		return CrashLoop, t.Message
	}
	// A stop whose time isn't known is never recent, here and in
	// pod-status.ts.
	if t := c.LastTerminationState.Terminated; t != nil && t.Reason == "OOMKilled" && !t.FinishedAt.IsZero() && now.Sub(t.FinishedAt.Time) < recentOOM {
		return OOMKilled, t.Message
	}
	// Up again between crashes, as a crash-looping container is for a while
	// after each restart.
	if t := c.LastTerminationState.Terminated; c.State.Running != nil && c.RestartCount >= crashLoopRestarts &&
		t != nil && t.ExitCode != 0 && !t.FinishedAt.IsZero() && now.Sub(t.FinishedAt.Time) < recentCrash && shortRun(t) {
		return CrashLoop, t.Message
	}
	return None, ""
}

// shortRun reports whether the run that ended in t was short enough to be
// part of a crash loop. A run whose start isn't known counts as short.
func shortRun(t *corev1.ContainerStateTerminated) bool {
	return t.StartedAt.IsZero() || t.FinishedAt.Sub(t.StartedAt.Time) < crashLoopRun
}

// restartedOnFailure reports whether the kubelet restarts the container
// called name after it exits with an error: a native sidecar always, the
// pod's other containers unless its restartPolicy is Never.
func restartedOnFailure(pod *corev1.Pod, name string) bool {
	return isSidecar(pod, name) || pod.Spec.RestartPolicy != corev1.RestartPolicyNever
}

func isSidecar(pod *corev1.Pod, name string) bool {
	for i := range pod.Spec.InitContainers {
		if pod.Spec.InitContainers[i].Name == name {
			return restartable(&pod.Spec.InitContainers[i])
		}
	}
	return false
}

// restartable reports whether an init container is a native sidecar: one
// that keeps running beside the pod's containers.
func restartable(c *corev1.Container) bool {
	return c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways
}

func isInitialized(pod *corev1.Pod) bool { return conditionTrue(pod, corev1.PodInitialized) }

// Ready reports whether pod's Ready condition is True: its containers pass
// their readiness probes, so the Services that select it send it traffic.
func Ready(pod *corev1.Pod) bool { return conditionTrue(pod, corev1.PodReady) }

// ServiceSelects reports whether a Service's selector selects a pod with
// labels: the pod has every label of the selector. An empty selector
// selects nothing; such a Service's endpoints are kept by hand or by
// another controller.
func ServiceSelects(selector, labels map[string]string) bool {
	if len(selector) == 0 {
		return false
	}
	for k, v := range selector {
		if got, ok := labels[k]; !ok || got != v {
			return false
		}
	}
	return true
}

func conditionTrue(pod *corev1.Pod, t corev1.PodConditionType) bool {
	for _, c := range pod.Status.Conditions {
		if c.Type == t {
			return c.Status == corev1.ConditionTrue
		}
	}
	return false
}
