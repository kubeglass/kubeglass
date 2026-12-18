// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

// A controller that keeps its state in an object it rewrites on a timer,
// such as cluster-autoscaler's status ConfigMap, an autoscaler that scales
// a workload up and down, or an operator that goes over every object it
// manages makes thousands of changes a day. Their changes are automatic,
// so they have room of their own in the log and can't push out the
// changes people made, and the updates one field manager makes to one
// object within a coalesceWindow are one change that says how many it
// stands for.
//
// A field manager KubeGlass doesn't know is a person's tool: its changes
// are automatic only when it acts as a controller does (classifyLocked).
// However they are told apart, the field managers that aren't people's
// tools hold no more than their share of the people ring (makeRoomLocked).

import (
	"container/list"
	"encoding/json"
	"slices"
	"strings"
	"time"

	jsonpatch "github.com/evanphx/json-patch/v5"
)

var (
	// repeatWindow: a known controller's update to an object it updated
	// within this time before is automatic.
	repeatWindow = time.Hour
	// coalesceWindow: an automatic change stands for its field manager's
	// updates to the object within this time after it.
	coalesceWindow = 10 * time.Minute
	// controllerRepeats: a field manager KubeGlass doesn't know that has
	// updated one object this many times within coalesceWindow acts as a
	// controller, and its next updates to it are automatic. A person
	// fixing up what they changed edits an object two or three times in a
	// few minutes; a controller on a timer does so every few seconds.
	// Making the object isn't one of them.
	controllerRepeats = 3
	// burstObjects, burstWindow: a field manager that isn't a person's tool
	// and makes or updates more than burstObjects objects within any
	// burstWindow is a controller going over the objects it manages, and
	// its changes then, the first ones in the window included, are
	// automatic. A deploy changes the few dozen objects of an application;
	// an operator's pass changes every object of its kind, thousands at
	// once.
	burstObjects = 100
	burstWindow  = time.Minute
	// maxWrites bounds how many objects' latest updates by field managers
	// that aren't people's tools the log remembers, about 300 bytes each;
	// the least recent go first. It is room for a pass over 10,000 objects
	// with the other controllers' writes besides.
	maxWrites = 16384
	// maxBursts bounds how many field managers' bursts it follows.
	maxBursts = 256
	// maxMovedUndos bounds how many of the changes moved to the automatic
	// ones at once keep their undo, within the undo budget.
	maxMovedUndos = 100
)

// shareOf is how many of the changes in a people ring of capacity one
// field manager that isn't a person's tool may hold: a tenth.
func shareOf(capacity int) int { return max(capacity/10, 1) }

// sharedOf is how many all of them together may hold: half.
func sharedOf(capacity int) int { return max(capacity/2, 1) }

// batchOf is how many of a manager's oldest changes go to the automatic
// ones at once when it, or all of them, hold their share: a fifth of one.
func batchOf(capacity int) int { return max(shareOf(capacity)/5, 1) }

// writeKey is one field manager's updates to one object.
type writeKey struct{ uid, manager string }

// lastWrite is what the log remembers of one field manager's updates to
// one object.
type lastWrite struct {
	key writeKey
	// at is when the manager last made or updated the object.
	at time.Time
	// recent are the times of its latest updates, the newest last, at most
	// controllerRepeats of them.
	recent []time.Time
	// open is the ID of the automatic change the updates fold into while
	// its coalesceWindow lasts, or 0.
	open uint64
}

// writes remembers the latest updates by field manager and object, the
// least recent going first when it is full.
type writes struct {
	byKey map[writeKey]*list.Element
	order *list.List // of *lastWrite, least recent first
}

func (w *writes) get(k writeKey) *lastWrite {
	if e, ok := w.byKey[k]; ok {
		return e.Value.(*lastWrite)
	}
	return nil
}

