// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	utiljson "k8s.io/apimachinery/pkg/util/json"
	"k8s.io/client-go/dynamic"
	"sigs.k8s.io/yaml"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// maxManifestObjects caps the objects one apply request may hold.
const maxManifestObjects = 500

// What happened to an object of a manifest.
const (
	applyCreated    = "created"
	applyConfigured = "configured"
	applyUnchanged  = "unchanged"
	// applyApplied: the apply worked, but the user may not read the object,
	// so whether it existed or changed is unknown.
	applyApplied = "applied"
	// applySkipped: a dry run can't check it, because it needs a namespace
	// or CustomResourceDefinition that the same manifest creates.
	applySkipped = "skipped"
	applyError   = "error"
)

// crdEstablishTimeout is how long an apply waits for a
// CustomResourceDefinition it created before applying objects of its kind.
const crdEstablishTimeout = 10 * time.Second

// applyObjectBudget is how long applying one object may take, a GET and
// an apply: one the request can't start that long before its deadline
// isn't applied, and its result says so, so the answer still has a
// result for every object.
const applyObjectBudget = 2 * time.Second

// applyAtOnce is how many objects of one kind an apply sends at a time.
const applyAtOnce = 8

// manifestSeparator is a line between YAML documents: "---", optionally
// followed by a comment.
var manifestSeparator = regexp.MustCompile(`^---(\s+#.*)?$`)

// yamlErrorLine reads the line number out of a YAML parser error.
var yamlErrorLine = regexp.MustCompile(`yaml: line (\d+): (.*)`)

var crdGVR = schema.GroupVersionResource{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"}

// clusterScopedResources are the cluster-scoped kinds of the static GVR
// table that builtinResources leaves out. They are only consulted without
// API discovery.
var clusterScopedResources = map[string]bool{
	"customresourcedefinitions": true, "priorityclasses": true, "ingressclasses": true, "runtimeclasses": true,
	"csidrivers": true, "csinodes": true, "volumeattachments": true, "certificatesigningrequests": true,
	"mutatingwebhookconfigurations": true, "validatingwebhookconfigurations": true,
}

// ApplyResourceRequest is the JSON body for POST /api/v1/apply.
type ApplyResourceRequest struct {
	// YAML is the manifest: one or more objects as YAML or JSON.
	YAML string `json:"yaml"`
	// Namespace is where objects of namespaced kinds that name no namespace
	// go, as with kubectl apply -n. Empty means "default".
	Namespace string `json:"namespace,omitempty"`
}

// ApplyResult is what happened to one object of a manifest.
type ApplyResult struct {
	// Document is the object's YAML document, counting from 0 and leaving
	// out empty ones; Item is its index when the document is a List.
	Document int  `json:"document"`
	Item     *int `json:"item,omitempty"`
	// Line is the 1-based line of the manifest the result is about: where
	// the document starts, or where a YAML error is.
	Line       int    `json:"line"`
	APIVersion string `json:"apiVersion,omitempty"`
	Kind       string `json:"kind,omitempty"`
	Name       string `json:"name,omitempty"`
	Namespace  string `json:"namespace,omitempty"`
	// NamespaceDefaulted is set when the namespace came from the request
	// because the object named none.
	NamespaceDefaulted bool `json:"namespaceDefaulted,omitempty"`
	// Action is created, configured, unchanged, applied, skipped or error.
	Action string `json:"action"`
	// Message says why an object failed or was skipped, in the API
	// server's words where it answered.
	Message string `json:"message,omitempty"`
	// Reason is the API server's reason for a failure, such as Invalid.
	Reason string `json:"reason,omitempty"`
	// Conflict is set when fields the object sets belong to another field
	// manager. Applying again with force=true takes them over.
	Conflict bool `json:"conflict,omitempty"`
	// Before and After are the live object and what the API server would
	// store, for objects a dry run would change. managedFields are left
	// out and Secret values read "REDACTED".
	Before map[string]any `json:"before,omitempty"`
	After  map[string]any `json:"after,omitempty"`
}

// ApplyResponse is the result of POST /api/v1/apply, in the manifest's
// order.
type ApplyResponse struct {
	DryRun  bool          `json:"dryRun"`
	Results []ApplyResult `json:"results"`
	// Failed counts the results with action "error".
	Failed int `json:"failed"`
}

// handleApplyResource creates or updates the objects of a manifest, as
// kubectl apply --server-side -f does.
//
//	POST /api/v1/apply[?dryRun=true][&force=true]
//
// Request body: {"yaml": "<manifest>", "namespace": "<default namespace>"}
//
// The manifest holds one or more objects as YAML or JSON: documents
// separated by "---" lines, each an object or a List of them. Every object
// goes through Server-Side Apply with field manager "kubeglass", as the
// signed-in user, so Kubernetes RBAC decides; an object with only
// generateName is created instead. Namespaces go first, then
// CustomResourceDefinitions (waiting until each is established), then the
// rest in the manifest's order. One object failing doesn't stop the others.
//
// Without force, fields owned by another manager (Helm, Argo CD, kubectl)
// make the object fail with a conflict; force=true takes them over. With
// dryRun=true (or All) the API server checks every object, admission
// webhooks included, without saving anything.
//
// The response has a result per object, in the manifest's order. The
// status is 200 when at least one object was applied, skipped or passed
// the dry run, and 422 (error "apply_failed", the results in "data") when
// every object failed.
// applyPattern, applyYAMLPattern and applyClusterYAMLPattern are the
// routes that take a manifest, whose body may be as large as
// max_dynamic_body_size (YAMLApplyPatterns).
const (
	applyPattern            = "POST /api/v1/apply"
	applyYAMLPattern        = "PUT /api/v1/namespaces/{namespace}/{resource}/{name}/yaml"
	applyClusterYAMLPattern = "PUT /api/v1/cluster/{resource}/{name}/yaml"
)

// YAMLApplyPatterns are the routes whose bodies the server limits to
// max_dynamic_body_size rather than max_request_body_size: a manifest, or
// a Secret near its 1 MiB in base64, is larger than an ordinary request.
var YAMLApplyPatterns = []string{applyPattern, applyYAMLPattern, applyClusterYAMLPattern}

// writeManifestBodyError answers a manifest body that couldn't be read:
// 413 past limit, 400 when it isn't the JSON expected.
func writeManifestBodyError(w http.ResponseWriter, r *http.Request, err error, limit int64) {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		writeError(w, r, http.StatusRequestEntityTooLarge, ErrCodeBodyTooLarge,
			fmt.Sprintf("The manifest is larger than %d MiB, the most the server takes (max_dynamic_body_size).", limit>>20))
		return
	}
	writeError(w, r, http.StatusBadRequest, "invalid_body", "request body must be JSON with a 'yaml' field")
}

