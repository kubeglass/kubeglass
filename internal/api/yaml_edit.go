// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Edits from the YAML editor and the small edit dialogs, sent as kubectl
// edit sends them: a patch of what the user changed between the YAML the
// editor started from (the base) and the edited YAML, applied to the
// object as it is now. A controller writing status in between doesn't
// make the edit fail. When the object changed a field the user also
// changed, the edit is refused with those fields named, the object as it
// is now and the user's other changes moved onto it, so the editor can
// offer both instead of dropping the user's work.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"

	jsonpatch "github.com/evanphx/json-patch/v5"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	utiljson "k8s.io/apimachinery/pkg/util/json"
	"k8s.io/apimachinery/pkg/util/strategicpatch"
	yamlutil "k8s.io/apimachinery/pkg/util/yaml"
	"k8s.io/client-go/kubernetes/scheme"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

const (
	// ErrCodeEditConflict is returned, with a 409, when the object changed
	// a field since the editor loaded it that the edit changes too.
	ErrCodeEditConflict = "edit_conflict"

	// ErrCodeEditIdentity is returned, with a 422, when an edit changes
	// the object's apiVersion, kind, name or namespace, which a patch
	// can't do.
	ErrCodeEditIdentity = "edit_changes_identity"

	// ErrCodeInvalidYAML is returned, with a 422, when the YAML doesn't
	// parse as one object. The detail says where.
	ErrCodeInvalidYAML = "invalid_yaml"
)

// editConflictResponse is the body of a 409 edit_conflict: the fields both
// the edit and someone else changed, the object as it is now and the
// object as it is now with the edit's other changes on it.
type editConflictResponse struct {
	ErrorResponse
	Fields  []string       `json:"fields"`
	Live    map[string]any `json:"live"`
	Rebased map[string]any `json:"rebased"`
}

// EditRebase is what a rebase request answers: the object as it is now,
// the edit moved onto it, and the fields left out because the object
// changed them too.
type EditRebase struct {
	Live    map[string]any `json:"live"`
	Rebased map[string]any `json:"rebased"`
	Fields  []string       `json:"fields"`
}

// decodeObjectYAML parses one object from YAML or JSON. The error says
// where the YAML stops parsing.
func decodeObjectYAML(text string) (*unstructured.Unstructured, error) {
	obj := &unstructured.Unstructured{}
	if err := yamlutil.NewYAMLOrJSONDecoder(strings.NewReader(text), 4096).Decode(&obj.Object); err != nil {
		return nil, err
	}
	if len(obj.Object) == 0 {
		return nil, errors.New("no object in the YAML")
	}
	return obj, nil
}

// writeInvalidYAML answers a YAML that doesn't parse, with the parser's
// words, which name the line, as the detail.
func writeInvalidYAML(w http.ResponseWriter, r *http.Request, err error) {
	writeKubeReasonError(w, r, http.StatusUnprocessableEntity, ErrCodeInvalidYAML, "the YAML is not a valid Kubernetes object", yamlErrorText(err))
}

// yamlErrorText is a parse error without the decoder's prefixes.
func yamlErrorText(err error) string {
	msg := err.Error()
	for _, p := range []string{"error converting YAML to JSON: ", "error unmarshaling JSON: "} {
		msg = strings.TrimPrefix(msg, p)
	}
	return msg
}

// identityChange says, in a sentence, which of apiVersion, kind, name and
// namespace edited changes from base, or "" when none does.
func identityChange(base, edited *unstructured.Unstructured) string {
	for _, f := range []struct{ field, from, to string }{
		{"apiVersion", base.GetAPIVersion(), edited.GetAPIVersion()},
		{"kind", base.GetKind(), edited.GetKind()},
		{"metadata.name", base.GetName(), edited.GetName()},
		{"metadata.namespace", base.GetNamespace(), edited.GetNamespace()},
	} {
		if f.from != f.to {
			return fmt.Sprintf("An edit can't change %s (from %q to %q). Change it back, or create the object you want with Create.", f.field, f.from, f.to)
		}
	}
	return ""
}

