// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation"
)

// AddTaintRequest is the JSON body for the add-taint endpoint.
type AddTaintRequest struct {
	// Key is the taint key (e.g., "dedicated", "node.kubernetes.io/unschedulable").
	Key string `json:"key"`

	// Value is the optional taint value (e.g., "gpu", "true").
	Value string `json:"value"`

	// Effect is the taint effect: NoSchedule, PreferNoSchedule, or NoExecute.
	Effect string `json:"effect"`
}

// PatchMetadataRequest is the JSON body for the metadata patch endpoint.
// Keys with a nil value are removed (JSON merge patch RFC 7396 semantics).
type PatchMetadataRequest struct {
	// Labels to add/update (non-nil values) or remove (nil values).
	Labels map[string]*string `json:"labels,omitempty"`

	// Annotations to add/update (non-nil values) or remove (nil values).
	Annotations map[string]*string `json:"annotations,omitempty"`
}

// taintKeyRegex validates Kubernetes taint keys. A taint key is a qualified
// name: an optional DNS subdomain prefix (max 253 chars) followed by a slash,
// then a name segment of up to 63 characters. The name segment must start and
// end with an alphanumeric character and may contain hyphens, dots, and
// underscores.
var taintKeyRegex = regexp.MustCompile(`^([a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*\/)?[a-zA-Z0-9]([-a-zA-Z0-9_.]*[a-zA-Z0-9])?$`)

// validTaintEffects is the set of valid taint effects in Kubernetes.
var validTaintEffects = map[string]corev1.TaintEffect{
	"NoSchedule":       corev1.TaintEffectNoSchedule,
	"PreferNoSchedule": corev1.TaintEffectPreferNoSchedule,
	"NoExecute":        corev1.TaintEffectNoExecute,
}

// validateTaintKey checks that a taint key conforms to Kubernetes taint key
// format. Returns an error describing the validation failure.
func validateTaintKey(key string) error {
	if key == "" {
		return fmt.Errorf("taint key must not be empty")
	}
	if len(key) > 253 {
		return fmt.Errorf("taint key must be at most 253 characters, got %d", len(key))
	}
	if !taintKeyRegex.MatchString(key) {
		return fmt.Errorf("taint key %q is invalid: must be a valid qualified name (lowercase alphanumeric, hyphens, dots, slashes)", key)
	}
	return nil
}

// validateTaintEffect checks that the effect string is a valid Kubernetes taint
// effect. Returns the typed effect and nil on success, or an error on failure.
func validateTaintEffect(effect string) (corev1.TaintEffect, error) {
	te, ok := validTaintEffects[effect]
	if !ok {
		return "", fmt.Errorf("invalid taint effect %q: must be one of NoSchedule, PreferNoSchedule, NoExecute", effect)
	}
	return te, nil
}

// handleAddTaint adds a taint to a Kubernetes node.
//
// POST /api/v1/nodes/{node}/taint
//
// This is equivalent to `kubectl taint nodes <node> key=value:effect`.
// Returns 409 Conflict if the node has a taint of that key and effect: the
// API server keeps taints unique by the two, so one key may have several.
func (h *Handler) handleAddTaint(w http.ResponseWriter, r *http.Request) {
	nodeName, ok := requirePathVar(w, r, "node")
	if !ok {
		return
	}
	userID, _ := getUserFromContext(r)

	if err := validateNodeName(nodeName); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}

	// Decode the request body.
	var req AddTaintRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidBody, "malformed taint request: "+err.Error())
		return
	}

	// Validate taint key.
	if err := validateTaintKey(req.Key); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}

	// Validate taint effect.
	taintEffect, err := validateTaintEffect(req.Effect)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}

	h.logger.Info().
		Str("user", userID).
		Str("node", nodeName).
		Str("taint_key", req.Key).
		Str("taint_value", req.Value).
		Str("taint_effect", req.Effect).
		Msg("Adding taint to node")

	// Use an impersonated clientset so the Kubernetes API server enforces
	// the caller's RBAC permissions instead of the KubeGlass service account.
	clientset := h.kubeManager.Request(r.Context()).Clientset
	node, err := clientset.CoreV1().Nodes().Get(r.Context(), nodeName, metav1.GetOptions{})
	if err != nil {
		formatResourceError(w, r, err, "node", nodeName)
		return
	}

	for _, t := range node.Spec.Taints {
		if t.Key == req.Key && t.Effect == taintEffect {
			writeError(w, r, http.StatusConflict, ErrCodeConflict,
				fmt.Sprintf("taint %s:%s already exists on node %q", req.Key, taintEffect, nodeName))
			return
		}
	}

	node.Spec.Taints = append(node.Spec.Taints, corev1.Taint{
		Key:    req.Key,
		Value:  req.Value,
		Effect: taintEffect,
	})

	_, err = clientset.CoreV1().Nodes().Update(r.Context(), node, metav1.UpdateOptions{})
	if err != nil {
		formatResourceError(w, r, err, "node", nodeName)
		return
	}

	writeJSON(w, http.StatusOK, Response{
		Data: map[string]string{
			"status":  "tainted",
			"message": fmt.Sprintf("Taint %s=%s:%s added to node %s", req.Key, req.Value, req.Effect, nodeName),
		},
	})
}