func (h *Handler) handleApplyResource(w http.ResponseWriter, r *http.Request) {
	userID, _ := getUserFromContext(r)

	var req ApplyResourceRequest
	// Use MaxDynamicBodySize for the generic apply endpoint since YAML manifests
	// (especially CRDs or large ConfigMaps) can exceed the standard request limit.
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, h.config.MaxDynamicBodySize)).Decode(&req); err != nil {
		writeManifestBodyError(w, r, err, h.config.MaxDynamicBodySize)
		return
	}
	if strings.TrimSpace(req.YAML) == "" {
		writeError(w, r, http.StatusBadRequest, "empty_yaml",
			"YAML content must not be empty")
		return
	}
	namespace := req.Namespace
	if namespace == "" {
		namespace = metav1.NamespaceDefault
	} else if err := validateK8sNamespace(namespace); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
		return
	}

	objects := readManifest(req.YAML)
	if len(objects) == 0 {
		writeError(w, r, http.StatusBadRequest, "no_objects", "the YAML holds no Kubernetes objects")
		return
	}
	if len(objects) > maxManifestObjects {
		writeError(w, r, http.StatusBadRequest, "too_many_objects",
			fmt.Sprintf("the manifest holds %d objects; apply at most %d at a time", len(objects), maxManifestObjects))
		return
	}

	q := r.URL.Query()
	ctx, cancel := answerBy(r)
	defer cancel()
	a := &manifestApply{
		h:         h,
		r:         r,
		ctx:       ctx,
		dyn:       h.kubeManager.Request(r.Context()).Dynamic,
		dryRun:    q.Get("dryRun") == "true" || q.Get("dryRun") == metav1.DryRunAll,
		force:     q.Get("force") == "true",
		namespace: namespace,
	}
	if h.discovery != nil {
		a.discovery = requestDiscovery(r.Context(), h.kubeManager, h.discovery)
	}

	h.logger.Info().Str("user", userID).Int("objects", len(objects)).Bool("dryRun", a.dryRun).Msg("Applying manifest")
	resp := a.run(objects)

	if resp.Failed == len(resp.Results) {
		writeJSON(w, http.StatusUnprocessableEntity, map[string]any{
			"error":   "apply_failed",
			"message": failureSummary(resp.Results),
			"data":    resp,
		})
		return
	}
	writeJSON(w, http.StatusOK, Response{Data: resp})
}

