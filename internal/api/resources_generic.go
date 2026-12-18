// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/kubeglass/kubeglass/internal/audit"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/status"
)

// resolvedResource is a resource type the API server serves.
type resolvedResource struct {
	gvr        schema.GroupVersionResource
	kind       string
	namespaced bool
}

// builtinResources covers the common built-in types, for use before API
// discovery has finished. Discovery also finds custom resources.
var builtinResources = map[string]resolvedResource{
	"pods":                     {schema.GroupVersionResource{Version: "v1", Resource: "pods"}, "Pod", true},
	"services":                 {schema.GroupVersionResource{Version: "v1", Resource: "services"}, "Service", true},
	"configmaps":               {schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}, "ConfigMap", true},
	"secrets":                  {schema.GroupVersionResource{Version: "v1", Resource: "secrets"}, "Secret", true},
	"serviceaccounts":          {schema.GroupVersionResource{Version: "v1", Resource: "serviceaccounts"}, "ServiceAccount", true},
	"persistentvolumeclaims":   {schema.GroupVersionResource{Version: "v1", Resource: "persistentvolumeclaims"}, "PersistentVolumeClaim", true},
	"endpoints":                {schema.GroupVersionResource{Version: "v1", Resource: "endpoints"}, "Endpoints", true},
	"resourcequotas":           {schema.GroupVersionResource{Version: "v1", Resource: "resourcequotas"}, "ResourceQuota", true},
	"limitranges":              {schema.GroupVersionResource{Version: "v1", Resource: "limitranges"}, "LimitRange", true},
	"nodes":                    {schema.GroupVersionResource{Version: "v1", Resource: "nodes"}, "Node", false},
	"namespaces":               {schema.GroupVersionResource{Version: "v1", Resource: "namespaces"}, "Namespace", false},
	"persistentvolumes":        {schema.GroupVersionResource{Version: "v1", Resource: "persistentvolumes"}, "PersistentVolume", false},
	"deployments":              {schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}, "Deployment", true},
	"statefulsets":             {schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "statefulsets"}, "StatefulSet", true},
	"daemonsets":               {schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "daemonsets"}, "DaemonSet", true},
	"replicasets":              {schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "replicasets"}, "ReplicaSet", true},
	"jobs":                     {schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "jobs"}, "Job", true},
	"cronjobs":                 {schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "cronjobs"}, "CronJob", true},
	"ingresses":                {schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"}, "Ingress", true},
	"networkpolicies":          {schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "networkpolicies"}, "NetworkPolicy", true},
	"horizontalpodautoscalers": {schema.GroupVersionResource{Group: "autoscaling", Version: "v2", Resource: "horizontalpodautoscalers"}, "HorizontalPodAutoscaler", true},
	"poddisruptionbudgets":     {schema.GroupVersionResource{Group: "policy", Version: "v1", Resource: "poddisruptionbudgets"}, "PodDisruptionBudget", true},
	"roles":                    {schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "roles"}, "Role", true},
	"rolebindings":             {schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "rolebindings"}, "RoleBinding", true},
	"clusterroles":             {schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterroles"}, "ClusterRole", false},
	"clusterrolebindings":      {schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterrolebindings"}, "ClusterRoleBinding", false},
	"storageclasses":           {schema.GroupVersionResource{Group: "storage.k8s.io", Version: "v1", Resource: "storageclasses"}, "StorageClass", false},
	"endpointslices":           {schema.GroupVersionResource{Group: "discovery.k8s.io", Version: "v1", Resource: "endpointslices"}, "EndpointSlice", true},
}

// resolveResource maps a plural resource name, and optionally its API group,
// to the version the API server serves. Without a group, a name found in
// several groups resolves to the built-in type's group (builtinResources),
// so Calico's networkpolicies don't take the place of networking.k8s.io's,
// then to the core group (for example "events"), then to the first group
// in alphabetical order.
func (h *Handler) resolveResource(ctx context.Context, resource, group string) (resolvedResource, error) {
	return resolveIn(requestDiscovery(ctx, h.kubeManager, h.discovery), resource, group)
}

// resolveIn is resolveResource with the cluster's discovery d, which may
// be nil; without it, or when it doesn't serve the resource, the built-in
// resources are used.
func resolveIn(d *k8s.ResourceDiscovery, resource, group string) (resolvedResource, error) {
	resource = strings.ToLower(resource)
	if d != nil {
		var matches []resolvedResource
		for _, r := range d.Resources() {
			if r.Name == resource && (group == "" || r.Group == group) {
				matches = append(matches, resolvedResource{
					gvr:        schema.GroupVersionResource{Group: r.Group, Version: r.Version, Resource: r.Name},
					kind:       r.Kind,
					namespaced: r.Namespaced,
				})
			}
		}
		if len(matches) > 0 {
			slices.SortStableFunc(matches, func(a, b resolvedResource) int {
				return strings.Compare(a.gvr.Group, b.gvr.Group) // the core group ("") sorts first
			})
			if b, ok := builtinResources[resource]; ok && group == "" {
				if i := slices.IndexFunc(matches, func(m resolvedResource) bool { return m.gvr.Group == b.gvr.Group }); i >= 0 {
					return matches[i], nil
				}
			}
			return matches[0], nil
		}
	}
	if r, ok := builtinResources[resource]; ok && (group == "" || group == r.gvr.Group) {
		return r, nil
	}
	return resolvedResource{}, fmt.Errorf("unknown resource type %q", resource)
}

// resourceRef reads and validates the resource, name and (for namespaced
// routes) namespace from the URL.
func (h *Handler) resourceRef(w http.ResponseWriter, r *http.Request) (res resolvedResource, namespace, name string, ok bool) {
	namespace, name = r.PathValue("namespace"), r.PathValue("name")
	if err := validateObjectName(name); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidName, err.Error())
		return res, "", "", false
	}
	res, err := h.resolveResource(r.Context(), r.PathValue("resource"), r.URL.Query().Get("group"))
	if err != nil {
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound, err.Error())
		return res, "", "", false
	}
	switch {
	case res.namespaced && namespace == "":
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, res.gvr.Resource+" are namespaced; use /namespaces/{namespace}/...")
		return res, "", "", false
	case !res.namespaced:
		namespace = "" // cluster-scoped; a namespace in the URL is ignored
	default:
		if err := validateK8sNamespace(namespace); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
			return res, "", "", false
		}
	}
	return res, namespace, name, true
}

