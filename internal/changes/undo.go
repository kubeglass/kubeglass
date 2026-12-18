// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"

	jsonpatch "github.com/evanphx/json-patch/v5"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
)

// Undo is what it takes to undo a change. For an update it is a JSON merge
// patch from the object after the change back to the object before it,
// with the values the change set, which the object must still have. For a
// delete it is the object as it was.
type Undo struct {
	Patch  json.RawMessage `json:"patch,omitempty"`
	Expect json.RawMessage `json:"expect,omitempty"`
	Object json.RawMessage `json:"object,omitempty"`
}

func (u *Undo) size() int {
	if u == nil {
		return 0
	}
	return len(u.Patch) + len(u.Expect) + len(u.Object)
}

// Why a change can't be undone, in Change.NoRevert.
const (
	// NoRevertSecret: KubeGlass keeps only hashes of Secret values.
	NoRevertSecret = "secret"
	// NoRevertLarge: a value was too long to keep, or too much changed.
	NoRevertLarge = "large"
	// NoRevertExpired: the undo was dropped to make room for newer ones.
	NoRevertExpired = "expired"
	// NoRevertUnknown: the cluster's records say when the object was
	// written, not what it held before.
	NoRevertUnknown = "unknown"
	// NoRevertSuperseded: a later revision changed the pod template again,
	// so going back to the one before would undo that too.
	NoRevertSuperseded = "superseded"
	// NoRevertHelm: a Helm release is rolled back with Helm, from its history.
	NoRevertHelm = "helm"
	// NoRevertDeleted: the object was deleted after the change, so what
	// would undo it was for an object that is gone.
	NoRevertDeleted = "deleted"
	// NoRevertFolded: an update folded into the change removed a field
	// that holds other fields, such as a ConfigMap's data, or gave it a
	// value of another type, and a later one set it to other fields again,
	// which one merge patch can't undo.
	NoRevertFolded = "folded"
)

// maxUndo bounds what one change keeps to undo it.
const maxUndo = 64 << 10

// FieldManager is the field manager KubeGlass's own writes use.
const FieldManager = "kubeglass"

// desired is the part of u a change can be undone in: labels, annotations
// (without the bookkeeping ones the recorder ignores) and everything but
// status. Labels and annotations are always there, empty or not, so a
// patch between two of these never removes metadata itself.
func desired(u *unstructured.Unstructured) map[string]any {
	annotations := map[string]any{}
	for k, v := range u.GetAnnotations() {
		if !ignoredAnnotations[k] {
			annotations[k] = v
		}
	}
	out := map[string]any{"metadata": map[string]any{"labels": toAny(u.GetLabels()), "annotations": annotations}}
	for k, v := range u.Object {
		switch k {
		case "apiVersion", "kind", "metadata", "status":
			continue
		}
		out[k] = v
	}
	return out
}

// hasDigest reports whether v holds a value the recorder replaced by its
// hash, which can't be put back.
func hasDigest(v any) bool {
	switch t := v.(type) {
	case string:
		return strings.HasPrefix(t, digestPrefix)
	case map[string]any:
		for _, c := range t {
			if hasDigest(c) {
				return true
			}
		}
	case []any:
		for _, c := range t {
			if hasDigest(c) {
				return true
			}
		}
	}
	return false
}

// undoUpdate works out how to undo the update from before to after, both
// as the recorder keeps them, or why it can't be.
func undoUpdate(kind string, before, after *unstructured.Unstructured) (*Undo, string) {
	b, err := json.Marshal(desired(before))
	if err != nil {
		return nil, NoRevertLarge
	}
	a, err := json.Marshal(desired(after))
	if err != nil {
		return nil, NoRevertLarge
	}
	back, err1 := jsonpatch.CreateMergePatch(a, b)
	forward, err2 := jsonpatch.CreateMergePatch(b, a)
	if err1 != nil || err2 != nil {
		return nil, NoRevertLarge
	}
	return checked(kind, &Undo{Patch: back, Expect: forward})
}