// failureSummary is the message of a response in which every object failed.
func failureSummary(results []ApplyResult) string {
	first := results[0]
	if len(results) == 1 || first.Name == "" {
		return first.Message
	}
	return fmt.Sprintf("%s %q: %s", first.Kind, first.Name, first.Message)
}

// manifestObject is one object read from a manifest.
type manifestObject struct {
	document int
	item     *int
	line     int
	obj      *unstructured.Unstructured
	// err is why the document could not be read; errLine is the line it
	// refers to, when the parser said.
	err     string
	errLine int
}

// readManifest splits a manifest into its objects, as kubectl apply -f
// does: documents separated by "---" lines, each an object or a List of
// objects. Documents without content are left out. A document that can't
// be read comes back with err set, so the rest can still be applied.
func readManifest(text string) []manifestObject {
	lines := strings.Split(text, "\n")
	var out []manifestObject
	document, start := 0, 0
	read := func(end int) {
		objs, ok := readDocument(lines[start:end], start+1, document)
		if ok {
			out = append(out, objs...)
			document++
		}
	}
	for i, l := range lines {
		if manifestSeparator.MatchString(strings.TrimRight(l, " \t\r")) {
			read(i)
			start = i + 1
		}
	}
	read(len(lines))
	return out
}

// readDocument reads one YAML document, whose first line is line firstLine
// of the manifest. ok is false for a document with nothing but blank lines
// and comments.
func readDocument(lines []string, firstLine, document int) (objs []manifestObject, ok bool) {
	line := 0
	for i, l := range lines {
		if t := strings.TrimSpace(l); t != "" && !strings.HasPrefix(t, "#") {
			line = firstLine + i
			break
		}
	}
	if line == 0 {
		return nil, false
	}
	base := manifestObject{document: document, line: line}
	j, err := yaml.YAMLToJSON([]byte(strings.Join(lines, "\n")))
	if err != nil {
		base.err, base.errLine = yamlErrorMessage(err, firstLine)
		return []manifestObject{base}, true
	}
	var v any
	if err := utiljson.Unmarshal(j, &v); err != nil {
		base.err = "the document is not valid YAML or JSON"
		return []manifestObject{base}, true
	}
	m, isMap := v.(map[string]any)
	switch {
	case v == nil:
		return nil, true
	case !isMap:
		base.err = "the document is not an object; each document must be a mapping with apiVersion, kind and metadata"
		return []manifestObject{base}, true
	}
	kind, _ := m["kind"].(string)
	items, isList := m["items"].([]any)
	if !isList || !strings.HasSuffix(kind, "List") {
		base.obj = &unstructured.Unstructured{Object: m}
		return []manifestObject{base}, true
	}
	for i, it := range items {
		o := base
		o.item = &i
		if im, ok := it.(map[string]any); ok {
			o.obj = &unstructured.Unstructured{Object: im}
		} else {
			o.err = fmt.Sprintf("item %d of the %s is not an object", i, kind)
		}
		objs = append(objs, o)
	}
	return objs, true
}

// yamlErrorMessage turns a YAML parser error into a message with the
// manifest's line number, and that line.
func yamlErrorMessage(err error, firstLine int) (string, int) {
	msg := err.Error()
	if m := yamlErrorLine.FindStringSubmatch(msg); m != nil {
		if n, convErr := strconv.Atoi(m[1]); convErr == nil {
			line := firstLine + n - 1
			return fmt.Sprintf("line %d: %s", line, m[2]), line
		}
	}
	return strings.TrimPrefix(msg, "error converting YAML to JSON: "), 0
}

