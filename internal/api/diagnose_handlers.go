// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//
// The "diagnose" endpoint traces a workload's full ownership chain
// (Deployment -> ReplicaSet -> Pods) and aggregates events, conditions,
// container statuses, and related Service connectivity into a single
// unified diagnostic report. Designed for the "Why isn't my app working?"
// troubleshooting flow.
//

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/podstatus"
	"github.com/kubeglass/kubeglass/internal/util"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/client-go/kubernetes"
)

// DiagnoseRequest is the request body for POST /api/v1/diagnose.
type DiagnoseRequest struct {
	// Kind of the workload: Deployment, StatefulSet, DaemonSet, Job, Pod, Service.
	Kind string `json:"kind"`

	// Name of the workload.
	Name string `json:"name"`

	// Namespace of the workload.
	Namespace string `json:"namespace"`
}

// DiagnoseReport is the unified diagnostic output.
type DiagnoseReport struct {
	// Target identifies the workload being diagnosed.
	Target DiagnoseTarget `json:"target"`

	// Status is the overall health: "healthy", "degraded", "failing", "unknown".
	Status string `json:"status"`

	// Summary is a one-line human-readable explanation.
	Summary string `json:"summary"`

	// RootCauses are the identified root-cause issues, ordered by severity.
	RootCauses []RootCause `json:"rootCauses"`

	// Timeline shows recent events in chronological order.
	Timeline []TimelineEvent `json:"timeline"`

	// PodStatuses shows the status of each pod owned by this workload.
	PodStatuses []PodDiagnostic `json:"podStatuses"`

	// ServiceCheck shows connectivity diagnostics (if a matching Service exists).
	ServiceCheck *ServiceDiagnostic `json:"serviceCheck,omitempty"`

	// DiagnosedAt is when this report was generated.
	DiagnosedAt time.Time `json:"diagnosedAt"`

	// DurationMs is how long the diagnosis took.
	DurationMs int64 `json:"durationMs"`
}

// DiagnoseTarget identifies the diagnosed resource.
type DiagnoseTarget struct {
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	Namespace string `json:"namespace"`
}

// RootCause represents a single identified problem with remediation.
type RootCause struct {
	// Severity: "critical", "warning", "info".
	Severity string `json:"severity"`

	// Category groups the issue: "crash", "scheduling", "resources", "image",
	// "configuration", "networking", "storage", "rollout".
	Category string `json:"category"`

	// Title is a short summary (e.g., "CrashLoopBackOff detected").
	Title string `json:"title"`

	// Detail holds context (e.g., "Container 'app' has restarted 47 times").
	Detail string `json:"detail"`

	// Remediation suggests how to fix it.
	Remediation string `json:"remediation"`

	// Resource identifies the specific resource affected.
	Resource DiagnoseTarget `json:"resource"`
}

// TimelineEvent is a timestamped event from the diagnosis.
type TimelineEvent struct {
	Time    time.Time `json:"time"`
	Type    string    `json:"type"`    // "Normal", "Warning"
	Reason  string    `json:"reason"`  // e.g., "BackOff", "Scheduled", "Pulling"
	Message string    `json:"message"` // human-readable message
	Source  string    `json:"source"`  // e.g., "kubelet", "scheduler"
}

// PodDiagnostic is the diagnostic summary for a single pod.
type PodDiagnostic struct {
	Name         string                `json:"name"`
	Phase        string                `json:"phase"`
	Ready        bool                  `json:"ready"`
	RestartCount int32                 `json:"restartCount"`
	NodeName     string                `json:"nodeName"`
	Age          string                `json:"age"`
	Containers   []ContainerDiagnostic `json:"containers"`
	Conditions   []ConditionDiagnostic `json:"conditions,omitempty"`
}

// ContainerDiagnostic is the diagnostic summary for a single container.
type ContainerDiagnostic struct {
	Name         string `json:"name"`
	Image        string `json:"image"`
	Ready        bool   `json:"ready"`
	State        string `json:"state"` // "running", "waiting", "terminated"
	Reason       string `json:"reason,omitempty"`
	Message      string `json:"message,omitempty"`
	RestartCount int32  `json:"restartCount"`
	ExitCode     *int32 `json:"exitCode,omitempty"`
}

