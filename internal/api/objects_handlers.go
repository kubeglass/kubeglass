// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/problems"
	"github.com/kubeglass/kubeglass/internal/status"
)

// objectsPageSize is how many objects each request to the API server asks
// for while the handler follows continue tokens.
const objectsPageSize = 500

// maxObjectPages bounds how far a list follows continue tokens.
const maxObjectPages = 200

// tableAccept asks the API server for its Table form of a list, which
// carries kubectl's printer columns (a CRD's additionalPrinterColumns too).
const tableAccept = "application/json;as=Table;v=v1;g=meta.k8s.io,application/json"

// ObjectsResponse is what GET /api/v1/objects/... returns.
type ObjectsResponse struct {
	// Data is every object, complete (no paging), without managedFields
	// and with Secret values emptied.
	Data []any `json:"data"`
	// Summaries holds each object's status summary, by UID.
	Summaries map[string]status.Summary `json:"summaries"`
	// Columns and Cells come from the API server's Table form (table=1):
	// kubectl's columns for the kind and each object's values, by UID.
	Columns []metav1.TableColumnDefinition `json:"columns,omitempty"`
	Cells   map[string][]any               `json:"cells,omitempty"`
	// ListVersion names exactly these objects (k8s.ListVersion). A watch
	// opened with it doesn't send them again. Empty when the list was cut
	// short.
	ListVersion string `json:"listVersion,omitempty"`

	// fingerprint and resourceVersion make up ListVersion; complete says
	// the list holds every object.
	fingerprint     k8s.ListFingerprint
	resourceVersion string
	complete        bool
	// env is what the summaries need besides the objects.
	env status.Env
}

// finish sets ListVersion from what the list collected.
func (out *ObjectsResponse) finish() {
	if out.complete {
		out.ListVersion = k8s.ListVersion{Fingerprint: out.fingerprint.Sum(), ResourceVersion: out.resourceVersion}.String()
	}
}

// handleListObjects lists any kind with a status summary for each object.
//
// GET /api/v1/objects/{group}/{version}/{resource}?namespace=&labelSelector=&fieldSelector=&table=1
//
// "_core" stands for the core group. Kinds the informer cache keeps are
// served from it; the rest, and every table=1 request, go to the API
// server, following continue tokens until the list is complete.
// Requests run as the signed-in user, so a 403 from the API server comes
// back as 403.
func (h *Handler) handleListObjects(w http.ResponseWriter, r *http.Request) {
	group := r.PathValue("group")
	if group == "_core" {
		group = ""
	}
	version := r.PathValue("version")
	resource := r.PathValue("resource")
	if err := validateDynamicPathVars(group, version, resource); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidPathParams, err.Error())
		return
	}
	namespace := queryParam(r, "namespace", "")
	if namespace != "" {
		if err := validateK8sNamespace(namespace); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
			return
		}
	}
	ctx := r.Context()
	namespace = h.dynamicNamespace(ctx, group, resource, namespace)
	if h.discovery != nil && !requestDiscovery(ctx, h.kubeManager, h.discovery).SupportsVerb(group, version, resource, "list") {
		writeError(w, r, http.StatusMethodNotAllowed, ErrCodeMethodNotAllowed,
			fmt.Sprintf("the list operation is not supported for %s", resource))
		return
	}

	gvr := schema.GroupVersionResource{Group: group, Version: version, Resource: resource}
	labelSelector := queryParam(r, "labelSelector", "")
	fieldSelector := queryParam(r, "fieldSelector", "")
	clients := h.kubeManager.Request(ctx)
	now := time.Now()
	out := ObjectsResponse{Data: []any{}, Summaries: map[string]status.Summary{}, env: h.statusEnv(ctx, clients, gvr)}

	if queryParam(r, "table", "") == "1" {
		if err := listTable(ctx, clients, gvr, namespace, labelSelector, fieldSelector, now, &out); err != nil {
			formatResourceError(w, r, err, resource, "")
			return
		}
		out.finish()
		writeJSON(w, http.StatusOK, out)
		return
	}

	if objs, ok := h.listCachedObjects(ctx, clients, gvr, namespace, labelSelector, fieldSelector); ok {
		for _, obj := range objs {
			addCachedObject(&out, obj, now)
		}
		out.complete = true
		out.finish()
		writeJSON(w, http.StatusOK, out)
		return
	}

	opts := metav1.ListOptions{LabelSelector: labelSelector, FieldSelector: fieldSelector, Limit: objectsPageSize}
	list, err := listFromAPIServer(ctx, clients, gvr, namespace, opts)
	if err != nil {
		formatResourceError(w, r, err, resource, "")
		return
	}
	secrets := isSecretResource(group, resource)
	for i := range list.items {
		addUnstructured(&out, &list.items[i], secrets, now)
	}
	out.resourceVersion = list.resourceVersion
	out.complete = list.complete
	out.finish()
	writeJSON(w, http.StatusOK, out)
}

