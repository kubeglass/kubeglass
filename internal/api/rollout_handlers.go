// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//
// Lists Argo Rollout CRDs and surfaces progressive-delivery status
// (canary weight, blue-green active/preview, step progress, analysis runs).
//

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
)

// RolloutStep represents a single step in a canary strategy.
type RolloutStep struct {
	// Type: "setWeight", "pause", "analysis", "setCanaryScale", "experiment"
	Type string `json:"type"`

	// Weight percentage (only for setWeight steps).
	Weight int `json:"weight,omitempty"`

	// Duration of a pause step (e.g. "5m"), empty for indefinite pause.
	Duration string `json:"duration,omitempty"`

	// Completed indicates whether this step has finished.
	Completed bool `json:"completed"`
}

// RolloutAnalysis represents an AnalysisRun associated with a Rollout.
type RolloutAnalysis struct {
	Name   string `json:"name"`
	Status string `json:"status"` // "Successful", "Failed", "Inconclusive", "Running", "Pending"
}

// RolloutInfo represents an Argo Rollout resource and its current state.
type RolloutInfo struct {
	Name             string            `json:"name"`
	Namespace        string            `json:"namespace"`
	Strategy         string            `json:"strategy"` // "canary" or "blueGreen"
	Status           string            `json:"status"`   // "Healthy", "Degraded", "Paused", "Progressing", "Unknown"
	Message          string            `json:"message,omitempty"`
	DesiredReplicas  int               `json:"desiredReplicas"`
	ReadyReplicas    int               `json:"readyReplicas"`
	UpdatedReplicas  int               `json:"updatedReplicas"`
	CurrentImage     string            `json:"currentImage,omitempty"`
	Revision         int               `json:"revision"`
	CurrentWeight    int               `json:"currentWeight,omitempty"`
	Steps            []RolloutStep     `json:"steps,omitempty"`
	CurrentStepIndex int               `json:"currentStepIndex"`
	ActiveSelector   string            `json:"activeSelector,omitempty"`
	PreviewSelector  string            `json:"previewSelector,omitempty"`
	ScaleDownDelay   string            `json:"scaleDownDelay,omitempty"`
	Analyses         []RolloutAnalysis `json:"analyses,omitempty"`
	CreatedAt        time.Time         `json:"createdAt"`
	Generation       int64             `json:"generation"`
	Labels           map[string]string `json:"labels,omitempty"`
}

// RolloutSummary contains aggregate stats for the dashboard header.
type RolloutSummary struct {
	Total       int            `json:"total"`
	ByStatus    map[string]int `json:"byStatus"`
	ByStrategy  map[string]int `json:"byStrategy"`
	Canary      int            `json:"canary"`
	BlueGreen   int            `json:"blueGreen"`
	Progressing int            `json:"progressing"`
	Paused      int            `json:"paused"`
}

// RolloutResponse is the JSON envelope for GET /rollouts.
type RolloutResponse struct {
	Rollouts []RolloutInfo  `json:"rollouts"`
	Summary  RolloutSummary `json:"summary"`
	// SkippedNamespaces are the namespaces asked about whose Rollouts the user may not list.
	SkippedNamespaces []string `json:"skippedNamespaces,omitempty"`
}

// RolloutHandler serves Argo Rollouts data.
type RolloutHandler struct {
	dynamicClient dynamic.Interface
	logger        zerolog.Logger
}

// NewRolloutHandler wires up rollout-management endpoints.
func NewRolloutHandler(dc dynamic.Interface) *RolloutHandler {
	return &RolloutHandler{
		dynamicClient: dc,
		logger:        log.With().Str("component", "api-rollouts").Logger(),
	}
}