// ConditionDiagnostic is a simplified pod or deployment condition.
type ConditionDiagnostic struct {
	Type    string `json:"type"`
	Status  string `json:"status"`
	Reason  string `json:"reason,omitempty"`
	Message string `json:"message,omitempty"`
}

// ServiceDiagnostic shows whether a matching Service routes to healthy pods.
type ServiceDiagnostic struct {
	ServiceName    string   `json:"serviceName"`
	Healthy        bool     `json:"healthy"`
	ReadyEndpoints int      `json:"readyEndpoints"`
	TotalEndpoints int      `json:"totalEndpoints"`
	Issues         []string `json:"issues,omitempty"`
}

// DiagnoseHandler groups workload diagnosis endpoints.
type DiagnoseHandler struct {
	kubeManager *k8s.KubeManager
	logger      zerolog.Logger
}

// NewDiagnoseHandler wires up workload-diagnosis endpoints.
func NewDiagnoseHandler(km *k8s.KubeManager) *DiagnoseHandler {
	return &DiagnoseHandler{
		kubeManager: km,
		logger:      log.With().Str("component", "api-diagnose").Logger(),
	}
}

// RegisterRoutes mounts diagnosis routes on the API router.
func (h *DiagnoseHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("POST /api/v1/diagnose", h.handleDiagnose)
}

func (h *DiagnoseHandler) handleDiagnose(w http.ResponseWriter, r *http.Request) {
	var req DiagnoseRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_body",
			"request body must be a JSON object with kind, name, and namespace")
		return
	}

	// Validate inputs.
	if req.Kind == "" || req.Name == "" || req.Namespace == "" {
		writeError(w, r, http.StatusBadRequest, "missing_fields",
			"kind, name, and namespace are required")
		return
	}

	if err := util.ValidateK8sName(req.Name, "workload name"); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}
	if err := util.ValidateK8sName(req.Namespace, "namespace"); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_namespace", err.Error())
		return
	}

	allowedKinds := map[string]bool{
		"Deployment": true, "StatefulSet": true, "DaemonSet": true,
		"Job": true, "Pod": true, "Service": true,
	}
	if !allowedKinds[req.Kind] {
		writeError(w, r, http.StatusBadRequest, "invalid_kind",
			"kind must be one of: Deployment, StatefulSet, DaemonSet, Job, Pod, Service")
		return
	}

	start := time.Now()
	clientset := h.kubeManager.Request(r.Context()).Clientset

	report, err := diagnoseWorkload(r.Context(), clientset, req)
	if err != nil {
		h.logger.Error().Err(err).
			Str("kind", req.Kind).
			Str("name", req.Name).
			Str("namespace", req.Namespace).
			Msg("Diagnosis failed")
		writeJSON(w, http.StatusInternalServerError, ErrorResponse{
			Error:   "diagnose_failed",
			Message: "Workload diagnosis failed",
		})
		return
	}

	report.DiagnosedAt = time.Now()
	report.DurationMs = time.Since(start).Milliseconds()

	writeJSON(w, http.StatusOK, Response{Data: report})
}

func diagnoseWorkload(ctx context.Context, cs kubernetes.Interface, req DiagnoseRequest) (*DiagnoseReport, error) {
	report := &DiagnoseReport{
		Target: DiagnoseTarget(req),
	}

	switch req.Kind {
	case "Deployment":
		return diagnoseDeployment(ctx, cs, report)
	case "StatefulSet":
		return diagnoseStatefulSet(ctx, cs, report)
	case "DaemonSet":
		return diagnoseDaemonSet(ctx, cs, report)
	case "Pod":
		return diagnosePod(ctx, cs, report)
	case "Service":
		return diagnoseService(ctx, cs, report)
	case "Job":
		return diagnoseJob(ctx, cs, report)
	default:
		report.Status = "unknown"
		report.Summary = fmt.Sprintf("Unsupported kind: %s", req.Kind)
		return report, nil
	}
}

