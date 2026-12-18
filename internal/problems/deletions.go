// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package problems

import (
	"fmt"
	"slices"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/kubeglass/kubeglass/internal/podstatus"
	"github.com/kubeglass/kubeglass/internal/status"
)

// Problems of a deletion that waits for something a Kubernetes controller
// does by itself, said with what it waits for (status.SelfClearingFinalizers).
const (
	// ClaimInUse is a claim deleted while pods still hold it (pods on a
	// node that name it, finished ones too, and not those within their
	// own deletion): it goes once none does. Removing its finalizer would
	// delete the volume under them.
	ClaimInUse = "ClaimInUse"
	// WaitingForDependents is an object deleted in the foreground that
	// what it owns still holds, though none of that is going.
	WaitingForDependents = "WaitingForDependents"
)

// deletion is a listed object being deleted.
type deletion struct {
	obj        objectRef
	at         time.Time
	finalizers []string
}

// dependentsNamed is how many of what an object owns a message names.
const dependentsNamed = 3

// waitingDeletions are the findings of objects deleted more than
// status.DeletionStuckAfter ago that only finalizers Kubernetes removes
// itself still hold, where something keeps that from happening: a claim
// pods still hold, or a foreground deletion whose dependents aren't going.
// Those still within their own deletion (a pod's grace period) are no
// problem yet.
func waitingDeletions(deleting []deletion, pods []podInfo, owners map[string][]metav1.OwnerReference, listed map[objectKey]objectRef, now time.Time) []finding {
	var due []deletion
	for _, d := range deleting {
		if now.Sub(d.at) > status.DeletionStuckAfter && len(status.HoldingFinalizers(d.finalizers)) == 0 {
			due = append(due, d)
		}
	}
	if len(due) == 0 {
		return nil
	}
	var tree *dependents                 // only for a foreground deletion
	var podsDeleted map[string]time.Time // by UID, only for a claim
	var out []finding
	for _, d := range due {
		since := d.at.UTC().Format(time.RFC3339)
		switch {
		case d.obj.kind == "PersistentVolumeClaim" && slices.Contains(d.finalizers, "kubernetes.io/pvc-protection"):
			// As pvc-protection counts them: pods on a node that name it, in
			// any phase, since a finished pod that is kept holds it too. One
			// being deleted within its grace period is going, as a claim and
			// its pods deleted together are, and a stuck one has its own row.
			if podsDeleted == nil {
				podsDeleted = map[string]time.Time{}
				for _, g := range deleting {
					if g.obj.kind == "Pod" {
						podsDeleted[g.obj.uid] = g.at
					}
				}
			}
			var users []string
			for _, p := range pods {
				if p.namespace != d.obj.namespace || p.node == "" || !slices.Contains(p.claims, d.obj.name) {
					continue
				}
				switch at, deleted := podsDeleted[p.uid]; {
				case !deleted:
					users = append(users, p.name)
				case !podGoing(at, now):
					users = append(users, p.name+" (stuck deleting)")
				}
			}
			if len(users) == 0 {
				continue
			}
			slices.Sort(users)
			word := "pod"
			if len(users) > 1 {
				word = "pods"
			}
			out = append(out, finding{obj: d.obj, summary: status.Summary{
				Tone: status.ToneWarn, State: "Terminating", Problem: ClaimInUse, Since: since,
				Message: fmt.Sprintf("Still held by %s %s", word, namedList(users)),
			}})
		case slices.Contains(d.finalizers, "foregroundDeletion"):
			if tree == nil {
				tree = newDependents(deleting, owners, listed, now)
			}
			kids := tree.children[d.obj.uid]
			if len(kids) == 0 || slices.ContainsFunc(kids, func(uid string) bool { return tree.going(uid, 0) }) {
				continue
			}
			var waiting []string
			for _, uid := range kids {
				if r, ok := tree.refs[uid]; ok {
					waiting = append(waiting, r.kind+"/"+r.name)
				}
			}
			if len(waiting) == 0 {
				continue
			}
			slices.Sort(waiting)
			out = append(out, finding{obj: d.obj, summary: status.Summary{
				Tone: status.ToneWarn, State: "Terminating", Problem: WaitingForDependents, Since: since,
				Message: "Waiting for what it owns: " + namedList(waiting),
			}})
		}
	}
	return out
}

// maxOwnerDepth is how far down a chain of owners going looks: a
// Deployment's ReplicaSet's pods are two down.
const maxOwnerDepth = 8

// dependents is what the listed objects own, for foreground deletions.
type dependents struct {
	children map[string][]string // by owner UID
	deleting map[string]deletion // by UID
	refs     map[string]objectRef
	memo     map[string]bool
	now      time.Time
}

func newDependents(deleting []deletion, owners map[string][]metav1.OwnerReference, listed map[objectKey]objectRef, now time.Time) *dependents {
	t := &dependents{children: map[string][]string{}, deleting: map[string]deletion{}, refs: map[string]objectRef{}, memo: map[string]bool{}, now: now}
	for uid, refs := range owners {
		for _, r := range refs {
			t.children[string(r.UID)] = append(t.children[string(r.UID)], uid)
		}
	}
	for _, d := range deleting {
		t.deleting[d.obj.uid] = d
	}
	for _, r := range listed {
		t.refs[r.uid] = r
	}
	return t
}

// going reports whether the object of uid is within its own deletion: a
// pod until its grace period ends and the time a stuck pod gets after
// it, anything else for status.DeletionStuckAfter, and an object deleted
// in the foreground, as the garbage collector deletes a Deployment's
// ReplicaSet, while what it owns is going.
func (t *dependents) going(uid string, depth int) bool {
	if v, ok := t.memo[uid]; ok {
		return v
	}
	t.memo[uid] = false // a loop of owners ends here
	d, ok := t.deleting[uid]
	g := false
	switch {
	case !ok:
	case d.obj.kind == "Pod":
		g = podGoing(d.at, t.now)
	case t.now.Sub(d.at) <= status.DeletionStuckAfter:
		g = true
	case depth < maxOwnerDepth && slices.Contains(d.finalizers, "foregroundDeletion"):
		g = slices.ContainsFunc(t.children[uid], func(c string) bool { return t.going(c, depth+1) })
	}
	t.memo[uid] = g
	return g
}

// podGoing reports whether a pod deleted with deletionTimestamp at is still
// within its deletion at now: its deletionTimestamp is already the end of
// its grace period, and it counts as stuck podstatus.StuckDeletingAfter
// later.
func podGoing(at, now time.Time) bool { return now.Before(at.Add(podstatus.StuckDeletingAfter)) }

// namedList is the first dependentsNamed names, and how many more.
func namedList(names []string) string {
	if len(names) <= dependentsNamed {
		return strings.Join(names, ", ")
	}
	return fmt.Sprintf("%s and %d more", strings.Join(names[:dependentsNamed], ", "), len(names)-dependentsNamed)
}

// claimsOf are the claims a pod's spec names.
func claimsOf(spec *corev1.PodSpec) []string {
	if spec == nil {
		return nil
	}
	var claims []string
	for _, v := range spec.Volumes {
		if v.PersistentVolumeClaim != nil {
			claims = append(claims, v.PersistentVolumeClaim.ClaimName)
		}
	}
	return claims
}
