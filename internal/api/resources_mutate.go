// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//
// All mutating operations in this file use the KubeGlass service account or
// impersonated clientsets where RBAC enforcement is required. Every mutating
// handler logs the user, resource type, name, and namespace at Info level for
// audit trail purposes.

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	autoscalingv1 "k8s.io/api/autoscaling/v1"
	batchv1 "k8s.io/api/batch/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/utils/ptr"
)

const (
	// revisionAnnotation is the standard Kubernetes annotation used by the deployment
	// controller to track ReplicaSet revision numbers.
	revisionAnnotation = "deployment.kubernetes.io/revision"
)

// handleRestartResource performs a rolling restart of a Deployment or StatefulSet.
//
// POST /api/v1/namespaces/{namespace}/{resource}/{name}/restart
//
// The restart is implemented by patching the pod template annotations with the
// current timestamp. This triggers a rolling update because the pod template
// hash changes, forcing Kubernetes to create new pods.
//
// This is the same mechanism used by `kubectl rollout restart`.
//
// Supported resource types: deployments, statefulsets.
func (h *Handler) handleRestartResource(w http.ResponseWriter, r *http.Request) {
	namespace, ok := requirePathVar(w, r, "namespace")
	if !ok {
		return
	}
	resource, ok := requirePathVar(w, r, "resource")
	if !ok {
		return
	}
	name, ok := requirePathVar(w, r, "name")
	if !ok {
		return
	}
	userID, _ := getUserFromContext(r)

	if err := validateK8sNamespace(namespace); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_namespace", err.Error())
		return
	}
	if err := validateResourceName(name); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}

	h.logger.Info().
		Str("user", userID).
		Str("namespace", namespace).
		Str("resource", resource).
		Str("name", name).
		Msg("Restarting resource")

	// The patch adds/updates the kubectl.kubernetes.io/restartedAt annotation
	// on the pod template. This is the idiomatic way to trigger a rolling restart.
	restartPatch := fmt.Sprintf(
		`{"spec":{"template":{"metadata":{"annotations":{"kubectl.kubernetes.io/restartedAt":"%s"}}}}}`,
		time.Now().Format(time.RFC3339),
	)
	patchBytes := []byte(restartPatch)

	// Use the impersonated clientset so the Kubernetes API server enforces
	// the caller's RBAC permissions instead of the KubeGlass service account.
	clientset := h.kubeManager.Request(r.Context()).Clientset

	switch strings.ToLower(resource) {
	case "deployments":
		dep, err := clientset.AppsV1().Deployments(namespace).Get(r.Context(), name, metav1.GetOptions{})
		if err != nil {
			formatResourceError(w, r, err, "deployment", name)
			return
		}
		if dep.Spec.Paused {
			writeDeploymentPaused(w, r, name, "restart")
			return
		}
		_, err = clientset.AppsV1().Deployments(namespace).Patch(
			r.Context(), name, types.StrategicMergePatchType, patchBytes, metav1.PatchOptions{},
		)
		if err != nil {
			formatResourceError(w, r, err, "deployment", name)
			return
		}

	case "statefulsets":
		_, err := clientset.AppsV1().StatefulSets(namespace).Patch(
			r.Context(), name, types.StrategicMergePatchType, patchBytes, metav1.PatchOptions{},
		)
		if err != nil {
			formatResourceError(w, r, err, "statefulset", name)
			return
		}

	case "daemonsets":
		_, err := clientset.AppsV1().DaemonSets(namespace).Patch(
			r.Context(), name, types.StrategicMergePatchType, patchBytes, metav1.PatchOptions{},
		)
		if err != nil {
			formatResourceError(w, r, err, "daemonset", name)
			return
		}

	default:
		writeError(w, r, http.StatusBadRequest, "unsupported_resource",
			fmt.Sprintf("restart is not supported for resource type %q; supported: deployments, statefulsets, daemonsets", resource))
		return
	}

	h.logger.Info().
		Str("user", userID).
		Str("namespace", namespace).
		Str("resource", resource).
		Str("name", name).
		Msg("Resource restart initiated")

	writeJSON(w, http.StatusOK, Response{
		Data: map[string]string{
			"status":  "restarting",
			"message": fmt.Sprintf("%s/%s restart initiated", resource, name),
		},
	})
}