func diagnoseDeployment(ctx context.Context, cs kubernetes.Interface, report *DiagnoseReport) (*DiagnoseReport, error) {
	t := report.Target
	deploy, err := cs.AppsV1().Deployments(t.Namespace).Get(ctx, t.Name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get deployment %s/%s: %w", t.Namespace, t.Name, err)
	}

	desired := int32(1)
	if deploy.Spec.Replicas != nil {
		desired = *deploy.Spec.Replicas
	}
	available := deploy.Status.AvailableReplicas
	ready := deploy.Status.ReadyReplicas

	// Check deployment-level conditions.
	for _, cond := range deploy.Status.Conditions {
		if cond.Type == appsv1.DeploymentProgressing && cond.Status == corev1.ConditionFalse {
			report.RootCauses = append(report.RootCauses, RootCause{
				Severity:    "critical",
				Category:    "rollout",
				Title:       "Rollout is not progressing",
				Detail:      fmt.Sprintf("Condition: %s - %s", cond.Reason, cond.Message),
				Remediation: "Check if the new pods can start. Run `kubectl rollout undo` to revert if needed.",
				Resource:    t,
			})
		}
		if cond.Type == appsv1.DeploymentAvailable && cond.Status == corev1.ConditionFalse {
			report.RootCauses = append(report.RootCauses, RootCause{
				Severity:    "critical",
				Category:    "rollout",
				Title:       "Deployment not available",
				Detail:      fmt.Sprintf("Condition: %s - %s", cond.Reason, cond.Message),
				Remediation: "Ensure at least one pod is running and healthy.",
				Resource:    t,
			})
		}
	}

	if available < desired {
		severity := "warning"
		if available == 0 {
			severity = "critical"
		}
		report.RootCauses = append(report.RootCauses, RootCause{
			Severity:    severity,
			Category:    "rollout",
			Title:       "Replica count mismatch",
			Detail:      fmt.Sprintf("Desired %d replicas, but only %d available (%d ready)", desired, available, ready),
			Remediation: "Check pod events below for scheduling, image pull, or crash issues.",
			Resource:    t,
		})
	}

	// Collect pods owned by this deployment.
	if deploy.Spec.Selector != nil {
		pods, err := findPodsBySelector(ctx, cs, t.Namespace, deploy.Spec.Selector.MatchLabels)
		if err != nil {
			return nil, fmt.Errorf("find pods for deployment %s: %w", t.Name, err)
		}
		analyzePods(report, pods)
	}

	// Find matching services.
	if deploy.Spec.Selector != nil {
		checkMatchingServices(ctx, cs, report, t.Namespace, deploy.Spec.Selector.MatchLabels)
	}

	// Collect deployment events.
	collectEvents(ctx, cs, report, t.Namespace, "Deployment", t.Name)

	// Compute overall status.
	computeStatus(report, desired, available)
	return report, nil
}

func diagnoseStatefulSet(ctx context.Context, cs kubernetes.Interface, report *DiagnoseReport) (*DiagnoseReport, error) {
	t := report.Target
	sts, err := cs.AppsV1().StatefulSets(t.Namespace).Get(ctx, t.Name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get statefulset %s/%s: %w", t.Namespace, t.Name, err)
	}

	desired := int32(1)
	if sts.Spec.Replicas != nil {
		desired = *sts.Spec.Replicas
	}
	ready := sts.Status.ReadyReplicas

	if ready < desired {
		severity := "warning"
		if ready == 0 {
			severity = "critical"
		}
		report.RootCauses = append(report.RootCauses, RootCause{
			Severity:    severity,
			Category:    "rollout",
			Title:       "StatefulSet replicas not ready",
			Detail:      fmt.Sprintf("Desired %d replicas, but only %d ready", desired, ready),
			Remediation: "StatefulSets roll out sequentially. Check if earlier pods are healthy before later ones can start.",
			Resource:    t,
		})
	}

	if sts.Spec.Selector != nil {
		pods, err := findPodsBySelector(ctx, cs, t.Namespace, sts.Spec.Selector.MatchLabels)
		if err != nil {
			return nil, fmt.Errorf("find pods for statefulset %s: %w", t.Name, err)
		}
		analyzePods(report, pods)
	}

	collectEvents(ctx, cs, report, t.Namespace, "StatefulSet", t.Name)
	computeStatus(report, desired, ready)
	return report, nil
}