// statusEnv is what the summaries of gvr's objects in clients' cluster
// need besides the objects: for claims, how the storage classes bind; for
// Deployments, their pods that aren't ready.
func (h *Handler) statusEnv(ctx context.Context, clients *k8s.Clients, gvr schema.GroupVersionResource) status.Env {
	if clients == nil {
		return status.Env{}
	}
	switch {
	case gvr.Group == "" && gvr.Resource == "persistentvolumeclaims":
		return status.Env{WaitsForConsumer: h.kubeManager.ListCache().WaitsForConsumer(ctx, clients)}
	case gvr.Group == "apps" && gvr.Resource == "deployments":
		// From the API server where the cache can't serve them, as for
		// Problems: a user may list pods in some namespaces only.
		return status.Env{NotReadyPods: problems.NotReadyPods(ctx, h.objectLister(clients))}
	}
	return status.Env{}
}

// listCachedObjects answers from the informer cache when it can.
func (h *Handler) listCachedObjects(ctx context.Context, clients *k8s.Clients, gvr schema.GroupVersionResource, namespace, labelSelector, fieldSelector string) ([]runtime.Object, bool) {
	if !k8s.IsCached(gvr) {
		return nil, false
	}
	labelSel, err := labels.Parse(labelSelector)
	if err != nil {
		return nil, false // the API server reports the bad selector
	}
	fieldSel, err := fields.ParseSelector(fieldSelector)
	if err != nil {
		return nil, false
	}
	return h.kubeManager.ListCache().List(ctx, clients, gvr, namespace, labelSel, fieldSel)
}

// rowKey is what an object's summary and cells are kept under: its uid, or
// for an object that has none (PodMetrics) its namespace and name, as the
// web reads them (kinds/useObjects uidOf).
func rowKey(m metav1.Object) string {
	if uid := string(m.GetUID()); uid != "" {
		return uid
	}
	return m.GetNamespace() + "/" + m.GetName()
}

// addCachedObject adds a typed object from the cache. The cache's objects
// are shared, so the response gets a copy with its kind filled in.
func addCachedObject(out *ObjectsResponse, obj runtime.Object, now time.Time) {
	cp := obj.DeepCopyObject()
	if kinds, _, err := scheme.Scheme.ObjectKinds(cp); err == nil && len(kinds) > 0 {
		cp.GetObjectKind().SetGroupVersionKind(kinds[0])
	}
	if s, ok := cp.(*corev1.Secret); ok {
		for k := range s.Data {
			s.Data[k] = []byte{}
		}
		s.StringData = nil
	}
	m, ok := cp.(metav1.Object)
	if !ok {
		return
	}
	out.Data = append(out.Data, cp)
	out.Summaries[rowKey(m)] = status.OfIn(cp, now, out.env)
	out.fingerprint.Add(rowKey(m), m.GetResourceVersion())
}

// addUnstructured adds an object from the API server, trimmed like the
// cache's: no managedFields, and Secret values emptied.
func addUnstructured(out *ObjectsResponse, u *unstructured.Unstructured, secret bool, now time.Time) {
	u.SetManagedFields(nil)
	if secret || (u.GetKind() == "Secret" && u.GetAPIVersion() == "v1") {
		k8s.EmptySecretValues(u.Object)
	}
	out.Data = append(out.Data, u.Object)
	out.Summaries[rowKey(u)] = status.OfIn(u, now, out.env)
	out.fingerprint.Add(rowKey(u), u.GetResourceVersion())
}

// apiPath is gvr's path on the API server, in namespace when it isn't "".
func apiPath(gvr schema.GroupVersionResource, namespace string) string {
	path := "/apis/" + gvr.Group + "/" + gvr.Version
	if gvr.Group == "" {
		path = "/api/" + gvr.Version
	}
	if namespace != "" {
		path += "/namespaces/" + namespace
	}
	return path + "/" + gvr.Resource
}

// ObjectTableResponse is one object's row of the API server's Table form:
// the columns kubectl get prints for its kind, and its cells.
type ObjectTableResponse struct {
	Columns []metav1.TableColumnDefinition `json:"columns"`
	Cells   []any                          `json:"cells"`
}