// patchSchema is how a strategic merge patch merges objects of gvk, for
// the built-in kinds client-go knows, or nil for the others (custom
// resources), which take a JSON merge patch.
func patchSchema(gvk schema.GroupVersionKind) strategicpatch.LookupPatchMeta {
	if gvk.Kind == "" || !scheme.Scheme.Recognizes(gvk) {
		return nil
	}
	obj, err := scheme.Scheme.New(gvk)
	if err != nil {
		return nil
	}
	meta, err := strategicpatch.NewPatchMetaFromStruct(obj)
	if err != nil {
		return nil
	}
	return meta
}

// typeProblem is what a built-in kind's Go type says about edited, such
// as "json: cannot unmarshal string into Go struct field
// DeploymentSpec.spec.replicas of type int32", in the words the API server
// uses for a whole object it can't read; "" when edited reads, or the kind
// isn't built in. The API server says only "unrecognized type: int32" for
// the same mistake in a patch.
func typeProblem(gvk schema.GroupVersionKind, edited map[string]any) string {
	if !scheme.Scheme.Recognizes(gvk) {
		return ""
	}
	typed, err := scheme.Scheme.New(gvk)
	if err != nil {
		return ""
	}
	data, err := json.Marshal(edited)
	if err != nil {
		return ""
	}
	if err := json.Unmarshal(data, typed); err != nil {
		return fmt.Sprintf("%s in version %q cannot be handled as a %s: %v", gvk.Kind, gvk.Version, gvk.Kind, err)
	}
	return ""
}

// withoutServerFields is a copy of obj without what only the API server
// sets and an edit shouldn't send: the resourceVersion (which would make
// the patch fail on any change in between) and managedFields.
func withoutServerFields(obj map[string]any) map[string]any {
	out := runtime.DeepCopyJSON(obj)
	unstructured.RemoveNestedField(out, "metadata", "resourceVersion")
	unstructured.RemoveNestedField(out, "metadata", "managedFields")
	return out
}

// editPatch is the patch from base to edited: a strategic merge patch
// when schema is set, else a JSON merge patch. It returns the schema it
// used, nil when it fell back to a JSON merge patch because the objects
// have fields the schema doesn't know.
func editPatch(base, edited map[string]any, schema strategicpatch.LookupPatchMeta) ([]byte, types.PatchType, strategicpatch.LookupPatchMeta, error) {
	b, e := withoutServerFields(base), withoutServerFields(edited)
	if schema != nil {
		if m, err := strategicpatch.CreateTwoWayMergeMapPatchUsingLookupPatchMeta(b, e, schema); err == nil {
			data, err := json.Marshal(m)
			return data, types.StrategicMergePatchType, schema, err
		}
	}
	bj, err := json.Marshal(b)
	if err != nil {
		return nil, "", nil, err
	}
	ej, err := json.Marshal(e)
	if err != nil {
		return nil, "", nil, err
	}
	data, err := jsonpatch.CreateMergePatch(bj, ej)
	return data, types.MergePatchType, nil, err
}