// handleGetAnyResource returns one resource of any type as the signed-in user.
//
//	GET /api/v1/namespaces/{namespace}/{resource}/{name}[?group=<g>][&showValues=true]
//	GET /api/v1/cluster/{resource}/{name}[?group=<g>]  (cluster-scoped resources)
//
// The object includes apiVersion and kind, so it can be edited and sent back
// to handleApplyYAML as is. managedFields are left out. Secret values read
// "REDACTED" unless showValues=true and the user may read secrets. The
// response has the object's status summary next to it.
func (h *Handler) handleGetAnyResource(w http.ResponseWriter, r *http.Request) {
	res, namespace, name, ok := h.resourceRef(w, r)
	if !ok {
		return
	}
	obj, err := h.kubeManager.Request(r.Context()).Dynamic.Resource(res.gvr).Namespace(namespace).Get(r.Context(), name, metav1.GetOptions{})
	if err != nil {
		formatResourceError(w, r, err, res.gvr.Resource, name)
		return
	}
	obj.SetManagedFields(nil)
	if isSecretResource(res.gvr.Group, res.gvr.Resource) {
		showValues := r.URL.Query().Get("showValues") == "true"
		if !showValues || !h.checkSecretAccess(r.Context(), namespace) {
			redactUnstructuredSecret(obj.Object)
		}
		// Values asked for stay out of every cache, the ETag middleware's
		// and the browser's.
		if showValues {
			w.Header().Set("Cache-Control", "no-store")
		}
	}
	env := h.statusEnv(r.Context(), h.kubeManager.Request(r.Context()), res.gvr)
	writeJSON(w, http.StatusOK, ObjectResponse{Data: obj.Object, Summary: status.OfIn(obj, time.Now(), env)})
}

// ObjectResponse is what the single-object GETs return: the object and its
// status summary.
type ObjectResponse struct {
	Data    map[string]any `json:"data"`
	Summary status.Summary `json:"summary"`
}