// writeDeploymentPaused refuses a restart or a rollback of a paused
// Deployment, as kubectl rollout restart and undo do: its controller makes
// no new ReplicaSet while it is paused, so the change would wait, unseen,
// until someone resumes it.
func writeDeploymentPaused(w http.ResponseWriter, r *http.Request, name, change string) {
	writeError(w, r, http.StatusConflict, ErrCodeDeploymentPaused,
		fmt.Sprintf("deployment %q is paused, so a %s would wait until it is resumed; resume it first (kubectl rollout resume deployment/%s)", name, change, name))
}

// ScaleRequest is the JSON body for scale operations.
type ScaleRequest struct {
	// Replicas is the desired number of replicas. Must be >= 0.
	Replicas int32 `json:"replicas"`
}

// handleScaleResource scales a Deployment, StatefulSet, or ReplicaSet to the
// specified number of replicas.
//
// PUT /api/v1/namespaces/{namespace}/{resource}/{name}/scale
//
// Request body: {"replicas": N}
//
// Supported resource types: deployments, statefulsets, replicasets.
func (h *Handler) handleScaleResource(w http.ResponseWriter, r *http.Request) {
	namespace, ok := requirePathVar(w, r, "namespace")
	if !ok {
		return
	}
	resource, ok := requirePathVar(w, r, "resource")
	if !ok {
		return
	}
	name, ok := requirePathVar(w, r, "name")
	if !ok {
		return
	}
	userID, _ := getUserFromContext(r)

	if err := validateK8sNamespace(namespace); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_namespace", err.Error())
		return
	}
	if err := validateResourceName(name); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}

	var req ScaleRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, h.config.MaxRequestBodySize)).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_body",
			"request body must be JSON with a 'replicas' field")
		return
	}

	if req.Replicas < 0 {
		writeError(w, r, http.StatusBadRequest, "invalid_replicas",
			"replicas must be >= 0")
		return
	}

	h.logger.Info().
		Str("user", userID).
		Str("namespace", namespace).
		Str("resource", resource).
		Str("name", name).
		Int32("replicas", req.Replicas).
		Msg("Scaling resource")

	// Scale through the scale subresource, as kubectl scale does, so the
	// caller needs update on <kind>/scale (what the UI checks), not on the
	// whole object. A Scale without a resourceVersion sets the replicas
	// whatever changed in between. The impersonated clientset makes the API
	// server enforce the caller's RBAC instead of KubeGlass's.
	clientset := h.kubeManager.Request(r.Context()).Clientset
	scale := &autoscalingv1.Scale{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: namespace},
		Spec:       autoscalingv1.ScaleSpec{Replicas: req.Replicas},
	}
	var err error
	kind := ""
	switch strings.ToLower(resource) {
	case "deployments":
		kind = "deployment"
		_, err = clientset.AppsV1().Deployments(namespace).UpdateScale(r.Context(), name, scale, metav1.UpdateOptions{})
	case "statefulsets":
		kind = "statefulset"
		_, err = clientset.AppsV1().StatefulSets(namespace).UpdateScale(r.Context(), name, scale, metav1.UpdateOptions{})
	case "replicasets":
		kind = "replicaset"
		_, err = clientset.AppsV1().ReplicaSets(namespace).UpdateScale(r.Context(), name, scale, metav1.UpdateOptions{})
	default:
		writeError(w, r, http.StatusBadRequest, "unsupported_resource",
			fmt.Sprintf("scale is not supported for resource type %q; supported: deployments, statefulsets, replicasets", resource))
		return
	}
	if err != nil {
		formatResourceError(w, r, err, kind, name)
		return
	}

	writeJSON(w, http.StatusOK, Response{
		Data: map[string]any{
			"status":   "scaled",
			"replicas": req.Replicas,
			"message":  fmt.Sprintf("%s/%s scaled to %d replicas", resource, name, req.Replicas),
		},
	})
}

// YAMLApplyRequest is the JSON body for YAML apply operations.
type YAMLApplyRequest struct {
	// YAML is the raw YAML manifest to apply.
	YAML string `json:"yaml"`

	// Base is the YAML the edit started from, as the editor loaded it.
	// With it, only what changed from Base to YAML is sent, as a patch
	// (see applyYAMLEdit); without it, YAML replaces the object.
	Base string `json:"base,omitempty"`

	// Overwrite sends the edit even where the object changed the same
	// fields since Base; the edit's values win there.
	Overwrite bool `json:"overwrite,omitempty"`

	// Rebase changes nothing: the answer is the object as it is now and
	// the edit moved onto it (EditRebase).
	Rebase bool `json:"rebase,omitempty"`
}