// handleRemoveTaint removes a node's taints of a key, or with ?effect= the
// one of that key and effect.
//
// DELETE /api/v1/nodes/{node}/taint/{key}[?effect=NoExecute]
//
// This is equivalent to `kubectl taint nodes <node> key-`, or with an
// effect to `kubectl taint nodes <node> key:effect-`. Returns 404 if no
// such taint exists on the node.
func (h *Handler) handleRemoveTaint(w http.ResponseWriter, r *http.Request) {
	nodeName, ok := requirePathVar(w, r, "node")
	if !ok {
		return
	}
	taintKey, ok := requirePathVar(w, r, "key")
	if !ok {
		return
	}
	userID, _ := getUserFromContext(r)

	if err := validateNodeName(nodeName); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}

	if err := validateTaintKey(taintKey); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}

	// Without an effect every taint of the key goes, as kubectl's key- does.
	var effect corev1.TaintEffect
	if e := r.URL.Query().Get("effect"); e != "" {
		te, err := validateTaintEffect(e)
		if err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
			return
		}
		effect = te
	}

	h.logger.Info().
		Str("user", userID).
		Str("node", nodeName).
		Str("taint_key", taintKey).
		Str("taint_effect", string(effect)).
		Msg("Removing taint from node")

	// Use an impersonated clientset so the Kubernetes API server enforces
	// the caller's RBAC permissions instead of the KubeGlass service account.
	clientset := h.kubeManager.Request(r.Context()).Clientset
	node, err := clientset.CoreV1().Nodes().Get(r.Context(), nodeName, metav1.GetOptions{})
	if err != nil {
		formatResourceError(w, r, err, "node", nodeName)
		return
	}

	// Filter out the taints with the matching key, and effect when one is given.
	found := false
	filtered := make([]corev1.Taint, 0, len(node.Spec.Taints))
	for _, t := range node.Spec.Taints {
		if t.Key == taintKey && (effect == "" || t.Effect == effect) {
			found = true
			continue
		}
		filtered = append(filtered, t)
	}

	what := fmt.Sprintf("taint with key %q", taintKey)
	if effect != "" {
		what = fmt.Sprintf("taint %s:%s", taintKey, effect)
	}
	if !found {
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound,
			fmt.Sprintf("%s not found on node %q", what, nodeName))
		return
	}

	node.Spec.Taints = filtered
	_, err = clientset.CoreV1().Nodes().Update(r.Context(), node, metav1.UpdateOptions{})
	if err != nil {
		formatResourceError(w, r, err, "node", nodeName)
		return
	}

	writeJSON(w, http.StatusOK, Response{
		Data: map[string]string{
			"status":  "untainted",
			"message": fmt.Sprintf("Removed %s from node %s", what, nodeName),
		},
	})
}

// GVR resolution for the metadata patch endpoint