// note records that k's manager made or updated (updated) the object at
// at, and returns what was remembered of k before, if anything.
func (w *writes) note(k writeKey, at time.Time, updated bool) (lastWrite, bool) {
	if w.byKey == nil {
		w.byKey, w.order = map[writeKey]*list.Element{}, list.New()
	}
	e, ok := w.byKey[k]
	if !ok {
		e = w.order.PushBack(&lastWrite{key: k})
		w.byKey[k] = e
		for w.order.Len() > maxWrites {
			oldest := w.order.Front()
			delete(w.byKey, oldest.Value.(*lastWrite).key)
			w.order.Remove(oldest)
		}
	} else {
		w.order.MoveToBack(e)
	}
	lw := e.Value.(*lastWrite)
	before := *lw
	before.recent = slices.Clone(lw.recent)
	lw.at = at
	if updated {
		lw.recent = append(lw.recent, at)
		if n := len(lw.recent); n > controllerRepeats {
			lw.recent = slices.Delete(lw.recent, 0, n-controllerRepeats)
		}
	}
	return before, ok
}

// burst is one field manager's recent changes to objects: when it last
// changed each of up to burstObjects+1 objects, oldest first, counting an
// object again once burstWindow passed since it last changed it.
type burst struct {
	times []time.Time
	// until, once the manager changed more than burstObjects objects within
	// burstWindow, is when its burst ends unless it does so again.
	until time.Time
}

// personTools are the field managers people change objects with, by the
// start of their name: kubectl's commands (kubectl-edit, kubectl-patch,
// kubectl-client-side-apply…), Helm, KubeGlass and the other dashboards,
// infrastructure-as-code tools (Terraform's kubernetes provider writes as
// HashiCorp), and the GitOps controllers that apply what people commit.
// "mozilla" is the name the API server gives a browser that names no
// field manager. A name with "lens" anywhere in it (Lens, OpenLens,
// Freelens) is one too.
var personTools = []string{
	"kubectl", "helm", "kubeglass", "k9s", "headlamp", "kubernetes-dashboard", "rancher",
	"argocd", "kustomize-controller", "helm-controller", "fleet-agent", "kapp",
	"terraform", "hashicorp", "pulumi", "mozilla",
}

func personTool(manager string) bool {
	m := strings.ToLower(manager)
	return strings.Contains(m, "lens") || slices.ContainsFunc(personTools, func(p string) bool { return strings.HasPrefix(m, p) })
}

// gitOpsTools are the people's tools among personTools that apply what
// people commit, by the start of their name. Each sync is a person's
// change, but one that undoes a change made outside Git, again and again
// (self-heal), is a controller at work.
var gitOpsTools = []string{"argocd", "kustomize-controller", "helm-controller", "fleet-agent", "kapp"}

// selfHealing reports whether c is an update by a GitOps tool that the
// repeat rule applies to (selfHealLocked).
func selfHealing(c Change) bool {
	m := strings.ToLower(c.Manager)
	return foldable(c) && c.User == "" && !changesPodTemplate(c) &&
		slices.ContainsFunc(gitOpsTools, func(p string) bool { return strings.HasPrefix(m, p) })
}

// knownController reports whether manager is a controller's: a built-in
// controller's (controllerManagers), the scheduler's, a kubelet's,
// cluster-autoscaler's, one whose name ends in -controller, -operator or
// -controller-manager, or controller-runtime's default, "manager". Their
// automatic changes can't be undone: the controller would only make them
// again.
func knownController(manager string) bool {
	m := strings.ToLower(manager)
	if controllerManagers[m] || stateWriters[m] || m == "kube-scheduler" || m == "kubelet" || m == "manager" {
		return true
	}
	return strings.HasSuffix(m, "-controller") || strings.HasSuffix(m, "-operator") || strings.HasSuffix(m, "-controller-manager")
}

// changesPodTemplate reports whether c changed a pod template: a
// workload's (spec.template) or a CronJob's (spec.jobTemplate.spec.template).
func changesPodTemplate(c Change) bool {
	return slices.ContainsFunc(c.Fields, func(f FieldChange) bool {
		return strings.HasPrefix(f.Path, "spec.template.") || strings.HasPrefix(f.Path, "spec.jobTemplate.spec.template.")
	})
}