// applyTarget is where an object goes.
type applyTarget struct {
	gvr        schema.GroupVersionResource
	namespaced bool
	// crd names the manifest's CustomResourceDefinition for the kind, when
	// the cluster doesn't serve the kind yet.
	crd string
}

// manifestApply applies the objects of one request.
type manifestApply struct {
	h *Handler
	r *http.Request
	// ctx is the request's, ended in time to answer (answerBy).
	ctx       context.Context
	dyn       dynamic.Interface
	discovery *k8s.ResourceDiscovery
	dryRun    bool
	force     bool
	// namespace is for objects of namespaced kinds that name none.
	namespace string
	// crds are the kinds the manifest's CustomResourceDefinitions define.
	crds map[schema.GroupVersionKind]applyTarget
	// refreshed is set once discovery was refreshed for an unknown kind.
	refreshed bool
	// served are the resources of the group versions looked up for this
	// apply (servedAt), nil for one whose lookup failed.
	served map[schema.GroupVersion][]metav1.APIResource
}

func (a *manifestApply) run(objects []manifestObject) ApplyResponse {
	a.crds = manifestCRDs(objects)
	results := make([]ApplyResult, len(objects))
	targets := make([]applyTarget, len(objects))
	for i := range objects {
		results[i], targets[i] = a.prepare(&objects[i])
	}

	// Namespaces the manifest creates, and what happened to its
	// CustomResourceDefinitions: a dry run creates neither, so the API
	// server can't check objects in them.
	newNamespaces := map[string]bool{}
	crdOutcome := map[string]string{}
	established := map[string]bool{}
	appliedCRD := false
	order := applyOrder(objects, results)
	// Namespaces and CustomResourceDefinitions first, one at a time: the
	// rest needs to know how they went.
	rest := order
	for len(rest) > 0 && applyRank(results[rest[0]]) < 2 {
		i := rest[0]
		if tooLate(startBy(a.r, applyObjectBudget)) {
			break
		}
		rest = rest[1:]
		res, t := &results[i], targets[i]
		a.apply(objects[i].obj, t, res)
		switch {
		case res.Kind == "Namespace" && res.Action == applyCreated:
			newNamespaces[res.Name] = true
		case t.gvr == crdGVR:
			crdOutcome[res.Name] = res.Action
			appliedCRD = appliedCRD || (!a.dryRun && res.Action != applyError && res.Action != applyUnchanged)
		}
	}
	// Then the rest in the manifest's order, a run of objects of one kind
	// a few at a time, as Helm creates each kind's objects.
	for len(rest) > 0 && applyRank(results[rest[0]]) == 2 {
		n := applyBatch(rest, results, targets)
		var wg sync.WaitGroup
		slots := make(chan struct{}, applyAtOnce)
		for _, i := range rest[:n] {
			res, t := &results[i], targets[i]
			if msg, action := a.skipReason(res, t, crdOutcome, newNamespaces); action != "" {
				res.Action, res.Message = action, msg
				continue
			}
			if t.crd != "" && !established[t.crd] {
				a.waitEstablished(t.crd)
				established[t.crd] = true
			}
			if tooLate(startBy(a.r, applyObjectBudget)) {
				break
			}
			slots <- struct{}{}
			wg.Go(func() {
				defer func() { <-slots }()
				a.apply(objects[i].obj, t, res)
			})
		}
		wg.Wait()
		if tooLate(startBy(a.r, applyObjectBudget)) {
			break
		}
		rest = rest[n:]
	}
	// What there was no time for.
	for _, i := range rest {
		if results[i].Action == "" {
			results[i].Action = applyError
			results[i].Message = "not applied: KubeGlass ran out of time for this request before it; apply the manifest again to apply it and the objects after it"
		}
	}

	if appliedCRD && a.discovery != nil {
		// So the UI lists the new kinds now, not at the next refresh.
		ctx, cancel := context.WithTimeout(a.ctx, 5*time.Second)
		if err := a.discovery.Refresh(ctx); err != nil {
			a.h.logger.Debug().Err(err).Msg("Refreshing discovery after applying CustomResourceDefinitions failed")
		}
		cancel()
	}

	resp := ApplyResponse{DryRun: a.dryRun, Results: results}
	for _, res := range results {
		if res.Action == applyError {
			resp.Failed++
		}
	}
	return resp
}