// knownResourceGVR maps common Kubernetes resource plural names to their GVR.
// This gives fast O(1) resolution for well-known resources without requiring
// a discovery lookup.
var knownResourceGVR = map[string]schema.GroupVersionResource{
	// Core (v1)
	"pods":                   {Group: "", Version: "v1", Resource: "pods"},
	"services":               {Group: "", Version: "v1", Resource: "services"},
	"configmaps":             {Group: "", Version: "v1", Resource: "configmaps"},
	"secrets":                {Group: "", Version: "v1", Resource: "secrets"},
	"nodes":                  {Group: "", Version: "v1", Resource: "nodes"},
	"namespaces":             {Group: "", Version: "v1", Resource: "namespaces"},
	"persistentvolumes":      {Group: "", Version: "v1", Resource: "persistentvolumes"},
	"persistentvolumeclaims": {Group: "", Version: "v1", Resource: "persistentvolumeclaims"},
	"serviceaccounts":        {Group: "", Version: "v1", Resource: "serviceaccounts"},
	"endpoints":              {Group: "", Version: "v1", Resource: "endpoints"},
	"resourcequotas":         {Group: "", Version: "v1", Resource: "resourcequotas"},
	"limitranges":            {Group: "", Version: "v1", Resource: "limitranges"},

	// Apps (apps/v1)
	"deployments":  {Group: "apps", Version: "v1", Resource: "deployments"},
	"statefulsets": {Group: "apps", Version: "v1", Resource: "statefulsets"},
	"daemonsets":   {Group: "apps", Version: "v1", Resource: "daemonsets"},
	"replicasets":  {Group: "apps", Version: "v1", Resource: "replicasets"},

	// Batch (batch/v1)
	"jobs":     {Group: "batch", Version: "v1", Resource: "jobs"},
	"cronjobs": {Group: "batch", Version: "v1", Resource: "cronjobs"},

	// Networking (networking.k8s.io/v1)
	"ingresses":       {Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"},
	"networkpolicies": {Group: "networking.k8s.io", Version: "v1", Resource: "networkpolicies"},

	// Autoscaling (autoscaling/v2)
	"horizontalpodautoscalers": {Group: "autoscaling", Version: "v2", Resource: "horizontalpodautoscalers"},

	// Policy (policy/v1)
	"poddisruptionbudgets": {Group: "policy", Version: "v1", Resource: "poddisruptionbudgets"},

	// Storage (storage.k8s.io/v1)
	"storageclasses": {Group: "storage.k8s.io", Version: "v1", Resource: "storageclasses"},

	// RBAC (rbac.authorization.k8s.io/v1)
	"roles":               {Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "roles"},
	"rolebindings":        {Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "rolebindings"},
	"clusterroles":        {Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterroles"},
	"clusterrolebindings": {Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterrolebindings"},
}

// resolveGVRByPlural maps a resource plural name to its GroupVersionResource. It
// first checks the static knownResourceGVR table, then falls back to the
// discovery cache if available.
func (h *Handler) resolveGVRByPlural(ctx context.Context, resource string) (schema.GroupVersionResource, bool) {
	// Fast path: static lookup.
	if gvr, ok := knownResourceGVR[resource]; ok {
		return gvr, true
	}

	// Slow path: discovery cache lookup.
	if h.discovery != nil {
		resources := requestDiscovery(ctx, h.kubeManager, h.discovery).Resources()
		for _, res := range resources {
			if res.Name == resource {
				return schema.GroupVersionResource{
					Group:    res.Group,
					Version:  res.Version,
					Resource: res.Name,
				}, true
			}
		}
	}

	return schema.GroupVersionResource{}, false
}

// Metadata patch handler (namespaced resources)

// handlePatchMetadata adds/removes labels and annotations on a namespaced
// Kubernetes resource using a JSON merge patch.
//
// PATCH /api/v1/namespaces/{ns}/{resource}/{name}/metadata
//
// This is equivalent to `kubectl label` and `kubectl annotate` combined.
// A null value in the labels or annotations map removes the key
// (JSON merge patch RFC 7396 semantics).
func (h *Handler) handlePatchMetadata(w http.ResponseWriter, r *http.Request) {
	ns, ok := requirePathVar(w, r, "namespace")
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
	userID, groups := getUserFromContext(r)

	// Validate inputs.
	if err := validateK8sNamespace(ns); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}
	if err := validateObjectName(name); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}

	h.patchMetadataCommon(w, r, userID, groups, ns, resource, name)
}

// Metadata patch handler (cluster-scoped resources)

// handlePatchClusterMetadata adds/removes labels and annotations on a
// cluster-scoped Kubernetes resource using a JSON merge patch.
//
// PATCH /api/v1/{resource}/{name}/metadata
//
// Works the same as handlePatchMetadata but for cluster-scoped resources
// (nodes, namespaces, persistentvolumes, storageclasses).
func (h *Handler) handlePatchClusterMetadata(w http.ResponseWriter, r *http.Request) {
	resource, ok := requirePathVar(w, r, "resource")
	if !ok {
		return
	}
	name, ok := requirePathVar(w, r, "name")
	if !ok {
		return
	}
	userID, groups := getUserFromContext(r)

	if err := validateObjectName(name); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}

	// Use empty namespace for cluster-scoped resources.
	h.patchMetadataCommon(w, r, userID, groups, "", resource, name)
}