// handleObjectTable answers one object in the API server's Table form, as
// kubectl get NAME asks for it: a GET of the object, which needs get on
// it only, not list on its kind, and the columns of the version asked
// (a CRD's additionalPrinterColumns for it), formatted as kubectl prints
// them. An API that has no Table form answers no columns.
//
// GET /api/v1/objects/{group}/{version}/{resource}/{name}?namespace=
func (h *Handler) handleObjectTable(w http.ResponseWriter, r *http.Request) {
	group := r.PathValue("group")
	if group == "_core" {
		group = ""
	}
	version, resource, name := r.PathValue("version"), r.PathValue("resource"), r.PathValue("name")
	if err := validateDynamicPathVars(group, version, resource); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidPathParams, err.Error())
		return
	}
	if err := validateObjectName(name); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidName, err.Error())
		return
	}
	namespace := queryParam(r, "namespace", "")
	if namespace != "" {
		if err := validateK8sNamespace(namespace); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
			return
		}
	}
	ctx := r.Context()
	gvr := schema.GroupVersionResource{Group: group, Version: version, Resource: resource}
	rc, ok := h.kubeManager.Request(ctx).Clientset.CoreV1().RESTClient().(*rest.RESTClient)
	if !ok || rc == nil {
		writeError(w, r, http.StatusServiceUnavailable, "NO_CLIENT", "Kubernetes client not available")
		return
	}
	raw, err := rc.Get().AbsPath(apiPath(gvr, h.dynamicNamespace(ctx, group, resource, namespace)), name).
		SetHeader("Accept", tableAccept).
		Param("includeObject", "None").
		DoRaw(ctx)
	if err != nil {
		formatResourceError(w, r, rawStatusError(raw, err), resource, name)
		return
	}
	var table metav1.Table
	out := ObjectTableResponse{Columns: []metav1.TableColumnDefinition{}, Cells: []any{}}
	if json.Unmarshal(raw, &table) == nil && table.Kind == "Table" {
		out.Columns = ensureSlice(table.ColumnDefinitions)
		if len(table.Rows) > 0 {
			out.Cells = ensureSlice(table.Rows[0].Cells)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

// rawStatusError is err from a raw read, with the API server's words: for
// an answer in JSON, client-go's error says only "unknown", and the
// body has the Status with the reason and message.
func rawStatusError(body []byte, err error) error {
	var st metav1.Status
	if len(body) > 0 && json.Unmarshal(body, &st) == nil && st.Status == metav1.StatusFailure && st.Code != 0 {
		return &apierrors.StatusError{ErrStatus: st}
	}
	return err
}

// listTable lists gvr in the API server's Table form, with each row's
// object, following continue tokens.
func listTable(ctx context.Context, clients *k8s.Clients, gvr schema.GroupVersionResource, namespace, labelSelector, fieldSelector string, now time.Time, out *ObjectsResponse) error {
	rc, ok := clients.Clientset.CoreV1().RESTClient().(*rest.RESTClient)
	if !ok || rc == nil {
		return fmt.Errorf("no REST client for %s", gvr.Resource)
	}
	path := apiPath(gvr, namespace)

	out.Cells = map[string][]any{}
	cont := ""
	for page := 0; page < maxObjectPages; page++ {
		req := rc.Get().AbsPath(path).
			SetHeader("Accept", tableAccept).
			Param("includeObject", "Object").
			Param("limit", fmt.Sprint(objectsPageSize))
		if labelSelector != "" {
			req = req.Param("labelSelector", labelSelector)
		}
		if fieldSelector != "" {
			req = req.Param("fieldSelector", fieldSelector)
		}
		if cont != "" {
			req = req.Param("continue", cont)
		}
		raw, err := req.DoRaw(ctx)
		if err != nil {
			return rawStatusError(raw, err)
		}
		var table metav1.Table
		if err := json.Unmarshal(raw, &table); err != nil {
			return fmt.Errorf("decode the table for %s: %w", gvr.Resource, err)
		}
		if out.Columns == nil {
			out.Columns = table.ColumnDefinitions
		}
		out.resourceVersion = table.ResourceVersion
		for _, row := range table.Rows {
			u := &unstructured.Unstructured{}
			if err := json.Unmarshal(row.Object.Raw, &u.Object); err != nil || u.Object == nil {
				continue
			}
			if u.GetAPIVersion() == "" {
				u.SetAPIVersion(gvr.GroupVersion().String())
			}
			addUnstructured(out, u, isSecretResource(gvr.Group, gvr.Resource), now)
			out.Cells[rowKey(u)] = row.Cells
		}
		if cont = table.Continue; cont == "" {
			out.complete = true
			break
		}
	}
	return nil
}