// RegisterRoutes mounts rollout routes on the API router.
func (h *RolloutHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/rollouts", h.handleListRollouts)
	r.HandleFunc("POST /api/v1/rollouts/{namespace}/{name}/promote", h.handlePromoteRollout)
	r.HandleFunc("POST /api/v1/rollouts/{namespace}/{name}/abort", h.handleAbortRollout)
	r.HandleFunc("POST /api/v1/rollouts/{namespace}/{name}/retry", h.handleRetryRollout)
	r.HandleFunc("POST /api/v1/rollouts/{namespace}/{name}/restart", h.handleRestartRollout)
}

// GVR

var argoRolloutGVR = schema.GroupVersionResource{
	Group:    "argoproj.io",
	Version:  "v1alpha1",
	Resource: "rollouts",
}

var argoAnalysisRunGVR = schema.GroupVersionResource{
	Group:    "argoproj.io",
	Version:  "v1alpha1",
	Resource: "analysisruns",
}

// handleListRollouts lists the Rollouts of the cluster, of one namespace
// (namespace) or of several (namespaces, comma-separated: the allowed
// namespaces of a user who may not list them all). Of several, it leaves
// out those where listing is refused and names them in skippedNamespaces.
func (h *RolloutHandler) handleListRollouts(w http.ResponseWriter, r *http.Request) {
	asked, ok := namespacesParam(w, r)
	if !ok {
		return
	}
	statusFilter := strings.ToLower(r.URL.Query().Get("status"))
	strategyFilter := strings.ToLower(r.URL.Query().Get("strategy"))

	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()

	emptyResp := RolloutResponse{
		Rollouts: []RolloutInfo{},
		Summary:  RolloutSummary{ByStatus: map[string]int{}, ByStrategy: map[string]int{}},
	}

	if h.dynamicClient == nil {
		writeJSON(w, http.StatusOK, emptyResp)
		return
	}

	namespaces := asked
	if len(namespaces) == 0 {
		namespaces = []string{metav1.NamespaceAll}
	}
	// Several namespaces are listed a few at a time.
	lists := make([][]unstructured.Unstructured, len(namespaces))
	runs := make([]map[string][]RolloutAnalysis, len(namespaces))
	errs := inEachNamespace(ctx, namespaces, func(i int, ns string) error {
		result, err := requestDynamic(r.Context(), h.dynamicClient).Resource(argoRolloutGVR).Namespace(ns).List(ctx, metav1.ListOptions{})
		if err != nil {
			return err
		}
		lists[i] = result.Items
		// AnalysisRuns, for cross-referencing.
		runs[i] = h.fetchAnalysisRuns(ctx, ns)
		return nil
	})
	var items []unstructured.Unstructured
	var skipped []string
	analysisMap := make(map[string][]RolloutAnalysis)
	var denied error
	for _, err := range errs {
		if apierrors.IsNotFound(err) || meta.IsNoMatchError(err) {
			// The CRD isn't installed: there are no rollouts to show.
			h.logger.Debug().Err(err).Msg("argo rollouts not available (this is normal if argo-rollouts is not installed)")
			writeJSON(w, http.StatusOK, emptyResp)
			return
		}
	}
	for i, err := range errs {
		if len(namespaces) > 1 && accessDenied(err) {
			skipped = append(skipped, namespaces[i])
			denied = err
			continue
		}
		if err != nil {
			// A refusal says so, rather than that Argo Rollouts isn't installed.
			formatResourceError(w, r, err, "rollouts", "")
			return
		}
		items = append(items, lists[i]...)
		maps.Copy(analysisMap, runs[i])
	}
	if len(skipped) == len(namespaces) {
		writeKubeReasonError(w, r, http.StatusForbidden, ErrCodeForbidden,
			"your Kubernetes permissions do not allow listing rollouts in any of these namespaces", denied.Error())
		return
	}

	var rolloutItems []RolloutInfo

	for _, item := range items {
		spec, _ := item.Object["spec"].(map[string]interface{})
		status, _ := item.Object["status"].(map[string]interface{})
		if spec == nil {
			continue
		}

		ri := RolloutInfo{
			Name:      item.GetName(),
			Namespace: item.GetNamespace(),
		}

		// Labels
		if lbls := item.GetLabels(); len(lbls) > 0 {
			ri.Labels = lbls
		}

		ri.CreatedAt = item.GetCreationTimestamp().Time
		ri.Generation = item.GetGeneration()

		// Determine strategy
		strategyMap, _ := spec["strategy"].(map[string]interface{})
		if strategyMap != nil {
			if _, ok := strategyMap["canary"]; ok {
				ri.Strategy = "canary"
				h.parseCanarySpec(strategyMap, &ri)
			} else if _, ok := strategyMap["blueGreen"]; ok {
				ri.Strategy = "blueGreen"
				h.parseBlueGreenSpec(strategyMap, &ri)
			}
		}

		// Parse status
		h.parseRolloutStatus(status, &ri)

		// Attach analysis runs
		key := ri.Namespace + "/" + ri.Name
		if analyses, ok := analysisMap[key]; ok {
			ri.Analyses = analyses
		}

		// Apply filters
		if statusFilter != "" && !strings.EqualFold(ri.Status, statusFilter) {
			continue
		}
		if strategyFilter != "" && !strings.EqualFold(ri.Strategy, strategyFilter) {
			continue
		}

		rolloutItems = append(rolloutItems, ri)
	}

	// Sort: progressing/paused first, then alphabetical
	sort.Slice(rolloutItems, func(i, j int) bool {
		ri, rj := rolloutStatusRank(rolloutItems[i].Status), rolloutStatusRank(rolloutItems[j].Status)
		if ri != rj {
			return ri < rj
		}
		if rolloutItems[i].Namespace != rolloutItems[j].Namespace {
			return rolloutItems[i].Namespace < rolloutItems[j].Namespace
		}
		return rolloutItems[i].Name < rolloutItems[j].Name
	})

	// Build summary
	summary := RolloutSummary{
		Total:      len(rolloutItems),
		ByStatus:   make(map[string]int),
		ByStrategy: make(map[string]int),
	}
	for _, ro := range rolloutItems {
		summary.ByStatus[ro.Status]++
		summary.ByStrategy[ro.Strategy]++
		switch ro.Strategy {
		case "canary":
			summary.Canary++
		case "blueGreen":
			summary.BlueGreen++
		}
		switch ro.Status {
		case "Progressing":
			summary.Progressing++
		case "Paused":
			summary.Paused++
		}
	}

	writeJSON(w, http.StatusOK, RolloutResponse{
		Rollouts:          rolloutItems,
		Summary:           summary,
		SkippedNamespaces: skipped,
	})
}