// patchMetadataCommon is the shared implementation for both namespaced and
// cluster-scoped metadata patching. It:
//  1. Resolves the resource plural to a GVR.
//  2. Decodes and validates the request body.
//  3. Builds a JSON merge patch for metadata.labels and metadata.annotations.
//  4. Applies the patch via the dynamic client.
func (h *Handler) patchMetadataCommon(w http.ResponseWriter, r *http.Request, userID string, groups []string, ns, resource, name string) {
	// Resolve the resource to a GVR: in ?group= when the request names
	// one, as the other generic routes do, since a custom resource's
	// plural can be a built-in kind's too (Knative's services).
	gvr, ok := h.resolveGVRByPlural(r.Context(), resource)
	if group := r.URL.Query().Get("group"); group != "" {
		if errs := validation.IsDNS1123Subdomain(group); len(errs) > 0 {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, fmt.Sprintf("invalid API group %q: %s", group, strings.Join(errs, "; ")))
			return
		}
		res, err := h.resolveResource(r.Context(), resource, group)
		gvr, ok = res.gvr, err == nil
	}
	if !ok {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest,
			fmt.Sprintf("unknown resource type %q", resource))
		return
	}

	// Decode the request body.
	var req PatchMetadataRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidBody, "malformed metadata patch request: "+err.Error())
		return
	}

	// Require at least one field to patch.
	if len(req.Labels) == 0 && len(req.Annotations) == 0 {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest,
			"at least one of labels or annotations must be provided")
		return
	}

	// Build the JSON merge patch. null values in the map will serialize as
	// JSON null, which tells the API server to remove the key (RFC 7396).
	metadata := map[string]any{}

	if len(req.Labels) > 0 {
		labels := make(map[string]any, len(req.Labels))
		for k, v := range req.Labels {
			if v == nil {
				labels[k] = nil
			} else {
				labels[k] = *v
			}
		}
		metadata["labels"] = labels
	}

	if len(req.Annotations) > 0 {
		annotations := make(map[string]any, len(req.Annotations))
		for k, v := range req.Annotations {
			if v == nil {
				annotations[k] = nil
			} else {
				annotations[k] = *v
			}
		}
		metadata["annotations"] = annotations
	}

	patchObj := map[string]any{
		"metadata": metadata,
	}

	patchBytes, err := json.Marshal(patchObj)
	if err != nil {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"failed to build metadata patch", err.Error())
		return
	}

	scopeDesc := resource + "/" + name
	if ns != "" {
		scopeDesc = ns + "/" + scopeDesc
	}

	h.logger.Info().
		Str("user", userID).
		Str("resource", resource).
		Str("namespace", ns).
		Str("name", name).
		Int("label_count", len(req.Labels)).
		Int("annotation_count", len(req.Annotations)).
		Msg("Patching resource metadata")

	// Use an impersonated dynamic client so the Kubernetes API server enforces
	// the caller's RBAC permissions instead of the KubeGlass service account.
	dynClient := h.kubeManager.Request(r.Context()).Dynamic

	if ns != "" {
		// Namespaced resource.
		_, err = dynClient.Resource(gvr).Namespace(ns).Patch(
			r.Context(),
			name,
			types.MergePatchType,
			patchBytes,
			metav1.PatchOptions{},
		)
	} else {
		// Cluster-scoped resource.
		_, err = dynClient.Resource(gvr).Patch(
			r.Context(),
			name,
			types.MergePatchType,
			patchBytes,
			metav1.PatchOptions{},
		)
	}
	if err != nil {
		formatResourceError(w, r, err, resource, name)
		return
	}

	// Build a summary of the changes for the response message.
	var changes []string
	for k, v := range req.Labels {
		if v == nil {
			changes = append(changes, fmt.Sprintf("label %q removed", k))
		} else {
			changes = append(changes, fmt.Sprintf("label %s=%s", k, *v))
		}
	}
	for k, v := range req.Annotations {
		if v == nil {
			changes = append(changes, fmt.Sprintf("annotation %q removed", k))
		} else {
			changes = append(changes, fmt.Sprintf("annotation %s=%s", k, *v))
		}
	}

	writeJSON(w, http.StatusOK, Response{
		Data: map[string]string{
			"status":  "patched",
			"message": fmt.Sprintf("Metadata updated on %s: %s", scopeDesc, strings.Join(changes, ", ")),
		},
	})
}