// checkBodyPathMismatch validates that the YAML body's name and namespace
// (when set) match the URL path values. Returns true if OK, false if an
// error response was written.
func checkBodyPathMismatch(w http.ResponseWriter, r *http.Request, bodyName, bodyNamespace, pathName, pathNamespace string) bool {
	if bodyName != "" && bodyName != pathName {
		writeError(w, r, http.StatusBadRequest, "name_mismatch",
			fmt.Sprintf("YAML body name %q does not match URL path name %q", bodyName, pathName))
		return false
	}
	if bodyNamespace != "" && bodyNamespace != pathNamespace {
		writeError(w, r, http.StatusBadRequest, "namespace_mismatch",
			fmt.Sprintf("YAML body namespace %q does not match URL path namespace %q", bodyNamespace, pathNamespace))
		return false
	}
	return true
}

// RollbackRequest is the JSON body for the deployment rollback operation.
type RollbackRequest struct {
	// Revision is the revision to rollback to. 0 means rollback to the previous revision.
	Revision int64 `json:"revision"`
}

// handleRollbackDeployment performs a rollback of a Deployment to a previous revision.
//
// POST /api/v1/namespaces/{namespace}/deployments/{name}/rollback
//
// Request body (optional): {"revision": 0}
//
// Revision 0, or none, is the revision before the current one; N is revision
// N, as kubectl rollout undo --to-revision takes it.
//
// Deployments only: a Deployment's revisions are its ReplicaSets.
// StatefulSets and DaemonSets keep theirs in ControllerRevisions, which this
// handler doesn't read.
func (h *Handler) handleRollbackDeployment(w http.ResponseWriter, r *http.Request) {
	namespace, ok := requirePathVar(w, r, "namespace")
	if !ok {
		return
	}
	name, ok := requirePathVar(w, r, "name")
	if !ok {
		return
	}
	userID, _ := getUserFromContext(r)

	if err := validateK8sNamespace(namespace); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_namespace", err.Error())
		return
	}
	if err := validateResourceName(name); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_name", err.Error())
		return
	}

	// Parse optional request body.
	var req RollbackRequest
	if r.ContentLength > 0 {
		if err := json.NewDecoder(io.LimitReader(r.Body, h.config.MaxRequestBodySize)).Decode(&req); err != nil {
			h.logger.Error().Err(err).Msg("Failed to decode rollback request body")
			writeError(w, r, http.StatusBadRequest, "invalid_body", "malformed rollback request")
			return
		}
	}

	h.logger.Info().
		Str("user", userID).
		Str("namespace", namespace).
		Str("deployment", name).
		Int64("target_revision", req.Revision).
		Msg("Rolling back deployment")

	// Use the impersonated clientset so the Kubernetes API server enforces
	// the caller's RBAC permissions instead of the KubeGlass service account.
	clientset := h.kubeManager.Request(r.Context()).Clientset
	ctx := r.Context()

	// get the deployment.
	deployment, err := clientset.AppsV1().Deployments(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		formatResourceError(w, r, err, "deployment", name)
		return
	}
	if deployment.Spec.Paused {
		writeDeploymentPaused(w, r, name, "rollback")
		return
	}

	// list ReplicaSets matching the deployment's label selector.
	// Using the selector narrows the list to only relevant ReplicaSets,
	// avoiding a full namespace scan in namespaces with many ReplicaSets.
	// We then filter by OwnerReference to ensure they belong to this deployment.
	labelSelector, err := metav1.LabelSelectorAsSelector(deployment.Spec.Selector)
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "selector_error",
			"failed to parse deployment label selector")
		return
	}
	allRS, err := clientset.AppsV1().ReplicaSets(namespace).List(ctx, metav1.ListOptions{
		LabelSelector: labelSelector.String(),
	})
	if err != nil {
		formatResourceError(w, r, err, "replicasets", "")
		return
	}

	// Filter ReplicaSets owned by this deployment.
	var ownedRS []appsv1.ReplicaSet
	for _, rs := range allRS.Items {
		for _, ownerRef := range rs.OwnerReferences {
			if ownerRef.Kind == "Deployment" && ownerRef.Name == deployment.Name && ownerRef.UID == deployment.UID {
				ownedRS = append(ownedRS, rs)
				break
			}
		}
	}

	if len(ownedRS) < 2 {
		writeError(w, r, http.StatusBadRequest, "no_rollback_target",
			"deployment has fewer than 2 ReplicaSets - no previous revision available to rollback to")
		return
	}

	// filter out ReplicaSets with unparseable revision annotations
	// and sort by revision (descending).
	var parsedRS []appsv1.ReplicaSet
	for i := range ownedRS {
		revStr := ownedRS[i].Annotations[revisionAnnotation]
		if _, err := strconv.ParseInt(revStr, 10, 64); err != nil {
			h.logger.Warn().
				Str("replicaset", ownedRS[i].Name).
				Str("annotation", revStr).
				Err(err).
				Msg("Skipping ReplicaSet with unparseable revision annotation")
			continue
		}
		parsedRS = append(parsedRS, ownedRS[i])
	}
	ownedRS = parsedRS

	sort.Slice(ownedRS, func(i, j int) bool {
		riStr := ownedRS[i].Annotations[revisionAnnotation]
		rjStr := ownedRS[j].Annotations[revisionAnnotation]
		ri, _ := strconv.ParseInt(riStr, 10, 64)
		rj, _ := strconv.ParseInt(rjStr, 10, 64)
		return ri > rj
	})

	// find the target ReplicaSet.
	var targetRS *appsv1.ReplicaSet

	if req.Revision == 0 {
		// Revision 0 means "previous" - the second-highest revision.
		if len(ownedRS) >= 2 {
			targetRS = &ownedRS[1]
		}
	} else {
		// Find the RS with the specific revision number.
		for i := range ownedRS {
			revStr := ownedRS[i].Annotations[revisionAnnotation]
			rev, _ := strconv.ParseInt(revStr, 10, 64)
			if rev == req.Revision {
				targetRS = &ownedRS[i]
				break
			}
		}
	}

	if targetRS == nil {
		writeError(w, r, http.StatusNotFound, "revision_not_found",
			fmt.Sprintf("revision %d not found for deployment %q", req.Revision, name))
		return
	}

	targetRevision := targetRS.Annotations[revisionAnnotation]

	h.logger.Info().
		Str("user", userID).
		Str("namespace", namespace).
		Str("deployment", name).
		Str("target_revision", targetRevision).
		Str("target_rs", targetRS.Name).
		Msg("Found rollback target ReplicaSet")

	if targetRevision == deployment.Annotations[revisionAnnotation] {
		writeError(w, r, http.StatusConflict, "already_current",
			fmt.Sprintf("deployment %q already runs revision %s", name, targetRevision))
		return
	}

	// Replace the pod template with the target ReplicaSet's, as kubectl
	// rollout undo does. A strategic merge would merge lists such as env
	// with the current template and could leave it unchanged. The
	// ReplicaSet's pod-template-hash label belongs to that ReplicaSet.
	template := targetRS.Spec.Template.DeepCopy()
	delete(template.Labels, appsv1.DefaultDeploymentUniqueLabelKey)
	patchBytes, err := json.Marshal([]map[string]any{{"op": "replace", "path": "/spec/template", "value": template}})
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, "internal_error",
			"failed to marshal rollback patch")
		return
	}

	_, err = clientset.AppsV1().Deployments(namespace).Patch(
		ctx, name, types.JSONPatchType, patchBytes, metav1.PatchOptions{},
	)
	if err != nil {
		formatResourceError(w, r, err, "deployment", name)
		return
	}

	h.logger.Info().
		Str("user", userID).
		Str("namespace", namespace).
		Str("deployment", name).
		Str("rolled_back_to_revision", targetRevision).
		Msg("Deployment rollback initiated")

	writeJSON(w, http.StatusOK, Response{
		Data: map[string]any{
			"status":           "rolled_back",
			"deployment":       name,
			"namespace":        namespace,
			"targetRevision":   targetRevision,
			"targetReplicaSet": targetRS.Name,
			"message":          fmt.Sprintf("Deployment %q rolled back to revision %s", name, targetRevision),
		},
	})
}