// classified reports whether c is a change the log tells a controller's
// from: one the recorder saw, that made or updated an object, by a field
// manager that isn't a person's tool, outside KubeGlass.
func classified(c Change) bool {
	return c.Source == "" && c.UID != "" && (c.Action == "updated" || c.Action == "created") &&
		c.Manager != "" && c.User == "" && !personTool(c.Manager)
}

// foldable reports whether c is an update the recorder saw to an object
// it knows by UID: one that may fold into another.
func foldable(c Change) bool {
	return c.Source == "" && c.Action == "updated" && c.UID != ""
}

// classifyLocked notes c and returns it marked automatic when its field
// manager isn't a person's tool and
//
//   - makes or updates more than burstObjects objects within burstWindow
//     (a burst). The changes it made in the window before c are marked so
//     too, moved from the people ring and returned, to be saved again;
//   - is a known controller and updated the object within repeatWindow
//     before;
//   - or is one KubeGlass doesn't know and updated the object
//     controllerRepeats times within coalesceWindow before.
//
// A rollout, a change to a pod template, is automatic in a burst only. A
// known controller's automatic change has no undo; another's keeps its
// own. A change the recorder marked automatic (an autoscaler's) stays so.
// One that stays a person's makes room for itself within the share of its
// manager and of all managers that aren't people's tools
// (makeRoomLocked), returning the changes it moved.
func (l *Log) classifyLocked(c Change) (Change, []Change) {
	if selfHealing(c) {
		return l.selfHealLocked(c), nil
	}
	if !classified(c) {
		return c, nil
	}
	before, known := l.writes.note(writeKey{c.UID, c.Manager}, c.Time, c.Action == "updated")
	bursting, moved := l.burstLocked(c, known, before.at)
	if c.Automatic {
		return c, moved
	}
	automatic := bursting
	if !automatic && c.Action == "updated" && known && !changesPodTemplate(c) {
		if knownController(c.Manager) {
			automatic = c.Time.Sub(before.at) < repeatWindow
		} else if len(before.recent) >= controllerRepeats {
			automatic = c.Time.Sub(before.recent[len(before.recent)-controllerRepeats]) < coalesceWindow
		}
	}
	if automatic {
		c.Automatic = true
		if knownController(c.Manager) {
			c.Undo, c.Revertible, c.NoRevert = nil, false, ""
		}
		return c, moved
	}
	return c, append(moved, l.makeRoomLocked(c.Manager)...)
}

// selfHealLocked notes c, an update by a GitOps tool, and returns it
// marked automatic, with its undo, when the tool updated the object
// controllerRepeats times within coalesceWindow before: it is putting
// back what something else changes, as Argo CD's self-heal does. Such
// updates fold together; a sync, however many objects it changes, and a
// rollout stay people's changes, and so does every change that fight is
// about.
func (l *Log) selfHealLocked(c Change) Change {
	before, known := l.writes.note(writeKey{c.UID, c.Manager}, c.Time, true)
	if known && len(before.recent) >= controllerRepeats && c.Time.Sub(before.recent[len(before.recent)-controllerRepeats]) < coalesceWindow {
		c.Automatic = true
	}
	return c
}

// makeRoomLocked makes room in the people ring for a change by manager,
// one that isn't a person's tool: while manager holds its share
// (shareOf), or all such managers together theirs (sharedOf), the oldest
// batchOf changes of manager, or of the one that holds the most, go to the
// automatic ones. It returns those it moved.
func (l *Log) makeRoomLocked(manager string) []Change {
	capacity := l.people.capacity
	var moved []Change
	// Each pass moves some, unless the counts are off; then it stops.
	for l.held[manager] >= shareOf(capacity) {
		batch := l.moveToAutoLocked(manager, time.Time{}, batchOf(capacity))
		if len(batch) == 0 {
			break
		}
		moved = append(moved, batch...)
	}
	for l.heldTotal >= sharedOf(capacity) {
		most := ""
		for m, n := range l.held {
			if n > l.held[most] || (n == l.held[most] && m < most) {
				most = m
			}
		}
		batch := l.moveToAutoLocked(most, time.Time{}, batchOf(capacity))
		if len(batch) == 0 {
			break
		}
		moved = append(moved, batch...)
	}
	return moved
}

