// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"encoding/json"
	"slices"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// Who made a change is told from an object's managed fields: one entry
// per field manager, with the time of its last write to the second. Two
// writes in one second read the same, so a tie is settled by what else the
// entries say, and when nothing does, no manager is named: a change by an
// unknown manager says so, one credited to the wrong manager misleads.

// write is a field manager's last write to an object.
type write struct {
	manager string
	at      time.Time
	apply   bool // a server-side apply
	// template and selector are set when it owns part of the pod
	// template, and the selector.
	template, selector bool
}

// writesOf are the writes u's managed fields tell of, but for those
// through a subresource and those without a time.
func writesOf(u *unstructured.Unstructured) []write {
	var out []write
	for _, e := range u.GetManagedFields() {
		if e.Subresource != "" || e.Time == nil {
			continue
		}
		template, selector := owns(e)
		out = append(out, write{
			manager: e.Manager, at: e.Time.UTC(), apply: e.Operation == metav1.ManagedFieldsOperationApply,
			template: template, selector: selector,
		})
	}
	return out
}

// owns reports whether a managed-fields entry owns part of the pod
// template, and the selector.
func owns(e metav1.ManagedFieldsEntry) (template, selector bool) {
	if e.FieldsV1 == nil {
		return false, false
	}
	var f map[string]any
	if json.Unmarshal(e.FieldsV1.GetRawBytes(), &f) != nil {
		return false, false
	}
	spec, _ := f["f:spec"].(map[string]any)
	_, template = spec["f:template"]
	_, selector = spec["f:selector"]
	return template, selector
}

// ownedFields stands, in a trimmed managed-fields entry, for the fields of
// one that owns part of the pod template, the selector or both (owns).
func ownedFields(template, selector bool) *metav1.FieldsV1 {
	switch {
	case template && selector:
		return metav1.NewFieldsV1(`{"f:spec":{"f:selector":{},"f:template":{}}}`)
	case template:
		return metav1.NewFieldsV1(`{"f:spec":{"f:template":{}}}`)
	case selector:
		return metav1.NewFieldsV1(`{"f:spec":{"f:selector":{}}}`)
	}
	return nil
}

// fixedSelector are the kinds whose selector can't change: the write that
// made one owns it, and no later update does, though a server-side apply
// that sets it does.
var fixedSelector = map[string]bool{"Deployment": true, "StatefulSet": true, "DaemonSet": true}

// creator is the field manager that made an object of kind, made at
// created, by its writes, or "" when that can't be told.
//
// A workload's selector can't change, so the update that made it is the
// one update that owns it, whenever its manager last wrote; a server-side
// apply that sets the selector owns it too. Otherwise it is the write
// closest to when the object was made (closest), which is another's when
// the manager that made it has written since and someone else wrote just
// after it was made. The built-in controllers make no workloads.
func creator(kind string, created time.Time, writes []write) string {
	if !fixedSelector[kind] {
		return closest(writes, created)
	}
	var owners, updates []write
	for _, w := range writes {
		if w.selector {
			owners = append(owners, w)
			if !w.apply {
				updates = append(updates, w)
			}
		}
	}
	switch {
	case len(updates) == 1:
		return updates[0].manager
	case len(owners) == 1:
		return owners[0].manager
	case len(owners) > 1:
		return closest(owners, created)
	}
	// Entries whose fields aren't known (trimmed, or from an old API server).
	return closest(slices.DeleteFunc(slices.Clone(writes), isController), created)
}

// closest is the manager of the write closest to at, within
// attributionWindow, or "" when settle can't tell apart those as close.
// A write after at goes after one at or before it: it can't have made a
// change that was there by then. pass are settle's further tie-breaks.
func closest(writes []write, at time.Time, pass ...func(write) bool) string {
	var tied []write
	var gap time.Duration
	for _, w := range writes {
		d := w.at.Sub(at).Abs()
		switch {
		case d > attributionWindow:
		case len(tied) == 0 || d < gap:
			tied, gap = []write{w}, d
		case d == gap:
			tied = append(tied, w)
		}
	}
	after := func(w write) bool { return w.at.After(at) }
	return settle(tied, append([]func(write) bool{after}, pass...)...)
}

// latest is when the latest of writes was, and by which manager when
// settle can tell; ok is false when there are none.
func latest(writes []write, pass ...func(write) bool) (at time.Time, by string, ok bool) {
	var tied []write
	for _, w := range writes {
		switch {
		case len(tied) == 0 || w.at.After(tied[0].at):
			tied = []write{w}
		case w.at.Equal(tied[0].at):
			tied = append(tied, w)
		}
	}
	if len(tied) == 0 {
		return time.Time{}, "", false
	}
	return tied[0].at, settle(tied, pass...), true
}

// settle is the manager of tied, writes their times can't tell apart, or
// "" when they are by several. Each of pass in turn puts the writes it
// holds after the others, when there are others.
func settle(tied []write, pass ...func(write) bool) string {
	for _, p := range pass {
		if rest := slices.DeleteFunc(slices.Clone(tied), p); len(rest) > 0 {
			tied = rest
		}
	}
	by := ""
	for _, w := range tied {
		if by != "" && w.manager != by {
			return ""
		}
		by = w.manager
	}
	return by
}

// isController reports whether a built-in controller wrote w: its writes
// are bookkeeping next to a person's or a tool's.
func isController(w write) bool { return controllerManagers[w.manager] }

// madeIt returns a tie-break for writes to an object made at created by
// creator: its write, when that may still be the one that made the object,
// goes after another's. With kubectl create and kubectl set in one second,
// both read that second.
func madeIt(creator string, created time.Time) func(write) bool {
	return func(w write) bool { return creator != "" && w.manager == creator && !w.at.After(created) }
}
