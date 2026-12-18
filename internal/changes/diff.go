// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// FieldChange is one changed field. Path names list items by their name
// where they have one: spec.template.spec.containers[app].image.
type FieldChange struct {
	Path string `json:"path"`
	// Old and New are empty when the field was added or removed, and for
	// Secrets, whose values are never kept.
	Old string `json:"old,omitempty"`
	New string `json:"new,omitempty"`
}

const (
	// maxValue keeps one long value (an embedded config file) from
	// filling the record.
	maxValue = 300
	// maxFields bounds a change that rewrote most of an object.
	maxFields = 50
)

// ignoredAnnotations are written by controllers and tools as bookkeeping;
// a change to them alone isn't something anyone asked for.
// The last-applied copies repeat the object (and, for Secrets, its values).
var ignoredAnnotations = map[string]bool{
	"deployment.kubernetes.io/revision":                true,
	"deprecated.daemonset.template.generation":         true,
	"kubectl.kubernetes.io/last-applied-configuration": true,
	"objectset.rio.cattle.io/applied":                  true,
	"control-plane.alpha.kubernetes.io/leader":         true,
	"endpoints.kubernetes.io/last-change-trigger-time": true,
	"autoscaling.alpha.kubernetes.io/conditions":       true,
	"autoscaling.alpha.kubernetes.io/current-metrics":  true,
}

// content is the part of an object someone asked for: its labels and
// annotations, spec, data and the like, without status or the fields the
// API server manages.
func content(obj *unstructured.Unstructured) map[string]any {
	out := map[string]any{}
	if obj == nil {
		return out
	}
	if l := obj.GetLabels(); len(l) > 0 {
		out["metadata.labels"] = toAny(l)
	}
	if a := obj.GetAnnotations(); len(a) > 0 {
		kept := map[string]any{}
		for k, v := range a {
			if !ignoredAnnotations[k] {
				kept[k] = v
			}
		}
		if len(kept) > 0 {
			out["metadata.annotations"] = kept
		}
	}
	for k, v := range obj.Object {
		switch k {
		case "apiVersion", "kind", "metadata", "status":
			continue
		}
		out[k] = v
	}
	return out
}

func toAny(m map[string]string) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

// flatten turns nested maps and lists into path → value. A list item with
// a name is under its name (env[LOG_LEVEL]), and its name isn't a field of
// its own: adding the item would otherwise read as its name changing from
// nothing to itself. An item that has only a name gets the name as its
// value.
func flatten(prefix string, v any, out map[string]string) {
	switch t := v.(type) {
	case map[string]any:
		if len(t) == 0 {
			out[prefix] = "{}"
			return
		}
		for k, child := range t {
			flatten(join(prefix, k), child, out)
		}
	case []any:
		if len(t) == 0 {
			out[prefix] = "[]"
			return
		}
		for i, item := range t {
			if m, ok := item.(map[string]any); ok {
				if name, ok := m["name"].(string); ok && name != "" {
					key := fmt.Sprintf("%s[%s]", prefix, name)
					if len(m) == 1 {
						out[key] = name
						continue
					}
					rest := make(map[string]any, len(m)-1)
					for k, child := range m {
						if k != "name" {
							rest[k] = child
						}
					}
					flatten(key, rest, out)
					continue
				}
			}
			flatten(fmt.Sprintf("%s[%d]", prefix, i), item, out)
		}
	case string:
		out[prefix] = t
	case nil:
		out[prefix] = "null"
	default:
		b, err := json.Marshal(t)
		if err != nil {
			out[prefix] = fmt.Sprint(t)
			return
		}
		out[prefix] = string(b)
	}
}

// join adds key to a path, in brackets when it is a label or annotation
// name or has dots or slashes of its own (data["app.conf"]).
func join(prefix, key string) string {
	if prefix == "" {
		return key
	}
	if strings.HasPrefix(prefix, "metadata.") || strings.ContainsAny(key, "./") {
		return prefix + "[" + key + "]"
	}
	return prefix + "." + key
}

func clip(s string) string {
	if len(s) <= maxValue {
		return s
	}
	return s[:maxValue] + "…"
}

// Diff lists what changed from old to new, sorted by path. With secret,
// values are left out and only the paths are kept. truncated reports that
// more than maxFields fields changed.
func Diff(old, new *unstructured.Unstructured, secret bool) (fields []FieldChange, truncated bool) {
	before, after := map[string]string{}, map[string]string{}
	for k, v := range content(old) {
		flatten(k, v, before)
	}
	for k, v := range content(new) {
		flatten(k, v, after)
	}
	paths := map[string]bool{}
	for p := range before {
		paths[p] = true
	}
	for p := range after {
		paths[p] = true
	}
	sorted := make([]string, 0, len(paths))
	for p := range paths {
		if before[p] == after[p] || standIn(p, before, after) {
			continue
		}
		sorted = append(sorted, p)
	}
	sort.Strings(sorted)
	for _, p := range sorted {
		if len(fields) == maxFields {
			return fields, true
		}
		fc := FieldChange{Path: p}
		hashed := strings.HasPrefix(before[p], digestPrefix) || strings.HasPrefix(after[p], digestPrefix)
		if !hashed && (!secret || !isSecretValue(p)) {
			fc.Old, fc.New = clip(before[p]), clip(after[p])
		}
		fields = append(fields, fc)
	}
	return fields, false
}

// standIn reports whether p stands, on one side only, for what has fields
// under it on the other: a list item that had only its name ({name: FOO}
// given a value), or an empty map or list (resources: {} given limits). It
// is there on both sides, so the stand-in going or coming isn't a change.
func standIn(p string, before, after map[string]string) bool {
	b, inBefore := before[p]
	a, inAfter := after[p]
	switch {
	case inBefore && !inAfter:
		return standsIn(p, b) && hasFieldsUnder(after, p)
	case inAfter && !inBefore:
		return standsIn(p, a) && hasFieldsUnder(before, p)
	}
	return false
}

// standsIn reports whether p, flattened to v, can stand for fields under
// it: an empty map or list, or a list item (flatten gives one with only a
// name its name).
func standsIn(p, v string) bool {
	return v == "{}" || v == "[]" || strings.HasSuffix(p, "]")
}

// withoutStandIns drops the fields of a change that stand for others of it
// (standIn), which changes saved before Diff left them out still have.
func withoutStandIns(fields []FieldChange) []FieldChange {
	before, after := map[string]string{}, map[string]string{}
	for _, f := range fields {
		if f.Old != "" {
			before[f.Path] = f.Old
		}
		if f.New != "" {
			after[f.Path] = f.New
		}
	}
	if !slices.ContainsFunc(fields, func(f FieldChange) bool { return standIn(f.Path, before, after) }) {
		return fields
	}
	return slices.DeleteFunc(slices.Clone(fields), func(f FieldChange) bool { return standIn(f.Path, before, after) })
}

func hasFieldsUnder(flat map[string]string, p string) bool {
	for k := range flat {
		if strings.HasPrefix(k, p+".") || strings.HasPrefix(k, p+"[") {
			return true
		}
	}
	return false
}

// isSecretValue reports whether a Secret path holds a value.
func isSecretValue(path string) bool {
	return strings.HasPrefix(path, "data.") || strings.HasPrefix(path, "stringData.") ||
		strings.HasPrefix(path, "data[") || strings.HasPrefix(path, "stringData[")
}