func diagnoseDaemonSet(ctx context.Context, cs kubernetes.Interface, report *DiagnoseReport) (*DiagnoseReport, error) {
	t := report.Target
	ds, err := cs.AppsV1().DaemonSets(t.Namespace).Get(ctx, t.Name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get daemonset %s/%s: %w", t.Namespace, t.Name, err)
	}

	desired := ds.Status.DesiredNumberScheduled
	ready := ds.Status.NumberReady

	if ds.Status.NumberUnavailable > 0 {
		report.RootCauses = append(report.RootCauses, RootCause{
			Severity:    "warning",
			Category:    "rollout",
			Title:       "DaemonSet has unavailable pods",
			Detail:      fmt.Sprintf("%d of %d desired pods are unavailable", ds.Status.NumberUnavailable, desired),
			Remediation: "Check node taints, tolerations, and pod scheduling constraints.",
			Resource:    t,
		})
	}

	if ds.Spec.Selector != nil {
		pods, err := findPodsBySelector(ctx, cs, t.Namespace, ds.Spec.Selector.MatchLabels)
		if err != nil {
			return nil, fmt.Errorf("find pods for daemonset %s: %w", t.Name, err)
		}
		analyzePods(report, pods)
	}

	collectEvents(ctx, cs, report, t.Namespace, "DaemonSet", t.Name)
	computeStatus(report, desired, ready)
	return report, nil
}

func diagnosePod(ctx context.Context, cs kubernetes.Interface, report *DiagnoseReport) (*DiagnoseReport, error) {
	t := report.Target
	pod, err := cs.CoreV1().Pods(t.Namespace).Get(ctx, t.Name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get pod %s/%s: %w", t.Namespace, t.Name, err)
	}

	analyzePods(report, []corev1.Pod{*pod})
	collectEvents(ctx, cs, report, t.Namespace, "Pod", t.Name)

	if pod.Status.Phase == corev1.PodRunning {
		allReady := true
		for _, cs := range pod.Status.ContainerStatuses {
			if !cs.Ready {
				allReady = false
				break
			}
		}
		if allReady {
			report.Status = "healthy"
			report.Summary = "Pod is running and all containers are ready"
		} else {
			report.Status = "degraded"
			report.Summary = "Pod is running but not all containers are ready"
		}
	} else {
		report.Status = "failing"
		report.Summary = fmt.Sprintf("Pod is in %s phase", pod.Status.Phase)
	}

	return report, nil
}

func diagnoseService(ctx context.Context, cs kubernetes.Interface, report *DiagnoseReport) (*DiagnoseReport, error) {
	t := report.Target
	svc, err := cs.CoreV1().Services(t.Namespace).Get(ctx, t.Name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get service %s/%s: %w", t.Namespace, t.Name, err)
	}

	if len(svc.Spec.Selector) == 0 {
		report.RootCauses = append(report.RootCauses, RootCause{
			Severity:    "warning",
			Category:    "networking",
			Title:       "Service has no selector",
			Detail:      "This service doesn't select any pods. It may use manual Endpoints or an ExternalName.",
			Remediation: "If this is unintentional, add a selector matching your pod labels.",
			Resource:    t,
		})
	} else {
		// Find pods matching the selector.
		pods, err := findPodsBySelector(ctx, cs, t.Namespace, svc.Spec.Selector)
		if err != nil {
			return nil, fmt.Errorf("find pods for service %s: %w", t.Name, err)
		}

		if len(pods) == 0 {
			report.RootCauses = append(report.RootCauses, RootCause{
				Severity:    "critical",
				Category:    "networking",
				Title:       "No pods match the service selector",
				Detail:      fmt.Sprintf("Selector %v matches 0 pods", svc.Spec.Selector),
				Remediation: "Verify pod labels match the service selector. Check if pods exist in the same namespace.",
				Resource:    t,
			})
		} else {
			analyzePods(report, pods)
		}

		// Check endpoints.
		checkServiceEndpoints(ctx, cs, report, t.Namespace, t.Name, len(pods))
	}

	collectEvents(ctx, cs, report, t.Namespace, "Service", t.Name)

	if len(report.RootCauses) == 0 {
		report.Status = "healthy"
		report.Summary = "Service is healthy with active endpoints"
	} else {
		hasCritical := false
		for _, rc := range report.RootCauses {
			if rc.Severity == "critical" {
				hasCritical = true
				break
			}
		}
		if hasCritical {
			report.Status = "failing"
			report.Summary = "Service has critical connectivity issues"
		} else {
			report.Status = "degraded"
			report.Summary = "Service has warnings"
		}
	}

	return report, nil
}