// burstLocked counts c toward its field manager's burst, as an object new
// to the window unless the manager changed it less than burstWindow
// before (at last). It reports whether the manager is in a burst and, when
// c starts one, returns the manager's earlier changes in the window, which
// it moved to the automatic changes.
func (l *Log) burstLocked(c Change, known bool, last time.Time) (bool, []Change) {
	if l.bursts == nil {
		l.bursts = map[string]*burst{}
	}
	b := l.bursts[c.Manager]
	if b == nil {
		if len(l.bursts) >= maxBursts {
			l.pruneBurstsLocked(c.Time)
		}
		b = &burst{}
		l.bursts[c.Manager] = b
	}
	if !known || c.Time.Sub(last) >= burstWindow {
		b.times = append(b.times, c.Time)
		if n := len(b.times); n > burstObjects+1 {
			b.times = slices.Delete(b.times, 0, n-burstObjects-1)
		}
	}
	if len(b.times) <= burstObjects || c.Time.Sub(b.times[0]) >= burstWindow {
		// In a burst still, while it ends a burstWindow after it last was one.
		return !b.until.IsZero() && !c.Time.After(b.until), nil
	}
	started := b.until.IsZero() || c.Time.After(b.until)
	b.until = c.Time.Add(burstWindow)
	if !started {
		return true, nil
	}
	return true, l.moveToAutoLocked(c.Manager, b.times[0], -1)
}

// seedBurstLocked counts c, a change loaded from the store, toward its
// field manager's burst when it happened within burstWindow before now,
// as burstLocked would have, without moving changes: a restart doesn't
// end a burst.
func (l *Log) seedBurstLocked(c Change, known bool, last, now time.Time) {
	if !classified(c) || now.Sub(c.End()) >= burstWindow {
		return
	}
	if l.bursts == nil {
		l.bursts = map[string]*burst{}
	}
	b := l.bursts[c.Manager]
	if b == nil {
		if len(l.bursts) >= maxBursts {
			return
		}
		b = &burst{}
		l.bursts[c.Manager] = b
	}
	if !known || c.Time.Sub(last) >= burstWindow {
		b.times = append(b.times, c.Time)
		if n := len(b.times); n > burstObjects+1 {
			b.times = slices.Delete(b.times, 0, n-burstObjects-1)
		}
	}
	if len(b.times) > burstObjects && c.Time.Sub(b.times[0]) < burstWindow {
		b.until = c.Time.Add(burstWindow)
	}
}

// pruneBurstsLocked forgets the bursts over an hour before now, or every
// one when that leaves too many.
func (l *Log) pruneBurstsLocked(now time.Time) {
	for m, b := range l.bursts {
		last := b.until
		if n := len(b.times); n > 0 && b.times[n-1].After(last) {
			last = b.times[n-1]
		}
		if now.Sub(last) > time.Hour {
			delete(l.bursts, m)
		}
	}
	if len(l.bursts) >= maxBursts {
		clear(l.bursts)
	}
}

// moveToAutoLocked moves the oldest limit (all, when negative) of
// manager's changes since since from the people ring to the automatic
// changes, marked automatic, and returns them. The newest maxMovedUndos
// keep their undo, unless manager is a known controller.
func (l *Log) moveToAutoLocked(manager string, since time.Time, limit int) []Change {
	p := &l.people
	var moved []Change
	kept := p.list[:p.head]
	for _, e := range p.live() {
		if (limit < 0 || len(moved) < limit) && e.Manager == manager && !e.Time.Before(since) && classified(e) && !e.Automatic {
			l.holdLocked(e, -1)
			e.Automatic = true
			moved = append(moved, e)
			continue
		}
		kept = append(kept, e)
	}
	clear(p.list[len(kept):])
	p.list = kept
	undos := maxMovedUndos
	if knownController(manager) {
		undos = 0
	}
	for i := range moved {
		if e := &moved[i]; len(moved)-i > undos && e.Undo != nil {
			l.undoBytes -= e.Undo.size()
			e.Undo, e.Revertible, e.NoRevert = nil, false, ""
		}
		l.auto.insert(moved[i])
	}
	l.trimLocked(&l.auto)
	return l.stillHeldLocked(moved)
}