func (h *RolloutHandler) parseCanarySpec(strategyMap map[string]interface{}, ri *RolloutInfo) {
	canary, _ := strategyMap["canary"].(map[string]interface{})
	if canary == nil {
		return
	}

	stepsRaw, _ := canary["steps"].([]interface{})
	for _, s := range stepsRaw {
		stepMap, _ := s.(map[string]interface{})
		if stepMap == nil {
			continue
		}
		step := RolloutStep{}
		if w, ok := stepMap["setWeight"]; ok {
			step.Type = "setWeight"
			step.Weight = rolloutIntVal(w)
		} else if p, ok := stepMap["pause"].(map[string]interface{}); ok {
			step.Type = "pause"
			if d, ok := p["duration"].(string); ok {
				step.Duration = d
			}
		} else if _, ok := stepMap["analysis"]; ok {
			step.Type = "analysis"
		} else if _, ok := stepMap["experiment"]; ok {
			step.Type = "experiment"
		} else if _, ok := stepMap["setCanaryScale"]; ok {
			step.Type = "setCanaryScale"
		} else {
			step.Type = "unknown"
		}
		ri.Steps = append(ri.Steps, step)
	}
}

func (h *RolloutHandler) parseBlueGreenSpec(strategyMap map[string]interface{}, ri *RolloutInfo) {
	bg, _ := strategyMap["blueGreen"].(map[string]interface{})
	if bg == nil {
		return
	}
	// An integer, which the dynamic client gives as int64.
	if delay, ok, _ := unstructured.NestedNumberAsFloat64(bg, "scaleDownDelaySeconds"); ok {
		ri.ScaleDownDelay = fmt.Sprintf("%.0fs", delay)
	}
}