// prepare checks an object, finds its kind and fills in its namespace.
// The result's action is set when the object can't be applied.
func (a *manifestApply) prepare(o *manifestObject) (ApplyResult, applyTarget) {
	res := ApplyResult{Document: o.document, Item: o.item, Line: o.line}
	fail := func(msg string) (ApplyResult, applyTarget) {
		res.Action, res.Message = applyError, msg
		return res, applyTarget{}
	}
	if o.err != "" {
		if o.errLine > 0 {
			res.Line = o.errLine
		}
		return fail(o.err)
	}
	obj := o.obj
	res.APIVersion, res.Kind, res.Name, res.Namespace = obj.GetAPIVersion(), obj.GetKind(), obj.GetName(), obj.GetNamespace()
	if res.APIVersion == "" || res.Kind == "" {
		return fail("apiVersion and kind are required")
	}
	gv, err := schema.ParseGroupVersion(res.APIVersion)
	if err != nil {
		return fail(fmt.Sprintf("apiVersion %q is not valid", res.APIVersion))
	}
	if res.Name == "" && obj.GetGenerateName() == "" {
		return fail("metadata.name is required")
	}
	if res.Name != "" {
		if msg := pathSegmentProblem(res.Name); msg != "" {
			return fail(fmt.Sprintf("metadata.name %q %s", res.Name, msg))
		}
	}

	t, ok := a.target(gv.WithKind(res.Kind))
	if !ok {
		return fail(a.missingKind(gv.WithKind(res.Kind), res.APIVersion))
	}
	switch {
	case !t.namespaced:
		obj.SetNamespace("")
		res.Namespace = ""
	case res.Namespace == "":
		obj.SetNamespace(a.namespace)
		res.Namespace, res.NamespaceDefaulted = a.namespace, true
	default:
		if err := validateK8sNamespace(res.Namespace); err != nil {
			return fail(err.Error())
		}
	}
	return res, t
}

// pathSegmentProblem says what is wrong with a name that can't be part of
// an API path, or "" when nothing is. The API server checks the rest.
func pathSegmentProblem(name string) string {
	if name == "." || name == ".." {
		return "is not allowed"
	}
	if strings.ContainsAny(name, "/%") {
		return "must not contain / or %"
	}
	return ""
}

// target finds the resource for a kind: from discovery, then from the
// manifest's CustomResourceDefinitions, then in the group version asked
// for when the cluster serves it. Without discovery (still loading) the
// built-in table is used. An unknown kind refreshes discovery once, for
// CustomResourceDefinitions installed since the last refresh.
func (a *manifestApply) target(gvk schema.GroupVersionKind) (applyTarget, bool) {
	if a.discovery != nil && len(a.discovery.Resources()) > 0 {
		if res, ok := a.discovery.FindResource(gvk); ok {
			return applyTarget{gvr: schema.GroupVersionResource{Group: res.Group, Version: res.Version, Resource: res.Name}, namespaced: res.Namespaced}, true
		}
		if t, ok := a.crds[gvk]; ok {
			return t, true
		}
		if t, ok := a.servedAt(gvk); ok {
			return t, true
		}
		if a.refreshed {
			return applyTarget{}, false
		}
		a.refreshed = true
		ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
		defer cancel()
		if err := a.discovery.Refresh(ctx); err != nil {
			return applyTarget{}, false
		}
		if res, ok := a.discovery.FindResource(gvk); ok {
			return applyTarget{gvr: schema.GroupVersionResource{Group: res.Group, Version: res.Version, Resource: res.Name}, namespaced: res.Namespaced}, true
		}
		// The refresh can have brought new group versions.
		a.served = nil
		return a.servedAt(gvk)
	}
	if t, ok := a.crds[gvk]; ok {
		return t, true
	}
	gvr, ok := knownGVKToGVR[gvk]
	if !ok {
		gvr, _ = meta.UnsafeGuessKindToResource(gvk)
	}
	namespaced := !clusterScopedResources[gvr.Resource]
	if b, ok := builtinResources[gvr.Resource]; ok && b.gvr.Group == gvr.Group {
		namespaced = b.namespaced
	}
	return applyTarget{gvr: gvr, namespaced: namespaced}, true
}