// stillHeldLocked is moved as the log holds it now, trimming the
// automatic changes having dropped an undo or the oldest of them. Those
// dropped are still to be saved as automatic.
func (l *Log) stillHeldLocked(moved []Change) []Change {
	for i, e := range moved {
		if j := l.auto.find(e.ID); j >= 0 {
			moved[i] = l.auto.list[j]
		}
	}
	return moved
}

// holdLocked counts c, a change going into or out of the people ring,
// toward its field manager's share, by delta.
func (l *Log) holdLocked(c Change, delta int) {
	if !classified(c) {
		return
	}
	if l.held == nil {
		l.held = map[string]int{}
	}
	l.heldTotal += delta
	if l.held[c.Manager] += delta; l.held[c.Manager] <= 0 {
		delete(l.held, c.Manager)
	}
}

// coalesceLocked folds c, an automatic update, into the automatic change
// that stands for its field manager's updates to the object, while that
// change's coalesceWindow lasts, and returns it.
func (l *Log) coalesceLocked(c Change) (Change, bool) {
	if !c.Automatic || !foldable(c) {
		return Change{}, false
	}
	w := l.writes.get(writeKey{c.UID, c.Manager})
	i := -1
	if w != nil && w.open != 0 {
		i = l.auto.find(w.open)
	}
	if i < 0 {
		return Change{}, false
	}
	e := &l.auto.list[i]
	// A change undone through KubeGlass stays as it was undone, and one
	// that another field manager wrote the object after stops there: its
	// undo would put back what was written before that.
	if c.Time.Sub(e.Time) >= coalesceWindow || c.Time.Before(e.End()) || e.Reverted || l.writtenByOtherLocked(c.UID, c.Manager, e.End()) {
		return Change{}, false
	}
	// Changes the log handed out share the fields, so they are copied.
	fields, truncated := mergeFields(e.Fields, c.Fields)
	e.Fields, e.Truncated = fields, e.Truncated || c.Truncated || truncated
	e.Count = max(e.Count, 1) + 1
	e.Until = c.Time
	if !c.Written.IsZero() {
		e.Written = c.Written
	}
	l.foldUndoLocked(e, c)
	return *e, true
}

// writtenByOtherLocked reports whether a field manager other than manager
// changed the object with uid after since, as the log holds its changes.
func (l *Log) writtenByOtherLocked(uid, manager string, since time.Time) bool {
	for _, r := range []*ring{&l.people, &l.auto} {
		live := r.live()
		for i := len(live) - 1; i >= 0 && live[i].End().After(since); i-- {
			if c := live[i]; c.UID == uid && c.Manager != manager {
				return true
			}
		}
	}
	return false
}

// foldUndoLocked makes e's undo, if it has one, undo c too, an update
// folded into it: c's undo and then e's, expecting the values both set.
// When c can't be undone, neither can e any more, and nor can it when an
// update in e removed a field that holds other fields, or gave it a value
// of another type, and c set it to other fields again (leafMeetsObject).
func (l *Log) foldUndoLocked(e *Change, c Change) {
	if e.Undo == nil {
		return
	}
	l.undoBytes -= e.Undo.size()
	if c.Undo == nil {
		why := c.NoRevert
		if why == "" {
			why = NoRevertLarge
		}
		e.Undo, e.Revertible, e.NoRevert = nil, false, why
		return
	}
	patch, err1 := jsonpatch.MergeMergePatches(c.Undo.Patch, e.Undo.Patch)
	expect, err2 := jsonpatch.MergeMergePatches(e.Undo.Expect, c.Undo.Expect)
	u := &Undo{Patch: json.RawMessage(patch), Expect: json.RawMessage(expect)}
	if err1 != nil || err2 != nil || u.size() > maxUndo {
		e.Undo, e.Revertible, e.NoRevert = nil, false, NoRevertLarge
		return
	}
	if leafMeetsObject(c.Undo.Patch, e.Undo.Patch) {
		e.Undo, e.Revertible, e.NoRevert = nil, false, NoRevertFolded
		return
	}
	// Changes the log handed out share the undo, so it is a new one.
	e.Undo = u
	l.undoBytes += u.size()
	l.trimUndosLocked()
}