// handleApplyYAML saves an edited manifest of a resource.
//
//	PUT /api/v1/namespaces/{namespace}/{resource}/{name}/yaml[?dryRun=true][&group=<g>]
//	PUT /api/v1/cluster/{resource}/{name}/yaml  (cluster-scoped resources)
//
// Any resource type the API server serves works, including custom
// resources. The request acts as the signed-in user, so Kubernetes RBAC
// applies. With dryRun=true the API server validates the change (including
// admission webhooks) without saving it. A request that says what the edit
// started from (base) is sent as a patch of what changed (applyYAMLEdit);
// one without replaces the object, with the resourceVersion it names.
func (h *Handler) handleApplyYAML(w http.ResponseWriter, r *http.Request) {
	res, namespace, name, ok := h.resourceRef(w, r)
	if !ok {
		return
	}

	var req YAMLApplyRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, h.config.MaxDynamicBodySize)).Decode(&req); err != nil {
		writeManifestBodyError(w, r, err, h.config.MaxDynamicBodySize)
		return
	}
	if strings.TrimSpace(req.YAML) == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "YAML content must not be empty")
		return
	}
	if strings.Contains(req.YAML, "\n---") {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest,
			"multi-document YAML (with '---' separators) is not supported here; apply each document separately")
		return
	}

	dryRun := r.URL.Query().Get("dryRun") == "true"
	if req.Base != "" {
		h.applyYAMLEdit(w, r, res, namespace, name, req, dryRun)
		return
	}

	obj, err := decodeObjectYAML(req.YAML)
	if err != nil {
		writeInvalidYAML(w, r, err)
		return
	}
	if !checkBodyPathMismatch(w, r, obj.GetName(), obj.GetNamespace(), name, namespace) {
		return
	}
	obj.SetName(name)
	obj.SetNamespace(namespace)
	if obj.GetAPIVersion() == "" && res.kind != "" {
		obj.SetAPIVersion(res.gvr.GroupVersion().String())
		obj.SetKind(res.kind)
	}

	client := h.kubeManager.Request(r.Context()).Dynamic
	if isSecretResource(res.gvr.Group, res.gvr.Resource) {
		if err := restoreRedactedSecretData(r.Context(), client, namespace, obj); err != nil {
			writeRedactedSecretError(w, r, err, name)
			return
		}
	}
	// Strict, as kubectl does: a misspelled field is an error, not dropped.
	opts := metav1.UpdateOptions{FieldValidation: metav1.FieldValidationStrict}
	if dryRun {
		opts.DryRun = []string{metav1.DryRunAll}
	}

	updated, err := client.Resource(res.gvr).Namespace(namespace).Update(r.Context(), obj, opts)
	if err != nil {
		formatResourceError(w, r, err, res.gvr.Resource, name)
		return
	}
	if !dryRun {
		h.auditLog(r, "update", res.gvr.Resource, namespace, name, "success")
	}
	updated.SetManagedFields(nil)
	// The response is what the editor shows next (and, for a dry run, diffs
	// against), so Secret values stay hidden as they are on GET.
	if isSecretResource(res.gvr.Group, res.gvr.Resource) {
		redactUnstructuredSecret(updated.Object)
	}
	writeJSON(w, http.StatusOK, Response{Data: updated.Object})
}

// handleDeleteResource deletes a resource of any type as the signed-in user.
//
//	DELETE /api/v1/namespaces/{namespace}/{resource}/{name}[?gracePeriod=<s>][&propagation=<p>][&group=<g>]
//	DELETE /api/v1/cluster/{resource}/{name}  (cluster-scoped resources)
func (h *Handler) handleDeleteResource(w http.ResponseWriter, r *http.Request) {
	res, namespace, name, ok := h.resourceRef(w, r)
	if !ok {
		return
	}

	opts := metav1.DeleteOptions{}
	if gp := r.URL.Query().Get("gracePeriod"); gp != "" {
		if seconds, err := parseInt64(gp); err == nil {
			opts.GracePeriodSeconds = &seconds
		}
	}
	if prop := r.URL.Query().Get("propagation"); prop != "" {
		policy, ok := validatePropagationPolicy(w, r, prop)
		if !ok {
			return
		}
		opts.PropagationPolicy = policy
	}

	client := h.kubeManager.Request(r.Context()).Dynamic
	if err := client.Resource(res.gvr).Namespace(namespace).Delete(r.Context(), name, opts); err != nil {
		formatResourceError(w, r, err, res.gvr.Resource, name)
		return
	}

	h.auditLog(r, "delete", res.gvr.Resource, namespace, name, "success")
	// The change log takes the delete from the audit log (AuditedChanges), by kind.
	audit.Note(r.Context(), "kind", res.kind)
	audit.Note(r.Context(), "group", res.gvr.Group)
	writeJSON(w, http.StatusOK, Response{Data: map[string]string{
		"status":  "deleted",
		"message": fmt.Sprintf("%s/%s deleted", res.gvr.Resource, name),
	}})
}