// servedAt finds a kind in the group version the manifest names, when the
// cluster serves that version: discovery keeps each kind at its group's
// preferred version only (autoscaling/v2 for HorizontalPodAutoscalers),
// and kubectl applies any served version, which the API server converts.
// The kind is looked up in that very version, since a group can serve
// other kinds in its other versions. Each group version is asked once per
// apply.
func (a *manifestApply) servedAt(gvk schema.GroupVersionKind) (applyTarget, bool) {
	gv := gvk.GroupVersion()
	group, ok := a.discovery.ServedGroup(gv.Group)
	if !ok || !slices.Contains(group.Versions, gv.Version) {
		return applyTarget{}, false
	}
	resources, asked := a.served[gv]
	if !asked {
		ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
		var err error
		resources, err = a.discovery.ResourcesFor(ctx, gv)
		cancel()
		if err != nil {
			a.h.logger.Debug().Err(err).Msg("Looking up the kinds of a group version for an apply failed")
		}
		if a.served == nil {
			a.served = map[schema.GroupVersion][]metav1.APIResource{}
		}
		a.served[gv] = resources
	}
	for _, r := range resources {
		if r.Kind == gvk.Kind && !strings.Contains(r.Name, "/") {
			return applyTarget{gvr: gv.WithResource(r.Name), namespaced: r.Namespaced}, true
		}
	}
	return applyTarget{}, false
}

// missingKind says why a kind can't be applied: its group doesn't serve
// the version asked for, naming those it does, or the cluster has no such
// kind.
func (a *manifestApply) missingKind(gvk schema.GroupVersionKind, apiVersion string) string {
	if a.discovery != nil {
		if group, ok := a.discovery.ServedGroup(gvk.Group); ok && len(group.Versions) > 0 && !slices.Contains(group.Versions, gvk.Version) {
			name, preferred := group.Name, group.Name+"/"+group.PreferredVersion
			if name == "" {
				name, preferred = "the core API group", group.PreferredVersion
			}
			return fmt.Sprintf("this cluster serves %s at %s, not %s; change apiVersion to one of those, such as %s",
				name, strings.Join(group.Versions, ", "), gvk.Version, preferred)
		}
	}
	return fmt.Sprintf("this cluster has no kind %q in %q; install its CustomResourceDefinition first, or put it in this manifest", gvk.Kind, apiVersion)
}

// manifestCRDs reads the kinds the manifest's CustomResourceDefinitions
// define, so objects of those kinds can follow them in one apply.
func manifestCRDs(objects []manifestObject) map[schema.GroupVersionKind]applyTarget {
	crds := map[schema.GroupVersionKind]applyTarget{}
	for _, o := range objects {
		if o.obj == nil || o.obj.GetKind() != "CustomResourceDefinition" || !strings.HasPrefix(o.obj.GetAPIVersion(), "apiextensions.k8s.io/") {
			continue
		}
		group, _, _ := unstructured.NestedString(o.obj.Object, "spec", "group")
		kind, _, _ := unstructured.NestedString(o.obj.Object, "spec", "names", "kind")
		plural, _, _ := unstructured.NestedString(o.obj.Object, "spec", "names", "plural")
		scope, _, _ := unstructured.NestedString(o.obj.Object, "spec", "scope")
		versions, _, _ := unstructured.NestedSlice(o.obj.Object, "spec", "versions")
		if group == "" || kind == "" || plural == "" {
			continue
		}
		for _, v := range versions {
			name, _ := v.(map[string]any)["name"].(string)
			if name == "" {
				continue
			}
			crds[schema.GroupVersionKind{Group: group, Version: name, Kind: kind}] = applyTarget{
				gvr:        schema.GroupVersionResource{Group: group, Version: name, Resource: plural},
				namespaced: scope != "Cluster",
				crd:        o.obj.GetName(),
			}
		}
	}
	return crds
}