func diagnoseJob(ctx context.Context, cs kubernetes.Interface, report *DiagnoseReport) (*DiagnoseReport, error) {
	t := report.Target
	job, err := cs.BatchV1().Jobs(t.Namespace).Get(ctx, t.Name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get job %s/%s: %w", t.Namespace, t.Name, err)
	}

	if job.Status.Failed > 0 {
		report.RootCauses = append(report.RootCauses, RootCause{
			Severity:    "warning",
			Category:    "crash",
			Title:       "Job has failed pods",
			Detail:      fmt.Sprintf("%d pods have failed, %d succeeded", job.Status.Failed, job.Status.Succeeded),
			Remediation: "Check pod logs for the failure reason. Consider increasing backoffLimit.",
			Resource:    t,
		})
	}

	if job.Spec.Selector != nil {
		pods, err := findPodsBySelector(ctx, cs, t.Namespace, job.Spec.Selector.MatchLabels)
		if err != nil {
			return nil, fmt.Errorf("find pods for job %s: %w", t.Name, err)
		}
		analyzePods(report, pods)
	}

	collectEvents(ctx, cs, report, t.Namespace, "Job", t.Name)

	for _, cond := range job.Status.Conditions {
		if cond.Type == "Complete" && cond.Status == corev1.ConditionTrue {
			report.Status = "healthy"
			report.Summary = "Job completed successfully"
			return report, nil
		}
		if cond.Type == "Failed" && cond.Status == corev1.ConditionTrue {
			report.Status = "failing"
			report.Summary = fmt.Sprintf("Job failed: %s", cond.Message)
			return report, nil
		}
	}

	if job.Status.Active > 0 {
		report.Status = "healthy"
		report.Summary = fmt.Sprintf("Job is running (%d active pods)", job.Status.Active)
	} else {
		report.Status = "degraded"
		report.Summary = "Job has no active pods"
	}

	return report, nil
}

func findPodsBySelector(ctx context.Context, cs kubernetes.Interface, namespace string, sel map[string]string) ([]corev1.Pod, error) {
	labelSelector := labels.SelectorFromSet(sel).String()
	podList, err := cs.CoreV1().Pods(namespace).List(ctx, metav1.ListOptions{
		LabelSelector: labelSelector,
	})
	if err != nil {
		return nil, err
	}
	return podList.Items, nil
}

func analyzePods(report *DiagnoseReport, pods []corev1.Pod) {
	for i := range pods {
		pod := &pods[i]
		pd := PodDiagnostic{
			Name:     pod.Name,
			Phase:    string(pod.Status.Phase),
			NodeName: pod.Spec.NodeName,
			Age:      formatAge(pod.CreationTimestamp.Time),
		}

		allReady := true

		// Analyze containers.
		for _, cs := range pod.Status.ContainerStatuses {
			cd := ContainerDiagnostic{
				Name:         cs.Name,
				Image:        cs.Image,
				Ready:        cs.Ready,
				RestartCount: cs.RestartCount,
			}

			if !cs.Ready {
				allReady = false
			}

			if cs.State.Running != nil {
				cd.State = "running"
			} else if cs.State.Waiting != nil {
				cd.State = "waiting"
				cd.Reason = cs.State.Waiting.Reason
				cd.Message = cs.State.Waiting.Message
				analyzeWaitingContainer(report, pod, &cs)
			} else if cs.State.Terminated != nil {
				cd.State = "terminated"
				cd.Reason = cs.State.Terminated.Reason
				cd.Message = cs.State.Terminated.Message
				cd.ExitCode = &cs.State.Terminated.ExitCode
				analyzeTerminatedContainer(report, pod, &cs)
			}

			pd.Containers = append(pd.Containers, cd)
		}

		// As the pod list counts them (kubectl get pods): native sidecars too.
		pd.RestartCount = podstatus.Of(pod, time.Now()).Restarts
		pd.Ready = allReady

		// Pod conditions.
		for _, cond := range pod.Status.Conditions {
			pd.Conditions = append(pd.Conditions, ConditionDiagnostic{
				Type:    string(cond.Type),
				Status:  string(cond.Status),
				Reason:  cond.Reason,
				Message: cond.Message,
			})

			// Detect scheduling issues.
			if cond.Type == corev1.PodScheduled && cond.Status == corev1.ConditionFalse {
				report.RootCauses = append(report.RootCauses, RootCause{
					Severity:    "critical",
					Category:    "scheduling",
					Title:       "Pod cannot be scheduled",
					Detail:      fmt.Sprintf("Reason: %s - %s", cond.Reason, cond.Message),
					Remediation: suggestSchedulingFix(cond.Reason, cond.Message),
					Resource:    DiagnoseTarget{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace},
				})
			}
		}

		// Detect pending pods.
		if pod.Status.Phase == corev1.PodPending && pod.Spec.NodeName == "" {
			alreadyReported := false
			for _, rc := range report.RootCauses {
				if rc.Category == "scheduling" && rc.Resource.Name == pod.Name {
					alreadyReported = true
					break
				}
			}
			if !alreadyReported {
				report.RootCauses = append(report.RootCauses, RootCause{
					Severity:    "warning",
					Category:    "scheduling",
					Title:       "Pod stuck in Pending",
					Detail:      fmt.Sprintf("Pod %s has no assigned node", pod.Name),
					Remediation: "Check resource requests, node capacity, taints, and tolerations.",
					Resource:    DiagnoseTarget{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace},
				})
			}
		}

		report.PodStatuses = append(report.PodStatuses, pd)
	}
}