// openLocked notes c, an automatic update just added, as the change its
// field manager's next updates to the object fold into.
func (l *Log) openLocked(c Change) {
	if !c.Automatic || !foldable(c) {
		return
	}
	k := writeKey{c.UID, c.Manager}
	if l.writes.get(k) == nil {
		// One the recorder marked by a manager classifyLocked leaves alone.
		l.writes.note(k, c.Time, true)
	}
	l.writes.get(k).open = c.ID
}

// timeNow is the clock NewLogFrom reads; tests set it.
var timeNow = time.Now

// rememberLocked takes in c, a change loaded from the store, as
// classifyLocked would have noted it, so a restart doesn't make a
// controller's next updates people's again, close its open fold or end
// its burst. now is when it was loaded.
func (l *Log) rememberLocked(c Change, now time.Time) {
	if !classified(c) && !selfHealing(c) {
		return
	}
	k := writeKey{c.UID, c.Manager}
	before, known := l.writes.note(k, c.Time, c.Action == "updated")
	if c.Count > 1 && foldable(c) {
		// Its last update, so the next one counts from there.
		l.writes.note(k, c.End(), true)
	}
	// The newest automatic change to the object stays open to the next
	// updates, while its coalesceWindow lasts.
	if c.Automatic && foldable(c) && !c.Reverted {
		l.writes.get(k).open = c.ID
	}
	l.seedBurstLocked(c, known, before.at, now)
}

// leafMeetsObject reports whether later, the undo patch of an update,
// sets a key to a leaf, a value a merge patch sets whole (null, a scalar
// or an array), where earlier, the undo of the updates before it, sets it
// to an object, at any depth: one of those removed a field that holds
// other fields, or gave it a value of another type, and the update set it
// to other fields again. The merged patch then sets earlier's object,
// which merges into what the update set instead of replacing it, and
// leaves the fields the update added. The other way round the merged
// patch sets earlier's leaf, which replaces the field, as it should.
func leafMeetsObject(later, earlier json.RawMessage) bool {
	var x, y any
	if json.Unmarshal(later, &x) != nil || json.Unmarshal(earlier, &y) != nil {
		return true
	}
	return leafMeets(x, y)
}

func leafMeets(later, earlier any) bool {
	lm, lok := later.(map[string]any)
	em, eok := earlier.(map[string]any)
	if !lok || !eok {
		return false
	}
	for k, lv := range lm {
		ev, ok := em[k]
		if !ok {
			continue
		}
		_, lObj := lv.(map[string]any)
		_, eObj := ev.(map[string]any)
		if (eObj && !lObj) || leafMeets(lv, ev) {
			return true
		}
	}
	return false
}

// mergeFields is what fields and then more changed: each path once, with
// its value from before the first and after the last. It reports whether
// a path didn't fit in maxFields.
func mergeFields(fields, more []FieldChange) ([]FieldChange, bool) {
	out := slices.Clone(fields)
	truncated := false
	for _, f := range more {
		if i := slices.IndexFunc(out, func(o FieldChange) bool { return o.Path == f.Path }); i >= 0 {
			out[i].New = f.New
			continue
		}
		if len(out) >= maxFields {
			truncated = true
			continue
		}
		out = append(out, f)
	}
	return out, truncated
}