// applyOrder is the order to apply objects in: Namespaces, then
// CustomResourceDefinitions, then the rest as the manifest has them.
// Objects that already failed keep their place; they are skipped.
func applyOrder(objects []manifestObject, results []ApplyResult) []int {
	order := make([]int, 0, len(objects))
	for i := range objects {
		if results[i].Action == "" {
			order = append(order, i)
		}
	}
	slices.SortStableFunc(order, func(x, y int) int { return applyRank(results[x]) - applyRank(results[y]) })
	return order
}

// applyRank is when an object is applied: Namespaces (0), then
// CustomResourceDefinitions (1), then the rest (2).
func applyRank(res ApplyResult) int {
	switch {
	case res.Kind == "Namespace" && res.APIVersion == "v1":
		return 0
	case res.Kind == "CustomResourceDefinition" && strings.HasPrefix(res.APIVersion, "apiextensions.k8s.io/"):
		return 1
	default:
		return 2
	}
}

// applyBatch is how many of order's first objects go to the API server
// together: those of one kind in a row, up to one that names an object of
// the batch again, which has to wait for the first.
func applyBatch(order []int, results []ApplyResult, targets []applyTarget) int {
	first := targets[order[0]].gvr
	seen := map[string]bool{}
	n := 0
	for _, i := range order {
		if targets[i].gvr != first {
			break
		}
		if key := results[i].Namespace + "/" + results[i].Name; results[i].Name != "" {
			if seen[key] {
				break
			}
			seen[key] = true
		}
		n++
	}
	return n
}

// skipReason says why an object isn't applied, as its action and message,
// when the manifest's own Namespaces and CustomResourceDefinitions stand in
// its way; action is "" otherwise.
func (a *manifestApply) skipReason(res *ApplyResult, t applyTarget, crdOutcome map[string]string, newNamespaces map[string]bool) (msg, action string) {
	switch {
	case t.crd != "" && a.dryRun && crdOutcome[t.crd] == applyCreated:
		return fmt.Sprintf("its CustomResourceDefinition %q is in this manifest, and a dry run doesn't create it, so the API server can't check this object yet", t.crd), applySkipped
	case t.crd != "" && crdOutcome[t.crd] == applyError:
		return fmt.Sprintf("not applied because its CustomResourceDefinition %q in this manifest failed", t.crd), applyError
	case t.namespaced && a.dryRun && newNamespaces[res.Namespace]:
		return fmt.Sprintf("namespace %q is created by this manifest, and a dry run doesn't create it, so the API server can't check this object yet", res.Namespace), applySkipped
	}
	return "", ""
}