func analyzeWaitingContainer(report *DiagnoseReport, pod *corev1.Pod, cs *corev1.ContainerStatus) {
	reason := cs.State.Waiting.Reason
	msg := cs.State.Waiting.Message
	target := DiagnoseTarget{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace}

	switch reason {
	case "CrashLoopBackOff":
		report.RootCauses = append(report.RootCauses, RootCause{
			Severity:    "critical",
			Category:    "crash",
			Title:       fmt.Sprintf("Container '%s' is crash-looping", cs.Name),
			Detail:      fmt.Sprintf("Restarted %d times. The container starts, crashes, and restarts in a loop.", cs.RestartCount),
			Remediation: "1. Check container logs: `kubectl logs -p` for previous crash output\n2. Verify the entrypoint/command is correct\n3. Check if the app needs environment variables or config\n4. Look for OOMKilled in terminated state (needs more memory)",
			Resource:    target,
		})
	case "ImagePullBackOff", "ErrImagePull":
		report.RootCauses = append(report.RootCauses, RootCause{
			Severity:    "critical",
			Category:    "image",
			Title:       fmt.Sprintf("Cannot pull image for '%s'", cs.Name),
			Detail:      fmt.Sprintf("Image: %s - %s", cs.Image, msg),
			Remediation: "1. Verify the image name and tag exist\n2. Check registry credentials (imagePullSecrets)\n3. Ensure the node can reach the registry\n4. Try `docker pull` manually to test",
			Resource:    target,
		})
	case "CreateContainerConfigError":
		report.RootCauses = append(report.RootCauses, RootCause{
			Severity:    "critical",
			Category:    "configuration",
			Title:       fmt.Sprintf("Container '%s' has a configuration error", cs.Name),
			Detail:      msg,
			Remediation: "Check that referenced ConfigMaps, Secrets, and volumes exist and are accessible.",
			Resource:    target,
		})
	case "CreateContainerError":
		report.RootCauses = append(report.RootCauses, RootCause{
			Severity:    "critical",
			Category:    "configuration",
			Title:       fmt.Sprintf("Cannot create container '%s'", cs.Name),
			Detail:      msg,
			Remediation: "Check container spec for security context issues, missing volumes, or invalid port configurations.",
			Resource:    target,
		})
	default:
		if reason != "" && reason != "ContainerCreating" && reason != "PodInitializing" {
			report.RootCauses = append(report.RootCauses, RootCause{
				Severity:    "warning",
				Category:    "configuration",
				Title:       fmt.Sprintf("Container '%s' is waiting: %s", cs.Name, reason),
				Detail:      msg,
				Remediation: "Investigate the waiting reason. It may resolve on its own or indicate a configuration problem.",
				Resource:    target,
			})
		}
	}
}