func (h *RolloutHandler) parseRolloutStatus(status map[string]interface{}, ri *RolloutInfo) {
	if status == nil {
		ri.Status = "Unknown"
		return
	}

	// Phase
	phase, _ := status["phase"].(string)
	if phase == "" {
		phase = "Unknown"
	}
	ri.Status = phase
	ri.Message, _ = status["message"].(string)

	// Replicas
	ri.DesiredReplicas = rolloutIntVal(status["replicas"])
	ri.ReadyReplicas = rolloutIntVal(status["readyReplicas"])
	ri.UpdatedReplicas = rolloutIntVal(status["updatedReplicas"])
	ri.CurrentStepIndex = rolloutIntVal(status["currentStepIndex"])

	// Canary weight
	if canaryStatus, ok := status["canary"].(map[string]interface{}); ok {
		ri.CurrentWeight = rolloutIntVal(canaryStatus["weight"])
	}

	// Blue-green selectors
	if bgStatus, ok := status["blueGreen"].(map[string]interface{}); ok {
		ri.ActiveSelector, _ = bgStatus["activeSelector"].(string)
		ri.PreviewSelector, _ = bgStatus["previewSelector"].(string)
	}

	// Revision from observedGeneration
	ri.Revision = rolloutIntVal(status["observedGeneration"])

	// Current image
	ri.CurrentImage, _ = status["currentImage"].(string)
}

// fetchAnalysisRuns retrieves AnalysisRun CRDs and groups them by owner Rollout.
func (h *RolloutHandler) fetchAnalysisRuns(ctx context.Context, ns string) map[string][]RolloutAnalysis {
	result := make(map[string][]RolloutAnalysis)

	list, err := requestDynamic(ctx, h.dynamicClient).Resource(argoAnalysisRunGVR).Namespace(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		// Not an error - AnalysisRuns CRD may not exist
		return result
	}

	for _, item := range list.Items {
		name := item.GetName()
		namespace := item.GetNamespace()

		statusObj, _ := item.Object["status"].(map[string]interface{})
		phase := "Pending"
		if statusObj != nil {
			if p, ok := statusObj["phase"].(string); ok && p != "" {
				phase = p
			}
		}

		// Find owner rollout via ownerReferences
		for _, ref := range item.GetOwnerReferences() {
			if ref.Kind == "Rollout" {
				key := namespace + "/" + ref.Name
				result[key] = append(result[key], RolloutAnalysis{
					Name:   name,
					Status: phase,
				})
			}
		}
	}

	return result
}

// Utility helpers (scoped with rollout prefix to avoid collisions)

func rolloutStatusRank(status string) int {
	switch status {
	case "Progressing":
		return 0
	case "Paused":
		return 1
	case "Degraded":
		return 2
	case "Healthy":
		return 3
	default:
		return 4
	}
}

// rolloutIntVal safely extracts an int from an untyped JSON interface{}.
func rolloutIntVal(v interface{}) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int64:
		return int(n)
	case int:
		return n
	default:
		return 0
	}
}

// --- Rollout write operations ---
//
// The Argo Rollouts controller reads status.abort, status.pauseConditions,
// status.currentStepIndex, status.promoteFull and spec.paused; it has no
// annotations for these actions. The patches are the ones kubectl argo
// rollouts sends (pkg/kubectl-argo-rollouts/cmd/abort, retry and promote),
// on the status subresource first. Rollouts before v0.10 have no status
// subresource: its 404 sends them to the Rollout itself.

const (
	rolloutAbortPatch = `{"status":{"abort":true}}`
	rolloutRetryPatch = `{"status":{"abort":false}}`
)