// applyEditPatch applies a patch from editPatch to obj.
func applyEditPatch(obj map[string]any, patch []byte, pt types.PatchType, schema strategicpatch.LookupPatchMeta) (map[string]any, error) {
	if pt == types.StrategicMergePatchType {
		var p map[string]any
		if err := utiljson.Unmarshal(patch, &p); err != nil {
			return nil, err
		}
		return strategicpatch.StrategicMergeMapPatchUsingLookupPatchMeta(runtime.DeepCopyJSON(obj), p, schema)
	}
	oj, err := json.Marshal(obj)
	if err != nil {
		return nil, err
	}
	merged, err := jsonpatch.MergePatch(oj, patch)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := utiljson.Unmarshal(merged, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// emptyPatch reports whether patch changes nothing.
func emptyPatch(patch []byte) bool {
	return bytes.Equal(bytes.TrimSpace(patch), []byte("{}"))
}

// patchKeepsRedacted reports the first Secret key the patch sets to a
// value the user didn't enter: the REDACTED placeholder
// (errSecretValueRedacted), or the hash a Helm release's manifest shows
// (errSecretValueHashed). Nil when there is none.
func patchKeepsRedacted(patch []byte) error {
	var p struct {
		Data       map[string]any `json:"data"`
		StringData map[string]any `json:"stringData"`
	}
	if json.Unmarshal(patch, &p) != nil {
		return nil //nolint:nilerr // a patch that isn't JSON sets no Secret values
	}
	for _, m := range []map[string]any{p.Data, p.StringData} {
		keys := make([]string, 0, len(m))
		for k, v := range m {
			if v == k8s.Redacted {
				keys = append(keys, k)
			}
		}
		if len(keys) > 0 {
			slices.Sort(keys)
			return fmt.Errorf("%w: %s", errSecretValueRedacted, keys[0])
		}
	}
	if key := hashedSecretValue(p.Data, p.StringData); key != "" {
		return fmt.Errorf("%w: %s", errSecretValueHashed, key)
	}
	return nil
}

// Field paths, for telling which fields two versions of an object changed.

// pathSeg is one step of a field path: a map key, or an element of a list
// merged by key (its merge key's value, or the value itself for a list of
// scalars merged as a set, such as finalizers).
type pathSeg struct {
	key      string
	elem     bool
	mergeKey string
}

type fieldPath []pathSeg

var plainKey = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

// String writes the path as people read field paths:
// spec.template.spec.containers[name=web].image, metadata.labels["app.kubernetes.io/name"].
func (p fieldPath) String() string {
	var b strings.Builder
	for i, s := range p {
		switch {
		case s.elem && s.mergeKey != "":
			fmt.Fprintf(&b, "[%s=%s]", s.mergeKey, s.key)
		case s.elem:
			fmt.Fprintf(&b, "[%s]", s.key)
		case plainKey.MatchString(s.key):
			if i > 0 {
				b.WriteByte('.')
			}
			b.WriteString(s.key)
		default:
			fmt.Fprintf(&b, "[%q]", s.key)
		}
	}
	return b.String()
}

func (p fieldPath) with(s pathSeg) fieldPath {
	return append(slices.Clip(p), s)
}

// fieldLeaf is a field's value: its JSON, or "" for an element of a keyed
// list, which stands for the element being there.
type fieldLeaf struct {
	path  fieldPath
	value string
}

// ignoredField reports whether the field at p is the API server's or a
// controller's to change, so a change to it is no one's edit: status and
// the server's metadata.
func ignoredField(p fieldPath) bool {
	if len(p) == 0 {
		return false
	}
	if p[0].key == "status" {
		return true
	}
	if p[0].key == "metadata" && len(p) > 1 {
		switch p[1].key {
		case "resourceVersion", "managedFields", "generation", "uid", "creationTimestamp", "selfLink":
			return true
		}
	}
	return false
}

// flattenFields lists the fields of doc by path, down to scalars, lists
// replaced as a whole, empty maps and the elements of keyed lists, which
// schema (nil for a JSON merge patch, where every list is replaced
// whole) says how to tell apart.
func flattenFields(doc map[string]any, schema strategicpatch.LookupPatchMeta) map[string]fieldLeaf {
	out := map[string]fieldLeaf{}
	flattenMap(doc, schema, nil, out)
	return out
}

func flattenMap(m map[string]any, schema strategicpatch.LookupPatchMeta, path fieldPath, out map[string]fieldLeaf) {
	if len(m) == 0 && len(path) > 0 {
		addLeaf(out, path, "{}")
		return
	}
	for k, v := range m {
		p := path.with(pathSeg{key: k})
		if ignoredField(p) {
			continue
		}
		switch t := v.(type) {
		case map[string]any:
			var sub strategicpatch.LookupPatchMeta
			if schema != nil {
				if s, _, err := schema.LookupPatchMetadataForStruct(k); err == nil {
					sub = s
				}
			}
			flattenMap(t, sub, p, out)
		case []any:
			flattenList(t, schema, k, p, out)
		default:
			addLeaf(out, p, jsonText(v))
		}
	}
}

func flattenList(list []any, schema strategicpatch.LookupPatchMeta, key string, path fieldPath, out map[string]fieldLeaf) {
	var sub strategicpatch.LookupPatchMeta
	var meta strategicpatch.PatchMeta
	if schema != nil {
		if s, m, err := schema.LookupPatchMetadataForSlice(key); err == nil {
			sub, meta = s, m
		}
	}
	if sub == nil || !slices.Contains(meta.GetPatchStrategies(), "merge") {
		addLeaf(out, path, jsonText(list))
		return
	}
	mergeKey := meta.GetPatchMergeKey()
	elems := make([]pathSeg, len(list))
	for i, item := range list {
		if mergeKey == "" {
			if _, isMap := item.(map[string]any); isMap {
				addLeaf(out, path, jsonText(list))
				return
			}
			elems[i] = pathSeg{key: fmt.Sprint(item), elem: true}
			continue
		}
		m, ok := item.(map[string]any)
		kv, has := m[mergeKey]
		if !ok || !has {
			addLeaf(out, path, jsonText(list))
			return
		}
		elems[i] = pathSeg{key: fmt.Sprint(kv), elem: true, mergeKey: mergeKey}
	}
	for i, item := range list {
		p := path.with(elems[i])
		addLeaf(out, p, "")
		if m, ok := item.(map[string]any); ok && mergeKey != "" {
			flattenMap(m, sub, p, out)
		}
	}
}

func addLeaf(out map[string]fieldLeaf, p fieldPath, value string) {
	out[p.String()] = fieldLeaf{path: p, value: value}
}

func jsonText(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return fmt.Sprint(v)
	}
	return string(b)
}

// changedFields are the fields whose value differs between a and b, or
// that only one has.
func changedFields(a, b map[string]fieldLeaf) map[string]fieldLeaf {
	out := map[string]fieldLeaf{}
	for k, la := range a {
		if lb, ok := b[k]; !ok || lb.value != la.value {
			out[k] = la
		}
	}
	for k, lb := range b {
		if _, ok := a[k]; !ok {
			out[k] = lb
		}
	}
	return out
}

// wholeChange reports whether the change at k, from old to now, replaces
// or removes what is inside it, so a change inside it collides: an element
// of a keyed list that was removed, or a field that is now a scalar or a
// list replaced whole. A map that was emptied or filled, or an element
// added, is merged into instead.
func wholeChange(old, now map[string]fieldLeaf, k string, p fieldPath) bool {
	_, inOld := old[k]
	n, inNow := now[k]
	if p[len(p)-1].elem {
		return inOld && !inNow
	}
	return inNow && n.value != "{}"
}

// editConflicts compares base (what the editor started from), edited and
// live (the object now). It returns the edit's changes that collide with
// one made to live since base, a field both changed to different values or
// one inside a field the other replaced or removed, and those fields as
// people read them, outermost only.
func editConflicts(base, edited, live map[string]any, schema strategicpatch.LookupPatchMeta) (colliding []fieldLeaf, fields []string) {
	b, e, l := flattenFields(base, schema), flattenFields(edited, schema), flattenFields(live, schema)
	mine, theirs := changedFields(b, e), changedFields(b, l)
	if len(mine) == 0 || len(theirs) == 0 {
		return nil, nil
	}
	shown := map[string]fieldPath{}
	collide := func(m fieldLeaf, at fieldPath) {
		k := m.path.String()
		if !slices.ContainsFunc(colliding, func(c fieldLeaf) bool { return c.path.String() == k }) {
			colliding = append(colliding, m)
		}
		shown[at.String()] = at
	}
	for k, m := range mine {
		// The other side replaced or removed a field around this one: the
		// outermost such field is the one to name.
		around := false
		for i := 1; i < len(m.path) && !around; i++ {
			q := m.path[:i]
			if _, ok := theirs[q.String()]; ok && wholeChange(b, l, q.String(), q) {
				collide(m, q)
				around = true
			}
		}
		if _, ok := theirs[k]; ok && !around {
			ev, eok := e[k]
			lv, lok := l[k]
			if eok != lok || ev.value != lv.value {
				collide(m, m.path)
			}
		}
	}
	// The edit replaced or removed a field the other side changed inside.
	for _, th := range theirs {
		for i := 1; i < len(th.path); i++ {
			q := th.path[:i]
			if m, ok := mine[q.String()]; ok && wholeChange(b, e, q.String(), q) {
				collide(m, q)
				break
			}
		}
	}
	for k, p := range shown {
		inner := false
		for i := len(p) - 1; i > 0 && !inner; i-- {
			_, inner = shown[p[:i].String()]
		}
		if !inner {
			fields = append(fields, k)
		}
	}
	slices.Sort(fields)
	slices.SortStableFunc(colliding, func(a, b fieldLeaf) int { return len(a.path) - len(b.path) })
	return colliding, fields
}

// valueAt is the value at p in doc, and whether there is one.
func valueAt(doc any, p fieldPath) (any, bool) {
	cur := doc
	for _, s := range p {
		if s.elem {
			list, _ := cur.([]any)
			i := elemIndex(list, s)
			if i < 0 {
				return nil, false
			}
			cur = list[i]
			continue
		}
		m, ok := cur.(map[string]any)
		if !ok {
			return nil, false
		}
		if cur, ok = m[s.key]; !ok {
			return nil, false
		}
	}
	return cur, true
}

func elemIndex(list []any, s pathSeg) int {
	return slices.IndexFunc(list, func(item any) bool {
		if s.mergeKey == "" {
			return fmt.Sprint(item) == s.key
		}
		m, ok := item.(map[string]any)
		return ok && fmt.Sprint(m[s.mergeKey]) == s.key
	})
}

// setValueAt puts v at p in doc, or removes what is there when present is
// false. A missing map on the way is made; a missing element of a keyed
// list is copied from base, where the path comes from.
func setValueAt(doc, base map[string]any, p fieldPath, v any, present bool) {
	if len(p) > 0 && !p[0].elem {
		setIn(doc, base, p, 0, v, present)
	}
}

// setIn is setValueAt from p[i], a key of m, on.
func setIn(m, base map[string]any, p fieldPath, i int, v any, present bool) {
	s := p[i]
	if i == len(p)-1 {
		if present {
			m[s.key] = runtime.DeepCopyJSONValue(v)
		} else {
			delete(m, s.key)
		}
		return
	}
	if !p[i+1].elem {
		child, ok := m[s.key].(map[string]any)
		if !ok {
			child = map[string]any{}
			m[s.key] = child
		}
		setIn(child, base, p, i+1, v, present)
		return
	}
	list, _ := m[s.key].([]any)
	at := elemIndex(list, p[i+1])
	if i+1 == len(p)-1 {
		switch {
		case present && at >= 0:
			list[at] = runtime.DeepCopyJSONValue(v)
		case present:
			list = append(list, runtime.DeepCopyJSONValue(v))
		case at >= 0:
			list = slices.Delete(list, at, at+1)
		}
		m[s.key] = list
		return
	}
	if at < 0 {
		from, ok := valueAt(base, p[:i+2])
		if !ok {
			return
		}
		list = append(list, runtime.DeepCopyJSONValue(from))
		at = len(list) - 1
		m[s.key] = list
	}
	if child, ok := list[at].(map[string]any); ok && i+2 < len(p) {
		setIn(child, base, p, i+2, v, present)
	}
}

// rebaseEdit moves the edit from base to edited onto live: live with the
// edit's changes that don't collide (colliding, from editConflicts), which
// keep live's values. It returns the object and the patch it applied.
func rebaseEdit(base, edited, live map[string]any, colliding []fieldLeaf, schema strategicpatch.LookupPatchMeta) (map[string]any, []byte, error) {
	kept := runtime.DeepCopyJSON(edited)
	for _, c := range colliding {
		v, ok := valueAt(base, c.path)
		setValueAt(kept, base, c.path, v, ok)
	}
	patch, pt, schema, err := editPatch(base, kept, schema)
	if err != nil {
		return nil, nil, err
	}
	out, err := applyEditPatch(live, patch, pt, schema)
	return out, patch, err
}

// editorObject is obj as the editor shows it: without managedFields, and a
// Secret's values redacted except those the user's patch sets, which are
// the user's own.
func editorObject(obj map[string]any, secret bool, patch []byte) map[string]any {
	out := runtime.DeepCopyJSON(obj)
	unstructured.RemoveNestedField(out, "metadata", "managedFields")
	if !secret {
		return out
	}
	redactUnstructuredSecret(out)
	var p map[string]any
	if json.Unmarshal(patch, &p) != nil {
		return out
	}
	for _, field := range []string{"data", "stringData"} {
		set, _ := p[field].(map[string]any)
		shown, _ := out[field].(map[string]any)
		for k, v := range set {
			if s, ok := v.(string); ok && shown != nil {
				shown[k] = s
			}
		}
	}
	return out
}

// redactedLike is a copy of the Secret live with the values redacted that
// base shows redacted, so the two compare value by value: the YAML tab
// shows every value redacted, the values editor the ones it read.
func redactedLike(live, base map[string]any) map[string]any {
	out := runtime.DeepCopyJSON(live)
	for _, field := range []string{"data", "stringData"} {
		shown, _ := base[field].(map[string]any)
		values, _ := out[field].(map[string]any)
		for k := range values {
			if shown[k] == k8s.Redacted {
				values[k] = k8s.Redacted
			}
		}
	}
	shownApplied, _, _ := unstructured.NestedString(base, "metadata", "annotations", k8s.LastAppliedAnnotation)
	if applied, ok, _ := unstructured.NestedString(out, "metadata", "annotations", k8s.LastAppliedAnnotation); ok && strings.Contains(shownApplied, k8s.Redacted) {
		_ = unstructured.SetNestedField(out, k8s.RedactLastApplied(applied), "metadata", "annotations", k8s.LastAppliedAnnotation)
	}
	return out
}

// applyYAMLEdit sends an edit from the YAML editor, which says what it
// started from (req.Base), as a patch of the user's changes. See
// handleApplyYAML.
func (h *Handler) applyYAMLEdit(w http.ResponseWriter, r *http.Request, res resolvedResource, namespace, name string, req YAMLApplyRequest, dryRun bool) {
	base, err := decodeObjectYAML(req.Base)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "the YAML the edit started from is not a valid Kubernetes object")
		return
	}
	edited, err := decodeObjectYAML(req.YAML)
	if err != nil {
		writeInvalidYAML(w, r, err)
		return
	}
	if !checkBodyPathMismatch(w, r, base.GetName(), base.GetNamespace(), name, namespace) {
		return
	}
	// What the edit leaves out of who the object is stays as it was.
	if edited.GetAPIVersion() == "" && edited.GetKind() == "" {
		edited.SetAPIVersion(base.GetAPIVersion())
		edited.SetKind(base.GetKind())
	}
	if edited.GetName() == "" {
		edited.SetName(base.GetName())
	}
	if edited.GetNamespace() == "" && base.GetNamespace() != "" {
		edited.SetNamespace(base.GetNamespace())
	}
	if msg := identityChange(base, edited); msg != "" {
		writeError(w, r, http.StatusUnprocessableEntity, ErrCodeEditIdentity, msg)
		return
	}

	gvk := res.gvr.GroupVersion().WithKind(res.kind)
	if base.GetAPIVersion() != "" && base.GetKind() != "" {
		gvk = base.GroupVersionKind()
	}
	if reason := typeProblem(gvk, edited.Object); reason != "" {
		writeKubeReasonError(w, r, http.StatusBadRequest, ErrCodeBadRequest, fmt.Sprintf("bad request for %s %q", res.gvr.Resource, name), reason)
		return
	}
	patch, pt, schema, err := editPatch(base.Object, edited.Object, patchSchema(gvk))
	if err != nil {
		writeKubeReasonError(w, r, http.StatusUnprocessableEntity, ErrCodeBadRequest, "KubeGlass couldn't work out what the edit changes", err.Error())
		return
	}
	secret := isSecretResource(res.gvr.Group, res.gvr.Resource)
	if err := patchKeepsRedacted(patch); secret && err != nil {
		writeError(w, r, http.StatusUnprocessableEntity, ErrCodeBadRequest, redactedSecretMessage(err))
		return
	}

	client := h.kubeManager.Request(r.Context()).Dynamic.Resource(res.gvr).Namespace(namespace)
	var live *unstructured.Unstructured
	if !req.Overwrite || req.Rebase || emptyPatch(patch) {
		if live, err = client.Get(r.Context(), name, metav1.GetOptions{}); err != nil {
			formatResourceError(w, r, err, res.gvr.Resource, name)
			return
		}
	}
	if !req.Overwrite || req.Rebase {
		compared := live.Object
		if secret {
			compared = redactedLike(live.Object, base.Object)
		}
		colliding, fields := editConflicts(base.Object, edited.Object, compared, schema)
		if req.Rebase || len(fields) > 0 {
			rebased, kept, err := rebaseEdit(base.Object, edited.Object, live.Object, colliding, schema)
			if err != nil {
				writeKubeReasonError(w, r, http.StatusUnprocessableEntity, ErrCodeBadRequest, "KubeGlass couldn't move the edit onto the current version", err.Error())
				return
			}
			shownLive, shownRebased := editorObject(live.Object, secret, nil), editorObject(rebased, secret, kept)
			if req.Rebase {
				writeJSON(w, http.StatusOK, Response{Data: EditRebase{Live: shownLive, Rebased: shownRebased, Fields: ensureSlice(fields)}})
				return
			}
			writeJSON(w, http.StatusConflict, editConflictResponse{
				ErrorResponse: ErrorResponse{
					Error:     ErrCodeEditConflict,
					Message:   fmt.Sprintf("%s changed since you opened it: %s", name, strings.Join(fields, ", ")),
					RequestID: middleware.GetRequestID(r.Context()),
				},
				Fields:  fields,
				Live:    shownLive,
				Rebased: shownRebased,
			})
			return
		}
	}

	if emptyPatch(patch) {
		writeJSON(w, http.StatusOK, Response{Data: editorObject(live.Object, secret, nil)})
		return
	}
	// Strict, as kubectl does: a misspelled field is an error, not dropped.
	opts := metav1.PatchOptions{FieldValidation: metav1.FieldValidationStrict}
	if dryRun {
		opts.DryRun = []string{metav1.DryRunAll}
	}
	updated, err := client.Patch(r.Context(), name, pt, patch, opts)
	if err != nil {
		if apierrors.IsNotFound(err) {
			writeError(w, r, http.StatusNotFound, ErrCodeNotFound, fmt.Sprintf("%s %q was deleted since you opened it", res.gvr.Resource, name))
			return
		}
		formatResourceError(w, r, err, res.gvr.Resource, name)
		return
	}
	if !dryRun {
		h.auditLog(r, "update", res.gvr.Resource, namespace, name, "success")
	}
	writeJSON(w, http.StatusOK, Response{Data: editorObject(updated.Object, secret, nil)})
}