func analyzeTerminatedContainer(report *DiagnoseReport, pod *corev1.Pod, cs *corev1.ContainerStatus) {
	reason := cs.State.Terminated.Reason
	exitCode := cs.State.Terminated.ExitCode
	target := DiagnoseTarget{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace}

	if reason == "OOMKilled" {
		report.RootCauses = append(report.RootCauses, RootCause{
			Severity:    "critical",
			Category:    "resources",
			Title:       fmt.Sprintf("Container '%s' was OOMKilled", cs.Name),
			Detail:      "The container was killed because it exceeded its memory limit.",
			Remediation: "1. Increase the memory limit in the pod spec\n2. Profile the application to find memory leaks\n3. Check `resources.limits.memory` and consider setting it 20-30%% above normal usage",
			Resource:    target,
		})
	} else if exitCode != 0 {
		report.RootCauses = append(report.RootCauses, RootCause{
			Severity:    "warning",
			Category:    "crash",
			Title:       fmt.Sprintf("Container '%s' exited with code %d", cs.Name, exitCode),
			Detail:      suggestExitCode(exitCode),
			Remediation: "Check container logs with `kubectl logs` for error messages. Exit code 1 usually means an application error.",
			Resource:    target,
		})
	}
}

func suggestExitCode(code int32) string {
	switch code {
	case 1:
		return "Exit code 1: Generic application error. Check application logs."
	case 2:
		return "Exit code 2: Shell builtin misuse or command not found."
	case 126:
		return "Exit code 126: Command found but not executable. Check file permissions."
	case 127:
		return "Exit code 127: Command not found. Verify the entrypoint/command path."
	case 128:
		return "Exit code 128: Invalid exit code from container."
	case 137:
		return "Exit code 137 (SIGKILL): Container was forcefully killed - likely OOMKilled or preempted."
	case 139:
		return "Exit code 139 (SIGSEGV): Segmentation fault. The application crashed with a memory access violation."
	case 143:
		return "Exit code 143 (SIGTERM): Container received a termination signal - graceful shutdown or preemption."
	default:
		if code > 128 {
			return fmt.Sprintf("Exit code %d (signal %d): Container terminated by signal.", code, code-128)
		}
		return fmt.Sprintf("Exit code %d: Non-zero exit indicates an error.", code)
	}
}

func suggestSchedulingFix(reason, message string) string {
	lower := strings.ToLower(message)
	switch {
	case strings.Contains(lower, "insufficient cpu"):
		return "Insufficient CPU on available nodes. Either reduce CPU requests, add nodes, or evict lower-priority workloads."
	case strings.Contains(lower, "insufficient memory"):
		return "Insufficient memory on available nodes. Either reduce memory requests, add nodes, or evict lower-priority workloads."
	case strings.Contains(lower, "didn't match pod anti-affinity"):
		return "Pod anti-affinity rules prevent scheduling. Check podAntiAffinity configuration or add more nodes."
	case strings.Contains(lower, "taints"):
		return "Node taints are blocking scheduling. Add matching tolerations to the pod spec."
	case strings.Contains(lower, "node affinity"):
		return "Node affinity or nodeSelector doesn't match any available nodes. Relax the constraints or label nodes."
	case strings.Contains(lower, "persistentvolumeclaim"):
		return "A PVC is not bound. Check PVC status and available PersistentVolumes or StorageClass provisioner."
	default:
		return "Check node capacity, taints/tolerations, affinity rules, and resource requests."
	}
}

func collectEvents(ctx context.Context, cs kubernetes.Interface, report *DiagnoseReport, namespace, kind, name string) {
	// Collect events for the resource and its pods.
	fieldSelector := fmt.Sprintf("involvedObject.name=%s,involvedObject.kind=%s", name, kind)
	events, err := cs.CoreV1().Events(namespace).List(ctx, metav1.ListOptions{
		FieldSelector: fieldSelector,
	})
	if err != nil {
		return // non-fatal
	}

	for i := range events.Items {
		report.Timeline = append(report.Timeline, diagnoseEvent(&events.Items[i]))
	}

	// Also collect events for the pods in the report.
	for _, pd := range report.PodStatuses {
		podFieldSelector := fmt.Sprintf("involvedObject.name=%s,involvedObject.kind=Pod", pd.Name)
		podEvents, err := cs.CoreV1().Events(namespace).List(ctx, metav1.ListOptions{
			FieldSelector: podFieldSelector,
		})
		if err != nil {
			continue
		}
		for i := range podEvents.Items {
			report.Timeline = append(report.Timeline, diagnoseEvent(&podEvents.Items[i]))
		}
	}

	// Sort timeline chronologically (newest first).
	sort.Slice(report.Timeline, func(i, j int) bool {
		return report.Timeline[i].Time.After(report.Timeline[j].Time)
	})

	// Limit to most recent 50 events.
	if len(report.Timeline) > 50 {
		report.Timeline = report.Timeline[:50]
	}
}