// undoRevision works out how to undo a revision, the step from the pod
// template prev to cur, by going back to prev, which is what rolling back
// does. It expects the whole of cur, so it refuses once anything in the
// template has changed since.
func undoRevision(kind string, prev, cur map[string]any) (*Undo, string) {
	before, err := json.Marshal(map[string]any{"spec": map[string]any{"template": prev}})
	if err != nil {
		return nil, NoRevertLarge
	}
	after, err := json.Marshal(map[string]any{"spec": map[string]any{"template": cur}})
	if err != nil {
		return nil, NoRevertLarge
	}
	back, err := jsonpatch.CreateMergePatch(after, before)
	if err != nil {
		return nil, NoRevertLarge
	}
	return checked(kind, &Undo{Patch: back, Expect: after})
}

// undoDelete keeps what it takes to create u again, or says why it can't.
func undoDelete(kind string, u *unstructured.Unstructured) (*Undo, string) {
	obj := map[string]any{
		"apiVersion": u.GetAPIVersion(),
		"kind":       u.GetKind(),
	}
	meta := map[string]any{"name": u.GetName()}
	if ns := u.GetNamespace(); ns != "" {
		meta["namespace"] = ns
	}
	d := desired(u)
	for k, v := range d["metadata"].(map[string]any) {
		if m, ok := v.(map[string]any); ok && len(m) > 0 {
			meta[k] = m
		}
	}
	delete(d, "metadata")
	for k, v := range d {
		obj[k] = v
	}
	obj["metadata"] = meta
	if kind == "Service" {
		// A new Service gets a new cluster IP; asking for the old one
		// fails if something took it. Headless ones stay headless.
		if spec, ok := obj["spec"].(map[string]any); ok && spec["clusterIP"] != "None" {
			spec = maps.Clone(spec)
			delete(spec, "clusterIP")
			delete(spec, "clusterIPs")
			obj["spec"] = spec
		}
	}
	raw, err := json.Marshal(obj)
	if err != nil {
		return nil, NoRevertLarge
	}
	return checked(kind, &Undo{Object: raw})
}

func checked(kind string, u *Undo) (*Undo, string) {
	for _, raw := range [][]byte{u.Patch, u.Expect, u.Object} {
		if len(raw) == 0 {
			continue
		}
		var v any
		if json.Unmarshal(raw, &v) != nil {
			return nil, NoRevertLarge
		}
		if hasDigest(v) {
			if kind == "Secret" {
				return nil, NoRevertSecret
			}
			return nil, NoRevertLarge
		}
	}
	if u.size() > maxUndo {
		return nil, NoRevertLarge
	}
	return u, ""
}

// GVR is the API resource a change was recorded for.
func GVR(c Change) (schema.GroupVersionResource, bool) {
	for _, k := range watched {
		if k.gvr.Group == c.Group && k.gvr.Resource == c.Resource {
			return k.gvr, true
		}
	}
	return schema.GroupVersionResource{}, false
}

// ErrNoUndo is returned for a change KubeGlass can't undo.
var ErrNoUndo = errors.New("this change can't be undone")

// ErrReplaced is returned for a change to an object that was deleted and
// made again, under the same name, since: undoing it would change another
// object.
var ErrReplaced = errors.New("the object was deleted and made again since this change")

// ChangedSinceError is returned when fields the change set have changed
// again, so undoing it would also undo what came after.
type ChangedSinceError struct {
	Paths []string
}

func (e *ChangedSinceError) Error() string {
	return fmt.Sprintf("changed again since: %s", strings.Join(e.Paths, ", "))
}