// handleTriggerCronJob creates a one-off Job from a CronJob's template,
// equivalent to `kubectl create job --from=cronjob/<name>`.
//
// POST /api/v1/namespaces/{namespace}/cronjobs/{name}/trigger
func (h *Handler) handleTriggerCronJob(w http.ResponseWriter, r *http.Request) {
	namespace, ok := requirePathVar(w, r, "namespace")
	if !ok {
		return
	}
	name, ok := requirePathVar(w, r, "name")
	if !ok {
		return
	}
	userID, _ := getUserFromContext(r)
	ctx := r.Context()
	clientset := h.kubeManager.Request(r.Context()).Clientset

	// Fetch the CronJob to get its template.
	cronJob, err := clientset.BatchV1().CronJobs(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		formatResourceError(w, r, err, "cronjob", name)
		return
	}

	// Create a Job from the CronJob's JobTemplate.
	jobName := manualJobName(name, time.Now())

	// As kubectl create job --from=cronjob makes it (createJobFromCronJob):
	// the template's labels and annotations, the instantiate annotation,
	// and the CronJob as its controller, which the CronJob controller needs
	// to count it in its history limits. Not metav1.NewControllerRef: its
	// BlockOwnerDeletion needs update on cronjobs/finalizers where the
	// OwnerReferencesPermissionEnforcement admission plugin is on, as on
	// OpenShift, which the edit role doesn't grant.
	labels := maps.Clone(cronJob.Spec.JobTemplate.Labels)
	if labels == nil {
		labels = map[string]string{}
	}
	labels["kubeglass.io/triggered-by"] = "manual"
	labels["kubeglass.io/cronjob"] = name
	annotations := map[string]string{"cronjob.kubernetes.io/instantiate": "manual"}
	maps.Copy(annotations, cronJob.Spec.JobTemplate.Annotations)
	job := &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:        jobName,
			Namespace:   namespace,
			Labels:      labels,
			Annotations: annotations,
			OwnerReferences: []metav1.OwnerReference{
				{
					APIVersion: "batch/v1",
					Kind:       "CronJob",
					Name:       cronJob.Name,
					UID:        cronJob.UID,
					Controller: ptr.To(true),
				},
			},
		},
		Spec: cronJob.Spec.JobTemplate.Spec,
	}

	created, err := clientset.BatchV1().Jobs(namespace).Create(ctx, job, metav1.CreateOptions{})
	if err != nil {
		formatResourceError(w, r, err, "job", jobName)
		return
	}

	h.logger.Info().
		Str("user", userID).
		Str("namespace", namespace).
		Str("cronjob", name).
		Str("job", created.Name).
		Msg("CronJob manually triggered")

	writeJSON(w, http.StatusOK, Response{
		Data: map[string]any{
			"status":    "triggered",
			"cronjob":   name,
			"job":       created.Name,
			"namespace": namespace,
			"message":   fmt.Sprintf("Job %q created from CronJob %q", created.Name, name),
		},
	})
}