// waitEstablished waits until a CustomResourceDefinition this request
// applied is established, so objects of its kind can be applied.
func (a *manifestApply) waitEstablished(name string) {
	ctx, cancel := context.WithTimeout(a.ctx, crdEstablishTimeout)
	defer cancel()
	for {
		crd, err := a.dyn.Resource(crdGVR).Get(ctx, name, metav1.GetOptions{})
		if err == nil && crdEstablished(crd) {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func crdEstablished(crd *unstructured.Unstructured) bool {
	conditions, _, _ := unstructured.NestedSlice(crd.Object, "status", "conditions")
	for _, c := range conditions {
		m, _ := c.(map[string]any)
		if m["type"] == "Established" && m["status"] == "True" {
			return true
		}
	}
	return false
}

// apply sends one object to the API server and records what happened.
func (a *manifestApply) apply(obj *unstructured.Unstructured, t applyTarget, res *ApplyResult) {
	ctx := a.ctx
	var ri dynamic.ResourceInterface = a.dyn.Resource(t.gvr)
	if t.namespaced {
		ri = a.dyn.Resource(t.gvr).Namespace(res.Namespace)
	}
	secret := isSecretResource(t.gvr.Group, t.gvr.Resource)

	// What is there now, to tell created from configured and unchanged.
	var before *unstructured.Unstructured
	readable := true
	if res.Name != "" {
		live, err := ri.Get(ctx, res.Name, metav1.GetOptions{})
		switch {
		case err == nil:
			before = live
		case !apierrors.IsNotFound(err):
			readable = false
		}
	}

	if secret {
		if err := restoreRedactedSecretData(ctx, a.dyn, res.Namespace, obj); err != nil {
			res.Action, res.Message = applyError, redactedSecretMessage(err)
			return
		}
	}
	// The API server refuses an apply that carries managedFields, which
	// kubectl get -o yaml --show-managed-fields includes.
	obj.SetManagedFields(nil)
	if before == nil && readable {
		// A copy of another object, or of one since deleted: what the API
		// server set on that one would fail the create (uid mismatch,
		// resourceVersion set).
		for _, f := range []string{"uid", "resourceVersion", "creationTimestamp", "generation", "selfLink", "deletionTimestamp", "deletionGracePeriodSeconds"} {
			unstructured.RemoveNestedField(obj.Object, "metadata", f)
		}
	}

	var dryRun []string
	if a.dryRun {
		dryRun = []string{metav1.DryRunAll}
	}
	var result *unstructured.Unstructured
	var err error
	for attempt := 0; ; attempt++ {
		if res.Name == "" {
			// Apply needs a name; with only generateName, create it.
			result, err = ri.Create(ctx, obj, metav1.CreateOptions{DryRun: dryRun, FieldManager: "kubeglass", FieldValidation: metav1.FieldValidationStrict})
		} else {
			var data []byte
			if data, err = json.Marshal(obj.Object); err == nil {
				result, err = ri.Patch(ctx, res.Name, types.ApplyPatchType, data, metav1.PatchOptions{
					FieldManager: "kubeglass", Force: &a.force, DryRun: dryRun, FieldValidation: metav1.FieldValidationStrict,
				})
			}
		}
		// The API server can take a moment to serve a kind whose
		// CustomResourceDefinition was just established.
		if err == nil || t.crd == "" || !apierrors.IsNotFound(err) || attempt >= 4 {
			break
		}
		time.Sleep(500 * time.Millisecond)
	}
	if err != nil {
		a.fail(res, err)
		return
	}

	res.Name = result.GetName()
	switch {
	case !readable:
		res.Action = applyApplied
	case before == nil:
		res.Action = applyCreated
	case sameObject(before, result):
		res.Action = applyUnchanged
	default:
		res.Action = applyConfigured
		if a.dryRun {
			res.Before, res.After = shownObject(before, secret), shownObject(result, secret)
		}
	}
	if !a.dryRun {
		a.h.auditLog(a.r, "apply", t.gvr.Resource, res.Namespace, res.Name, res.Action)
	}
}

// fail records an API error: the API server's own message, as kubectl
// shows it.
func (a *manifestApply) fail(res *ApplyResult, err error) {
	res.Action = applyError
	var status apierrors.APIStatus
	switch {
	case errors.As(err, &status):
		s := status.Status()
		res.Reason, res.Message = string(s.Reason), s.Message
		if s.Details != nil {
			for _, c := range s.Details.Causes {
				res.Conflict = res.Conflict || c.Type == metav1.CauseTypeFieldManagerConflict
			}
		}
		if res.Message == "" {
			res.Message = fmt.Sprintf("the API server answered %d %s", s.Code, s.Reason)
		}
	case errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled):
		res.Message = "KubeGlass ran out of time for this request while applying it, so whether it was applied is unknown; apply the manifest again"
	case isNetworkError(err):
		res.Message = "the Kubernetes API server is unreachable"
	default:
		a.h.logger.Error().Err(err).Str("kind", res.Kind).Str("name", res.Name).Msg("Applying an object failed")
		res.Message = "applying it failed; the KubeGlass server log has the details"
	}
}

// sameObject reports whether an apply left an object as it was. A write
// that only changed managedFields (the API server records them on the
// first apply to an object made otherwise) is no change.
func sameObject(before, after *unstructured.Unstructured) bool {
	b, c := before.DeepCopy(), after.DeepCopy()
	for _, o := range []*unstructured.Unstructured{b, c} {
		o.SetManagedFields(nil)
		o.SetResourceVersion("")
	}
	return reflect.DeepEqual(b.Object, c.Object)
}

// shownObject is an object as the UI shows it: without managedFields, and
// with Secret values hidden as they are on GET.
func shownObject(obj *unstructured.Unstructured, secret bool) map[string]any {
	o := obj.DeepCopy()
	o.SetManagedFields(nil)
	if secret {
		redactUnstructuredSecret(o.Object)
	}
	return o.Object
}