// Revert undoes c with client, as client's user, and returns the object
// before and after (before is nil for a deleted object). With dryRun the
// API server checks the change, including admission, without saving it.
func Revert(ctx context.Context, client dynamic.Interface, c Change, dryRun bool) (before, after *unstructured.Unstructured, err error) {
	gvr, ok := GVR(c)
	if !ok || c.Undo == nil {
		return nil, nil, ErrNoUndo
	}
	var dry []string
	if dryRun {
		dry = []string{metav1.DryRunAll}
	}
	res := client.Resource(gvr).Namespace(c.Namespace)

	if c.Action == "deleted" {
		obj := &unstructured.Unstructured{}
		if err := json.Unmarshal(c.Undo.Object, &obj.Object); err != nil || len(c.Undo.Object) == 0 {
			return nil, nil, ErrNoUndo
		}
		created, err := res.Create(ctx, obj, metav1.CreateOptions{DryRun: dry, FieldManager: FieldManager})
		return nil, created, err
	}
	if c.Action != "updated" || len(c.Undo.Patch) == 0 {
		return nil, nil, ErrNoUndo
	}

	current, err := res.Get(ctx, c.Name, metav1.GetOptions{})
	if err != nil {
		return nil, nil, err
	}
	if c.UID != "" && string(current.GetUID()) != c.UID {
		return current, nil, ErrReplaced
	}
	var expect, patch map[string]any
	if err := json.Unmarshal(c.Undo.Expect, &expect); err != nil {
		return nil, nil, ErrNoUndo
	}
	if err := json.Unmarshal(c.Undo.Patch, &patch); err != nil {
		return nil, nil, ErrNoUndo
	}
	// Compare like with like: the recorder saw objects trimmed this way.
	seen := current.DeepCopy()
	trim(c.Kind, seen)
	var differ []string
	mismatches(expect, desired(seen), patch, "", &differ)
	if len(differ) > 0 {
		slices.Sort(differ)
		return current, nil, &ChangedSinceError{Paths: differ}
	}

	// The resourceVersion makes the API server refuse the patch if the
	// object changed after the check above.
	meta, _ := patch["metadata"].(map[string]any)
	if meta == nil {
		meta = map[string]any{}
	}
	meta["resourceVersion"] = current.GetResourceVersion()
	patch["metadata"] = meta
	body, err := json.Marshal(patch)
	if err != nil {
		return nil, nil, err
	}
	patched, err := res.Patch(ctx, c.Name, types.MergePatchType, body, metav1.PatchOptions{DryRun: dry, FieldManager: FieldManager})
	return current, patched, err
}

// mismatches adds the paths under prefix where have lacks what want, a
// merge patch, sets. A null in want means the field must be absent. undo
// is the patch that undoes want. Where it sets a field to null, or to a
// value that isn't an object, it replaces the whole field, so where want
// sets that field to an object, have must hold the object and nothing
// more: undo would remove what a later change added there too.
func mismatches(want, have, undo any, prefix string, out *[]string) {
	wm, ok := want.(map[string]any)
	if !ok {
		if !sameJSON(want, have) {
			*out = append(*out, leafDiffs(prefix, want, have)...)
		}
		return
	}
	hm, _ := have.(map[string]any)
	um, _ := undo.(map[string]any)
	for k, w := range wm {
		path := join(prefix, k)
		h, present := hm[k]
		switch {
		case w == nil:
			if present && h != nil {
				*out = append(*out, path)
			}
		case !present:
			*out = append(*out, path)
		default:
			if _, isMap := w.(map[string]any); isMap {
				u, undone := um[k]
				if _, uIsMap := u.(map[string]any); undone && !uIsMap {
					// A null field is an absent one, in want and in have.
					w, h = withoutNulls(w), withoutNulls(h)
				} else if _, hIsMap := h.(map[string]any); hIsMap {
					mismatches(w, h, u, path, out)
					continue
				}
			}
			if !sameJSON(w, h) {
				*out = append(*out, leafDiffs(path, w, h)...)
			}
		}
	}
}

// withoutNulls is v without the fields of its objects, at any depth, that
// are null.
func withoutNulls(v any) any {
	m, ok := v.(map[string]any)
	if !ok {
		return v
	}
	out := make(map[string]any, len(m))
	for k, c := range m {
		if c != nil {
			out[k] = withoutNulls(c)
		}
	}
	return out
}

// leafDiffs names the fields under prefix where a and b differ, as change
// paths name them (containers[app].image), so a list that changed says
// which item and field.
func leafDiffs(prefix string, a, b any) []string {
	fa, fb := map[string]string{}, map[string]string{}
	flatten(prefix, a, fa)
	flatten(prefix, b, fb)
	var out []string
	for p, v := range fa {
		if fb[p] != v {
			out = append(out, p)
		}
	}
	for p := range fb {
		if _, ok := fa[p]; !ok {
			out = append(out, p)
		}
	}
	if len(out) == 0 {
		return []string{prefix}
	}
	return out
}

// sameJSON compares values as JSON, so 3 from a patch equals int64(3)
// from the API server.
func sameJSON(a, b any) bool {
	ja, err1 := json.Marshal(a)
	jb, err2 := json.Marshal(b)
	return err1 == nil && err2 == nil && bytes.Equal(ja, jb)
}