// diagnoseEvent is ev on the report's timeline, at its latest occurrence,
// which an event written through events.k8s.io keeps in its series.
func diagnoseEvent(ev *corev1.Event) TimelineEvent {
	return TimelineEvent{
		Time:    eventLastTime(*ev),
		Type:    ev.Type,
		Reason:  ev.Reason,
		Message: ev.Message,
		Source:  eventActor(ev),
	}
}

func checkMatchingServices(ctx context.Context, cs kubernetes.Interface, report *DiagnoseReport, namespace string, podLabels map[string]string) {
	services, err := cs.CoreV1().Services(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return
	}

	for _, svc := range services.Items {
		if len(svc.Spec.Selector) == 0 {
			continue
		}
		if podstatus.ServiceSelects(svc.Spec.Selector, podLabels) {
			sd := &ServiceDiagnostic{
				ServiceName: svc.Name,
				Healthy:     true,
			}

			// Check endpoints.
			counts, err := k8s.ServiceEndpointCounts(ctx, cs, namespace, svc.Name)
			if err == nil {
				sd.ReadyEndpoints = counts.Ready
				sd.TotalEndpoints = counts.Total()
				if sd.ReadyEndpoints == 0 {
					sd.Healthy = false
					sd.Issues = append(sd.Issues, "No ready endpoints - traffic will not be routed to any pod")
				}
				if sd.TotalEndpoints > sd.ReadyEndpoints {
					sd.Issues = append(sd.Issues, fmt.Sprintf("%d of %d endpoints are not ready", sd.TotalEndpoints-sd.ReadyEndpoints, sd.TotalEndpoints))
				}
			} else {
				sd.Healthy = false
				sd.Issues = append(sd.Issues, "Could not fetch endpoints")
			}

			report.ServiceCheck = sd
			break // report first matching service
		}
	}
}

func checkServiceEndpoints(ctx context.Context, cs kubernetes.Interface, report *DiagnoseReport, namespace, svcName string, podCount int) {
	counts, err := k8s.ServiceEndpointCounts(ctx, cs, namespace, svcName)
	if err != nil {
		report.ServiceCheck = &ServiceDiagnostic{
			ServiceName: svcName,
			Healthy:     false,
			Issues:      []string{"Could not read the Service's endpoints"},
		}
		return
	}

	sd := &ServiceDiagnostic{
		ServiceName:    svcName,
		Healthy:        true,
		ReadyEndpoints: counts.Ready,
		TotalEndpoints: counts.Total(),
	}

	if sd.ReadyEndpoints == 0 {
		sd.Healthy = false
		sd.Issues = append(sd.Issues, "No ready endpoints - service is not routing traffic")
		if podCount > 0 {
			sd.Issues = append(sd.Issues, fmt.Sprintf("%d matching pods exist but none have ready endpoints (check readiness probes)", podCount))
		}
	}

	report.ServiceCheck = sd
}

func computeStatus(report *DiagnoseReport, desired, ready int32) {
	if len(report.RootCauses) == 0 {
		report.Status = "healthy"
		report.Summary = fmt.Sprintf("All %d replicas are healthy", desired)
		return
	}

	hasCritical := false
	for _, rc := range report.RootCauses {
		if rc.Severity == "critical" {
			hasCritical = true
			break
		}
	}

	if hasCritical || ready == 0 {
		report.Status = "failing"
		report.Summary = report.RootCauses[0].Title
	} else {
		report.Status = "degraded"
		report.Summary = fmt.Sprintf("%d of %d replicas healthy; %d issue(s) found", ready, desired, len(report.RootCauses))
	}
}

func formatAge(t time.Time) string {
	d := time.Since(t)
	switch {
	case d < time.Minute:
		return fmt.Sprintf("%ds", int(d.Seconds()))
	case d < time.Hour:
		return fmt.Sprintf("%dm", int(d.Minutes()))
	case d < 24*time.Hour:
		return fmt.Sprintf("%dh", int(d.Hours()))
	default:
		return fmt.Sprintf("%dd", int(d.Hours()/24))
	}
}