// patchRolloutStatus merge-patches a Rollout's status subresource, or the
// Rollout itself when the cluster's Rollouts have no status subresource.
func patchRolloutStatus(ctx context.Context, ri dynamic.ResourceInterface, name string, patch []byte) error {
	_, err := ri.Patch(ctx, name, types.MergePatchType, patch, metav1.PatchOptions{}, "status")
	if apierrors.IsNotFound(err) {
		_, err = ri.Patch(ctx, name, types.MergePatchType, patch, metav1.PatchOptions{})
	}
	return err
}

// rolloutPromotePatches is getPatches of kubectl argo rollouts promote
// (without --skip-current-step and --skip-all-steps): the spec patch, the
// status patch, and the patch of both for Rollouts without a status
// subresource. A nil patch has nothing to send.
func rolloutPromotePatches(ro *unstructured.Unstructured, full bool) (specPatch, statusPatch, unifiedPatch []byte) {
	paused, _, _ := unstructured.NestedBool(ro.Object, "spec", "paused")
	if paused {
		specPatch = []byte(`{"spec":{"paused":false}}`)
	}
	if full {
		podHash, _, _ := unstructured.NestedString(ro.Object, "status", "currentPodHash")
		stable, _, _ := unstructured.NestedString(ro.Object, "status", "stableRS")
		if podHash != stable {
			statusPatch = []byte(`{"status":{"promoteFull":true}}`)
		}
		return specPatch, statusPatch, []byte(`{"spec":{"paused":false},"status":{"promoteFull":true}}`)
	}
	unifiedPatch = []byte(`{"spec":{"paused":false},"status":{"pauseConditions":null}}`)
	conds, _, _ := unstructured.NestedSlice(ro.Object, "status", "pauseConditions")
	controllerPause, _, _ := unstructured.NestedBool(ro.Object, "status", "controllerPause")
	analysis, _, _ := unstructured.NestedString(ro.Object, "status", "canary", "currentStepAnalysisRunStatus", "status")
	next, hasSteps := rolloutNextStep(ro)
	switch {
	case hasSteps && analysis == "Inconclusive" && len(conds) > 0 && controllerPause:
		// An inconclusive analysis pauses the rollout from the controller:
		// that pause and the step go too, or a pause step next holds it.
		statusPatch = fmt.Appendf(nil, `{"status":{"pauseConditions":null,"controllerPause":false,"currentStepIndex":%d}}`, next)
	case len(conds) > 0:
		statusPatch = []byte(`{"status":{"pauseConditions":null}}`)
	case hasSteps:
		// In the middle of an analysis or experiment step: on to the next one.
		statusPatch = fmt.Appendf(nil, `{"status":{"pauseConditions":null,"currentStepIndex":%d}}`, next)
		unifiedPatch = fmt.Appendf(nil, `{"spec":{"paused":false},"status":{"pauseConditions":null,"currentStepIndex":%d}}`, next)
	}
	return specPatch, statusPatch, unifiedPatch
}

// rolloutNextStep is the canary step after the current one, at most the
// number of steps, and whether the Rollout is a canary with steps.
func rolloutNextStep(ro *unstructured.Unstructured) (int64, bool) {
	steps, _, _ := unstructured.NestedSlice(ro.Object, "spec", "strategy", "canary", "steps")
	if len(steps) == 0 {
		return 0, false
	}
	idx, _, _ := unstructured.NestedFieldNoCopy(ro.Object, "status", "currentStepIndex")
	i := int64(rolloutIntVal(idx))
	if i < int64(len(steps)) {
		i++
	}
	return i, true
}