// manualJobName is the name of a Job run by hand from cronJob at now:
// "<cronjob>-manual-<unix seconds>". A Job's name goes into its pods' job-name
// label, so it is at most 63 characters; a long CronJob name is cut to fit,
// never the time, so every run gets its own name.
func manualJobName(cronJob string, now time.Time) string {
	suffix := fmt.Sprintf("-manual-%d", now.Unix())
	if len(cronJob)+len(suffix) > validation.DNS1123LabelMaxLength {
		// A dot before the suffix's hyphen would make the name invalid.
		cronJob = strings.TrimRight(cronJob[:validation.DNS1123LabelMaxLength-len(suffix)], ".-")
	}
	return cronJob + suffix
}

// POST /api/v1/namespaces/{namespace}/cronjobs/{name}/suspend
func (h *Handler) handleSuspendCronJob(w http.ResponseWriter, r *http.Request) {
	h.setCronJobSuspend(w, r, true)
}

// POST /api/v1/namespaces/{namespace}/cronjobs/{name}/resume
func (h *Handler) handleResumeCronJob(w http.ResponseWriter, r *http.Request) {
	h.setCronJobSuspend(w, r, false)
}

func (h *Handler) setCronJobSuspend(w http.ResponseWriter, r *http.Request, suspend bool) {
	namespace, ok := requirePathVar(w, r, "namespace")
	if !ok {
		return
	}
	name, ok := requirePathVar(w, r, "name")
	if !ok {
		return
	}
	userID, _ := getUserFromContext(r)
	ctx := r.Context()
	clientset := h.kubeManager.Request(r.Context()).Clientset

	cronJob, err := clientset.BatchV1().CronJobs(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		formatResourceError(w, r, err, "cronjob", name)
		return
	}

	cronJob.Spec.Suspend = &suspend
	_, err = clientset.BatchV1().CronJobs(namespace).Update(ctx, cronJob, metav1.UpdateOptions{})
	if err != nil {
		formatResourceError(w, r, err, "cronjob", name)
		return
	}

	action := "suspended"
	if !suspend {
		action = "resumed"
	}

	h.logger.Info().
		Str("user", userID).
		Str("namespace", namespace).
		Str("cronjob", name).
		Str("action", action).
		Msg("CronJob suspend state changed")

	writeJSON(w, http.StatusOK, Response{
		Data: map[string]any{
			"status":    action,
			"cronjob":   name,
			"namespace": namespace,
			"suspended": suspend,
			"message":   fmt.Sprintf("CronJob %q %s", name, action),
		},
	})
}