// POST /rollouts/{namespace}/{name}/promote - promote a canary or blue/green
// rollout past its pause, or with {"full": true} to the new version at once,
// skipping the remaining steps and analyses.
func (h *RolloutHandler) handlePromoteRollout(w http.ResponseWriter, r *http.Request) {
	namespace := r.PathValue("namespace")
	name := r.PathValue("name")

	var body struct {
		Full bool `json:"full"`
	}
	if r.Body != nil {
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidJSON, "the body must be {\"full\": true|false}")
			return
		}
	}

	ctx := r.Context()
	ri := requestDynamic(ctx, h.dynamicClient).Resource(argoRolloutGVR).Namespace(namespace)
	ro, err := ri.Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		formatResourceError(w, r, err, "rollout", name)
		return
	}
	specPatch, statusPatch, unifiedPatch := rolloutPromotePatches(ro, body.Full)
	if statusPatch != nil {
		if _, err := ri.Patch(ctx, name, types.MergePatchType, statusPatch, metav1.PatchOptions{}, "status"); err != nil {
			if !apierrors.IsNotFound(err) {
				formatResourceError(w, r, err, "rollout", name)
				return
			}
			specPatch = unifiedPatch
		}
	}
	if specPatch != nil {
		if _, err := ri.Patch(ctx, name, types.MergePatchType, specPatch, metav1.PatchOptions{}); err != nil {
			formatResourceError(w, r, err, "rollout", name)
			return
		}
	}

	h.logger.Info().Str("namespace", namespace).Str("name", name).Bool("full", body.Full).Msg("promoted rollout")
	writeJSON(w, http.StatusOK, map[string]any{"message": "Rollout promoted"})
}

// POST /rollouts/{namespace}/{name}/abort - abort an in-progress rollout:
// the stable version takes all traffic back.
func (h *RolloutHandler) handleAbortRollout(w http.ResponseWriter, r *http.Request) {
	namespace := r.PathValue("namespace")
	name := r.PathValue("name")

	ri := requestDynamic(r.Context(), h.dynamicClient).Resource(argoRolloutGVR).Namespace(namespace)
	if err := patchRolloutStatus(r.Context(), ri, name, []byte(rolloutAbortPatch)); err != nil {
		formatResourceError(w, r, err, "rollout", name)
		return
	}

	h.logger.Info().Str("namespace", namespace).Str("name", name).Msg("aborted rollout")
	writeJSON(w, http.StatusOK, map[string]any{"message": "Rollout aborted"})
}

// POST /rollouts/{namespace}/{name}/retry - retry an aborted rollout.
func (h *RolloutHandler) handleRetryRollout(w http.ResponseWriter, r *http.Request) {
	namespace := r.PathValue("namespace")
	name := r.PathValue("name")

	ri := requestDynamic(r.Context(), h.dynamicClient).Resource(argoRolloutGVR).Namespace(namespace)
	if err := patchRolloutStatus(r.Context(), ri, name, []byte(rolloutRetryPatch)); err != nil {
		formatResourceError(w, r, err, "rollout", name)
		return
	}

	h.logger.Info().Str("namespace", namespace).Str("name", name).Msg("retried rollout")
	writeJSON(w, http.StatusOK, map[string]any{"message": "Rollout retry initiated"})
}

// POST /rollouts/{namespace}/{name}/restart - restart a rollout.
func (h *RolloutHandler) handleRestartRollout(w http.ResponseWriter, r *http.Request) {
	namespace := r.PathValue("namespace")
	name := r.PathValue("name")

	// Trigger restart by patching spec.restartAt to current time.
	now := time.Now().UTC().Format(time.RFC3339)
	patchData := map[string]any{
		"spec": map[string]any{
			"restartAt": now,
		},
	}

	patchBytes, err := json.Marshal(patchData)
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, ErrCodeInternalError, "failed to marshal patch")
		return
	}

	_, err = requestDynamic(r.Context(), h.dynamicClient).Resource(argoRolloutGVR).Namespace(namespace).Patch(
		r.Context(), name, types.MergePatchType, patchBytes, metav1.PatchOptions{},
	)
	if err != nil {
		formatResourceError(w, r, err, "rollout", name)
		return
	}

	h.logger.Info().Str("namespace", namespace).Str("name", name).Msg("restarted rollout")
	writeJSON(w, http.StatusOK, map[string]any{"message": "Rollout restart initiated"})
}
