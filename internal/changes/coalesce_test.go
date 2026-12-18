// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"testing"
	"time"

	jsonpatch "github.com/evanphx/json-patch/v5"
	"github.com/rs/zerolog"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// update is an update the recorder saw, marked as it marks them, with an
// undo that puts back each field's Old and expects its New.
func update(at time.Time, uid, kind, name, manager string, fields ...FieldChange) Change {
	resource := map[string]string{"ConfigMap": "configmaps", "Deployment": "deployments", "CronJob": "cronjobs"}[kind]
	c := Change{Time: at, Action: "updated", Resource: resource, Kind: kind, Namespace: "shop", Name: name, UID: uid, Manager: manager, Fields: fields}
	c.Automatic = automatic(c)
	if !c.Automatic {
		back, forward := map[string]any{}, map[string]any{}
		for _, f := range fields {
			back[f.Path], forward[f.Path] = f.Old, f.New
		}
		patch, _ := json.Marshal(back)
		expect, _ := json.Marshal(forward)
		c.Undo, c.Revertible = &Undo{Patch: patch, Expect: expect}, true
	}
	return c
}

// A day of controllers at work, about 29,000 updates, and then two passes
// over 10,000 ConfigMaps, by an operator and by a client KubeGlass doesn't
// know, leave every change people made in a log with room for 100, and
// the automatic ones in no more room than theirs.
func TestAFloodOfAutomaticChangesLeavesPeoplesChanges(t *testing.T) {
	l := NewLog(100)
	t0 := time.Date(2026, 10, 12, 0, 0, 0, 0, time.UTC)
	var people []uint64
	for i := range 50 {
		c := l.Add(update(t0.Add(time.Duration(i)*time.Minute), fmt.Sprintf("uid-web-%d", i), "Deployment", fmt.Sprintf("web-%d", i), "kubectl-edit",
			FieldChange{Path: "spec.template.spec.containers[app].image", Old: "1.0", New: "1.1"}))
		people = append(people, c.ID)
	}
	start := t0.Add(time.Hour)
	updates := 0
	for s := 0; s < 24*3600; s += 10 {
		at := start.Add(time.Duration(s) * time.Second)
		// cluster-autoscaler rewrites its status every 10 s.
		l.Add(update(at, "uid-ca", "ConfigMap", "cluster-autoscaler-status", "cluster-autoscaler", FieldChange{Path: "data.status", Old: fmt.Sprint(s - 10), New: fmt.Sprint(s)}))
		updates++
		// An operator keeps its state in five ConfigMaps, every 30 s.
		if s%30 == 0 {
			for i := range 5 {
				l.Add(update(at, fmt.Sprintf("uid-state-%d", i), "ConfigMap", fmt.Sprintf("state-%d", i), "state-operator", FieldChange{Path: "data.leader", Old: "a", New: "b"}))
				updates++
			}
		}
		// The HorizontalPodAutoscaler scales 20 Deployments every 5 minutes.
		if s%300 == 0 {
			for i := range 20 {
				l.Add(update(at, fmt.Sprintf("uid-api-%d", i), "Deployment", fmt.Sprintf("api-%d", i), "kube-controller-manager", FieldChange{Path: "spec.replicas", Old: "2", New: "3"}))
				updates++
			}
		}
	}
	if updates < 28000 {
		t.Fatalf("only %d updates", updates)
	}
	for _, c := range l.auto.live() {
		if c.Name == "cluster-autoscaler-status" && c.Count < 2 {
			t.Fatalf("the autoscaler's updates weren't folded: %+v", c)
		}
	}
	if d := l.Dropped(); !d.People.IsZero() || d.Automatic.Before(start.Add(23*time.Hour)) {
		t.Fatalf("dropped %+v: only automatic changes, the latest of the day", d)
	}

	// Two passes over 10,000 ConfigMaps, each object's first update by the
	// manager, a few milliseconds apart.
	pass := start.Add(25 * time.Hour)
	for _, manager := range []string{"acme-operator", "Go-http-client"} {
		for i := range 10000 {
			l.Add(update(pass.Add(time.Duration(i)*5*time.Millisecond), fmt.Sprintf("uid-cm-%d", i), "ConfigMap", fmt.Sprintf("cm-%d", i), manager, FieldChange{Path: "data.synced", Old: "0", New: "1"}))
		}
		pass = pass.Add(time.Hour)
	}

	got, total := l.Query(Filter{}, 1000)
	// The state operator's first update to each of its ConfigMaps is a
	// change of its own; nothing of the passes is.
	if total != 55 {
		t.Fatalf("%d changes besides the automatic ones, want 55", total)
	}
	kept := map[uint64]bool{}
	for _, c := range got {
		kept[c.ID] = true
	}
	for _, id := range people {
		if !kept[id] {
			t.Fatalf("change %d by kubectl-edit was pushed out", id)
		}
		if c, _ := l.Get(id); !c.Revertible {
			t.Fatalf("change %d lost its undo", id)
		}
	}
	if d := l.Dropped(); !d.People.IsZero() {
		t.Fatalf("dropped people's changes: %+v", d)
	}
	automatic := 0
	all, _ := l.Query(Filter{Automatic: true}, 1000)
	for _, c := range all {
		if c.Automatic {
			automatic++
		}
	}
	if automatic != autoCapacity(100) || len(l.auto.live()) > autoCapacity(100) {
		t.Fatalf("%d automatic changes kept, room for %d", automatic, autoCapacity(100))
	}
	if n := l.writes.order.Len(); n > maxWrites || n != len(l.writes.byKey) {
		t.Fatalf("remembers %d writes, %d by key", n, len(l.writes.byKey))
	}
	if len(l.held) > 1 || l.held["state-operator"] != 5 {
		t.Fatalf("held %v", l.held)
	}
}

// Tools KubeGlass doesn't know by name are people's: a ConfigMap edited
// three times in a minute with each keeps three changes that can be undone.
// One that edits an object a fourth time within ten minutes acts as a
// controller does, and its change keeps its undo.
func TestEditsWithToolsKubeGlassDoesntKnowStayPeoples(t *testing.T) {
	l := NewLog(100)
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	tools := []string{"HashiCorp", "Freelens", "OpenLens", "curl", "oc", "Go-http-client", "node-fetch", "OpenAPI-Generator"}
	for i, tool := range tools {
		uid := fmt.Sprintf("uid-cfg-%d", i)
		for n := range 3 {
			c := l.Add(update(t0.Add(time.Duration(n)*20*time.Second), uid, "ConfigMap", "cfg", tool, FieldChange{Path: "data.level", Old: fmt.Sprint(n), New: fmt.Sprint(n + 1)}))
			if c.Automatic || !c.Revertible || c.Count != 0 {
				t.Fatalf("%s's edit %d: %+v", tool, n+1, c)
			}
		}
	}
	if _, total := l.Query(Filter{}, 100); total != 3*len(tools) {
		t.Fatalf("%d changes, want %d", total, 3*len(tools))
	}
	if c := l.Add(update(t0.Add(time.Minute), "uid-cfg-3", "ConfigMap", "cfg", "curl", FieldChange{Path: "data.level", Old: "3", New: "4"})); !c.Automatic || !c.Revertible {
		t.Fatalf("the fourth in ten minutes: %+v", c)
	}
	// A person's tool never: kubectl and Lens, however often.
	for n := range 6 {
		for _, tool := range []string{"kubectl-edit", "Lens"} {
			if c := l.Add(update(t0.Add(time.Duration(n)*time.Second), "uid-x-"+tool, "ConfigMap", "x", tool, FieldChange{Path: "data.n", New: fmt.Sprint(n)})); c.Automatic {
				t.Fatalf("%s: %+v", tool, c)
			}
		}
	}
}

// A CronJob's job template is a pod template: a change to it is a
// rollout, never automatic, whoever makes it.
func TestACronJobsTemplateIsNeverAutomatic(t *testing.T) {
	l := NewLog(100)
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	for n := range 3 {
		c := l.Add(update(t0.Add(time.Duration(n)*time.Second), "uid-cron", "CronJob", "report", "cron-operator",
			FieldChange{Path: "spec.jobTemplate.spec.template.spec.containers[report].image", Old: fmt.Sprint(n), New: fmt.Sprint(n + 1)}))
		if c.Automatic || !c.Revertible {
			t.Fatalf("update %d: %+v", n+1, c)
		}
	}
}

// A field manager that isn't a person's tool holds at most a tenth of the
// people ring. At its share its oldest changes go to the automatic ones, a
// fifth of the share at a time, with their undo, and its new change stays
// a person's: someone editing with oc keeps every undo.
func TestOneManagerTakesAtMostItsShare(t *testing.T) {
	l := NewLog(100)
	var saved []Change
	l.onUpdate = func(c Change) { saved = append(saved, c) }
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	for i := range 15 {
		// Ten minutes apart, so it is no burst.
		c := l.Add(update(t0.Add(time.Duration(i)*10*time.Minute), fmt.Sprintf("uid-%d", i), "ConfigMap", fmt.Sprintf("cm-%d", i), "oc", FieldChange{Path: "data.a", Old: "0", New: "1"}))
		if c.Automatic || !c.Revertible {
			t.Fatalf("edit %d: %+v", i+1, c)
		}
		if l.held["oc"] > shareOf(100) {
			t.Fatalf("edit %d: holds %d", i+1, l.held["oc"])
		}
	}
	// Edits 11, 13 and 15 each moved the oldest two: the first six.
	if len(saved) != 3*batchOf(100) {
		t.Fatalf("moved %d", len(saved))
	}
	for i, c := range saved {
		if got, _ := l.Get(c.ID); got.Name != fmt.Sprintf("cm-%d", i) || !got.Automatic || !got.Revertible {
			t.Fatalf("moved %d: %+v", i, got)
		}
	}
}

// All the field managers that aren't people's tools together hold at most
// half of the people ring: twelve tools that each update 60 objects once
// leave every kubectl change.
func TestManagersTogetherTakeAtMostHalf(t *testing.T) {
	l := NewLog(100)
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	var people []uint64
	for i := range 50 {
		people = append(people, l.Add(update(t0.Add(time.Duration(i)*time.Second), fmt.Sprintf("uid-p-%d", i), "ConfigMap", fmt.Sprintf("p-%d", i), "kubectl-edit", FieldChange{Path: "data.a", New: "1"})).ID)
	}
	at := t0.Add(time.Hour)
	for m := range 12 {
		for i := range 60 {
			// One a second: no burst, no repeat.
			l.Add(update(at.Add(time.Duration(i)*time.Second), fmt.Sprintf("uid-%d-%d", m, i), "ConfigMap", fmt.Sprintf("cm-%d-%d", m, i), fmt.Sprintf("tool-%d", m), FieldChange{Path: "data.a", New: "1"}))
			if l.heldTotal > sharedOf(100) {
				t.Fatalf("tool-%d's %d: all hold %d", m, i, l.heldTotal)
			}
		}
		at = at.Add(time.Hour)
	}
	for _, id := range people {
		if _, ok := l.Get(id); !ok {
			t.Fatalf("kubectl's change %d was pushed out; held %v", id, l.held)
		}
	}
}

// A controller that restarts Deployments, changing their pod templates,
// takes no more of the people ring than any other: 300 every hour for a
// day leave every kubectl change.
func TestRolloutsByAControllerTakeTheirShareOnly(t *testing.T) {
	l := NewLog(1000)
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	var people []uint64
	for i := range 100 {
		people = append(people, l.Add(update(t0.Add(time.Duration(i)*time.Second), fmt.Sprintf("uid-p-%d", i), "ConfigMap", fmt.Sprintf("p-%d", i), "kubectl-edit", FieldChange{Path: "data.a", New: "1"})).ID)
	}
	for _, gap := range []time.Duration{100 * time.Millisecond, 10 * time.Second} {
		at := t0.Add(time.Hour)
		for h := range 24 {
			for i := range 300 {
				l.Add(update(at.Add(time.Duration(h)*time.Hour+time.Duration(i)*gap), fmt.Sprintf("uid-d-%d", i), "Deployment", fmt.Sprintf("d-%d", i), "reloader",
					FieldChange{Path: "spec.template.metadata.annotations.reloader", Old: fmt.Sprint(h), New: fmt.Sprint(h + 1)}))
			}
		}
		for _, id := range people {
			if _, ok := l.Get(id); !ok {
				t.Fatalf("restarts %v apart pushed out kubectl's change %d; held %v", gap, id, l.held)
			}
		}
		t0 = t0.Add(48 * time.Hour)
	}
}

// When a manager passes burstObjects objects in a minute, its changes in
// that minute before are automatic too, saved again as such.
func TestABurstTakesItsFirstChangesWithIt(t *testing.T) {
	l := NewLog(1000)
	var saved []Change
	l.onUpdate = func(c Change) { saved = append(saved, c) }
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	for i := range burstObjects + 1 {
		l.Add(update(t0.Add(time.Duration(i)*time.Millisecond), fmt.Sprintf("uid-%d", i), "ConfigMap", fmt.Sprintf("cm-%d", i), "Go-http-client", FieldChange{Path: "data.a", New: "1"}))
	}
	if _, total := l.Query(Filter{}, 1000); total != 0 {
		t.Fatalf("%d of the burst are still people's", total)
	}
	// Moved with their undo: the first ones may be a person's own.
	if len(saved) != burstObjects || !saved[0].Automatic || saved[0].Undo == nil || !saved[0].Revertible {
		t.Fatalf("saved again: %d, first %+v", len(saved), saved[0])
	}
	if len(l.held) != 0 {
		t.Fatalf("held %v", l.held)
	}
	// A minute after it ends, the manager's changes are people's again.
	if c := l.Add(update(t0.Add(3*time.Minute), "uid-later", "ConfigMap", "later", "Go-http-client", FieldChange{Path: "data.a", New: "2"})); c.Automatic {
		t.Fatalf("after the burst: %+v", c)
	}
	// A known controller's lose theirs: it would only make them again.
	saved = nil
	for i := range burstObjects + 1 {
		l.Add(update(t0.Add(time.Hour+time.Duration(i)*time.Millisecond), fmt.Sprintf("uid-op-%d", i), "ConfigMap", fmt.Sprintf("op-%d", i), "acme-operator", FieldChange{Path: "data.a", New: "1"}))
	}
	if len(saved) != burstObjects || saved[0].Undo != nil || saved[0].Revertible {
		t.Fatalf("a controller's, saved again: %d, first %+v", len(saved), saved[0])
	}
	checkUndoBytes(t, l)
}

// checkUndoBytes fails t unless l counts the size of every undo it holds.
func checkUndoBytes(t *testing.T, l *Log) {
	t.Helper()
	n := 0
	for _, r := range []*ring{&l.people, &l.auto} {
		for _, c := range r.live() {
			n += c.Undo.size()
		}
	}
	if n != l.undoBytes {
		t.Fatalf("holds %d bytes of undos, counts %d", n, l.undoBytes)
	}
}

// A burst is any burstWindow with more than burstObjects objects in it,
// also one across the minute since the manager's first change; it ends a
// burstWindow after the last such window, however the manager goes on.
func TestABurstIsAnyMinuteWithManyObjects(t *testing.T) {
	l := NewLog(1000)
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	l.Add(update(t0, "uid-start", "ConfigMap", "start", "acme-sync", FieldChange{Path: "data.a", New: "1"}))
	// 90 in the last 30 s of the minute from the first, 90 in the next 30 s.
	var last Change
	for i := range 180 {
		last = l.Add(update(t0.Add(30*time.Second+time.Duration(i)*time.Second/3), fmt.Sprintf("uid-%d", i), "ConfigMap", fmt.Sprintf("cm-%d", i), "acme-sync", FieldChange{Path: "data.a", New: "1"}))
	}
	if !last.Automatic {
		t.Fatalf("180 objects in a minute: %+v", last)
	}
	end := last.Time
	// One every 50 s after: the first is still in the burst, the next isn't.
	for i, want := range []bool{true, false, false} {
		c := l.Add(update(end.Add(time.Duration(i+1)*50*time.Second), fmt.Sprintf("uid-late-%d", i), "ConfigMap", fmt.Sprintf("late-%d", i), "acme-sync", FieldChange{Path: "data.a", New: "1"}))
		if c.Automatic != want {
			t.Fatalf("late %d: %+v", i, c)
		}
	}
}

// An unknown tool's fourth edit to an object within ten minutes is
// automatic but can be undone, and the edits that fold into it with it:
// back to before the fourth, expecting the last one's values. Making the
// object isn't one of the three edits.
func TestAnUnknownToolsAutomaticEditsCanBeUndone(t *testing.T) {
	l := NewLog(100)
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	l.Add(Change{Time: t0.Add(-time.Minute), Action: "created", Resource: "configmaps", Kind: "ConfigMap", Namespace: "shop", Name: "cfg", UID: "uid-cfg", Manager: "curl", Undo: &Undo{Object: []byte(`{}`)}, Revertible: true})
	edit := func(n int) Change {
		return l.Add(update(t0.Add(time.Duration(n)*2*time.Minute), "uid-cfg", "ConfigMap", "cfg", "curl", FieldChange{Path: "data.k", Old: fmt.Sprint(n), New: fmt.Sprint(n + 1)}))
	}
	for n := range 3 {
		if c := edit(n); c.Automatic || !c.Revertible {
			t.Fatalf("edit %d after the create: %+v", n+1, c)
		}
	}
	fourth, fifth := edit(3), edit(4)
	if !fourth.Automatic || !fourth.Revertible || fifth.ID != fourth.ID || fifth.Count != 2 {
		t.Fatalf("fourth %+v, fifth %+v", fourth, fifth)
	}
	got, _ := l.Get(fourth.ID)
	if got.Undo == nil || string(got.Undo.Patch) != `{"data.k":"3"}` || string(got.Undo.Expect) != `{"data.k":"5"}` {
		t.Fatalf("undo %+v", got.Undo)
	}
	checkUndoBytes(t, l)
	// It goes with the object, as people's undos do.
	l.MarkGone("uid-cfg")
	if got, _ := l.Get(fourth.ID); got.Revertible || got.Undo != nil {
		t.Fatalf("after a delete: %+v", got)
	}
	checkUndoBytes(t, l)
}

// Past the undo budget, automatic changes' undos go before people's.
func TestTheAutomaticChangesUndosGoFirst(t *testing.T) {
	old := undoBudget
	t.Cleanup(func() { undoBudget = old })
	l := NewLog(100)
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	person := l.Add(update(t0, "uid-a", "ConfigMap", "a", "kubectl-edit", FieldChange{Path: "data.k", Old: "0", New: "1"}))
	var auto Change
	for n := range 4 {
		auto = l.Add(update(t0.Add(time.Duration(n+1)*time.Minute), "uid-b", "ConfigMap", "b", "curl", FieldChange{Path: "data.k", Old: fmt.Sprint(n), New: fmt.Sprint(n + 1)}))
	}
	if !auto.Automatic || !auto.Revertible {
		t.Fatalf("curl's fourth: %+v", auto)
	}
	// Room for a little more, but not for one more undo as big as these.
	undoBudget = l.undoBytes + 10
	l.Add(update(t0.Add(time.Hour), "uid-c", "ConfigMap", "c", "kubectl-edit", FieldChange{Path: "data.k", Old: "0", New: "1"}))
	if got, _ := l.Get(auto.ID); got.Revertible {
		t.Fatalf("the automatic change kept its undo: %+v", got)
	}
	if got, _ := l.Get(person.ID); !got.Revertible {
		t.Fatalf("the person's change lost its undo: %+v", got)
	}
	checkUndoBytes(t, l)
}

// A rollout in a burst, automatic, gets the revision it made.
func TestARolloutInABurstGetsItsRevision(t *testing.T) {
	l := NewLog(1000)
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	var last Change
	for i := range burstObjects + 1 {
		last = l.Add(update(t0.Add(time.Duration(i)*time.Millisecond), fmt.Sprintf("uid-d-%d", i), "Deployment", fmt.Sprintf("d-%d", i), "reloader",
			FieldChange{Path: "spec.template.metadata.annotations.reloader", Old: "1", New: "2"}))
	}
	if !last.Automatic {
		t.Fatalf("the burst's last: %+v", last)
	}
	l.SetRevision(last.UID, 7, t0.Add(time.Second))
	if got, _ := l.Get(last.ID); got.Revision != 7 {
		t.Fatalf("revision %d", got.Revision)
	}
}

// A pass over 10,000 objects leaves what the log remembers of the other
// controllers' writes: a small operator's next updates are still
// automatic after it.
func TestAPassOverManyObjectsLeavesTheOthersWrites(t *testing.T) {
	l := NewLog(1000)
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	small := func(at time.Time, n int) []Change {
		var out []Change
		for i := range 50 {
			out = append(out, l.Add(update(at.Add(time.Duration(i)*time.Second), fmt.Sprintf("uid-small-%d", i), "ConfigMap", fmt.Sprintf("small-%d", i), "small-operator", FieldChange{Path: "data.n", Old: fmt.Sprint(n), New: fmt.Sprint(n + 1)})))
		}
		return out
	}
	small(t0, 0)
	pass := t0.Add(5 * time.Minute)
	for i := range 10000 {
		l.Add(update(pass.Add(time.Duration(i)*5*time.Millisecond), fmt.Sprintf("uid-big-%d", i), "ConfigMap", fmt.Sprintf("big-%d", i), "big-operator", FieldChange{Path: "data.a", New: "1"}))
	}
	for _, c := range small(t0.Add(10*time.Minute), 1) {
		if !c.Automatic {
			t.Fatalf("after the pass: %+v", c)
		}
	}
}

// The log remembers a bounded number of managers' latest writes, losing
// the least recent, not all of them at once.
func TestTheLeastRecentWritesGoFirst(t *testing.T) {
	old := maxWrites
	maxWrites = 3
	t.Cleanup(func() { maxWrites = old })
	var w writes
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	for i, uid := range []string{"a", "b", "c", "a", "d"} {
		w.note(writeKey{uid, "m"}, t0.Add(time.Duration(i)*time.Second), true)
	}
	if w.get(writeKey{"b", "m"}) != nil || w.get(writeKey{"a", "m"}) == nil || w.get(writeKey{"c", "m"}) == nil || w.get(writeKey{"d", "m"}) == nil {
		t.Fatalf("kept %d", w.order.Len())
	}
}

// After a restart, a controller's next update to an object it updated
// before is automatic, as it would have been.
func TestARestartRemembersControllersWrites(t *testing.T) {
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	before := update(t0, "uid-state", "ConfigMap", "state", "state-operator", FieldChange{Path: "data.a", Old: "1", New: "2"})
	before.ID = 1
	l := NewLogFrom(100, []Change{before}, nil)
	if c := l.Add(update(t0.Add(time.Minute), "uid-state", "ConfigMap", "state", "state-operator", FieldChange{Path: "data.a", Old: "2", New: "3"})); !c.Automatic {
		t.Fatalf("after a restart: %+v", c)
	}
	if l.held["state-operator"] != 1 {
		t.Fatalf("held %v", l.held)
	}
}

func TestAControllersUpdatesToOneObjectFoldIntoOne(t *testing.T) {
	l := NewLog(100)
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	field := func(old, new string) FieldChange { return FieldChange{Path: "data.leader", Old: old, New: new} }
	first := l.Add(update(t0, "uid-state", "ConfigMap", "state", "acme-operator", field("a", "b")))
	if first.Automatic || !first.Revertible {
		t.Fatalf("the first update after a quiet hour is a change like any other: %+v", first)
	}
	second := l.Add(update(t0.Add(30*time.Second), "uid-state", "ConfigMap", "state", "acme-operator", field("b", "c")))
	if !second.Automatic || second.Revertible || second.Undo != nil || second.ID == first.ID {
		t.Fatalf("the next one is automatic, without an undo: %+v", second)
	}
	third := l.Add(update(t0.Add(60*time.Second), "uid-state", "ConfigMap", "state", "acme-operator",
		field("c", "d"), FieldChange{Path: "metadata.annotations.acme.io/at", New: "60"}))
	if third.ID != second.ID || third.Count != 2 || !third.Until.Equal(t0.Add(60*time.Second)) || !third.Time.Equal(second.Time) {
		t.Fatalf("folded into the second: %+v", third)
	}
	if len(third.Fields) != 2 || third.Fields[0] != field("b", "d") {
		t.Fatalf("from before the first to after the last: %+v", third.Fields)
	}
	if second.Fields[0] != field("b", "c") {
		t.Fatalf("the change handed out before changed: %+v", second.Fields)
	}
	// Ten minutes on, another change starts.
	later := l.Add(update(t0.Add(11*time.Minute), "uid-state", "ConfigMap", "state", "acme-operator", field("d", "e")))
	if later.ID == second.ID || !later.Automatic || later.Count != 0 {
		t.Fatalf("after the window: %+v", later)
	}
	if got, _ := l.Query(Filter{Automatic: true, After: t0.Add(55 * time.Second)}, 10); len(got) != 2 {
		t.Fatalf("a folded change counts by its last update: %+v", got)
	}

	// People's tools, and rollouts by anyone, are each a change of their own.
	for i, c := range []Change{
		update(t0, "uid-cfg", "ConfigMap", "cfg", "kubectl-edit", field("1", "2")),
		update(t0.Add(time.Second), "uid-cfg", "ConfigMap", "cfg", "kubectl-edit", field("2", "3")),
		update(t0, "uid-web", "Deployment", "web", "deploy-bot", FieldChange{Path: "spec.template.spec.containers[app].image", Old: "1", New: "2"}),
		update(t0.Add(time.Minute), "uid-web", "Deployment", "web", "deploy-bot", FieldChange{Path: "spec.template.spec.containers[app].image", Old: "2", New: "3"}),
	} {
		if got := l.Add(c); got.Automatic || !got.Revertible {
			t.Fatalf("update %d: %+v", i, got)
		}
	}

	// The autoscaler's are automatic from the first, and fold too.
	a := l.Add(update(t0, "uid-api", "Deployment", "api", "kube-controller-manager", FieldChange{Path: "spec.replicas", Old: "2", New: "3"}))
	b := l.Add(update(t0.Add(time.Minute), "uid-api", "Deployment", "api", "kube-controller-manager", FieldChange{Path: "spec.replicas", Old: "3", New: "5"}))
	if !a.Automatic || b.ID != a.ID || b.Count != 2 || b.Fields[0].Old != "2" || b.Fields[0].New != "5" {
		t.Fatalf("scaled twice: %+v then %+v", a, b)
	}
}

func TestLogFromTheStoreKeepsTheLatestOfEachKind(t *testing.T) {
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	var earlier []Change
	for i := range 30 {
		earlier = append(earlier, Change{ID: uint64(i + 1), Time: t0.Add(time.Duration(i) * time.Minute), Action: "updated", Name: "scaled", Automatic: true})
	}
	earlier = append(earlier, Change{ID: 31, Time: t0, Action: "updated", Name: "edited"})
	l := NewLogFrom(10, earlier, nil)
	if got, total := l.Query(Filter{}, 10); total != 1 || got[0].Name != "edited" {
		t.Fatalf("people's: %+v", got)
	}
	if _, total := l.Query(Filter{Automatic: true}, 100); total != 3 {
		t.Fatalf("with the latest 2 automatic: %d", total)
	}
	if d := l.Dropped(); !d.People.IsZero() || !d.Automatic.Equal(t0.Add(27*time.Minute)) {
		t.Fatalf("dropped %+v", d)
	}
}

// The record says it starts at the newest change it dropped, and the
// automatic changes' record where theirs does.
func TestSinceMovesToWhatIsKept(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	old := logCapacity
	logCapacity = 10
	t.Cleanup(func() { logCapacity = old })
	t0 := time.Now().Add(-48 * time.Hour)
	p := &memPersister{saved: map[string][]Change{}, started: t0.Add(-time.Hour), keep: 30 * 24 * time.Hour}
	m := NewManager(ctx, fakeClient, p, zerolog.Nop())
	log := m.Use("prod")
	if since := m.Since("prod"); !since.Equal(p.started) || !m.AutomaticSince("prod").IsZero() {
		t.Fatalf("since %v, automatic since %v", since, m.AutomaticSince("prod"))
	}
	for i := range 11 {
		log.Add(Change{Time: t0.Add(time.Duration(i) * time.Minute), Action: "updated", Name: fmt.Sprint(i)})
	}
	if since := m.Since("prod"); !since.Equal(t0) {
		t.Fatalf("since %v, want the change dropped at %v", since, t0)
	}
	for i := range 3 {
		log.Add(Change{Time: t0.Add(time.Hour + time.Duration(i)*time.Minute), Action: "updated", Name: "scaled", Automatic: true})
	}
	if auto := m.AutomaticSince("prod"); !auto.Equal(t0.Add(time.Hour)) {
		t.Fatalf("automatic since %v", auto)
	}

	// What the store says it dropped counts after a restart.
	p.dropped = Dropped{People: t0.Add(5 * time.Minute)}
	m2 := NewManager(ctx, fakeClient, p, zerolog.Nop())
	m2.Use("prod")
	if since := m2.Since("prod"); !since.Equal(t0.Add(5 * time.Minute)) {
		t.Fatalf("after a restart, since %v", since)
	}
}

// A GitOps tool that updates an object again and again is self-healing:
// its fourth update within ten minutes is automatic, and the next ones fold
// into it, all undone together. When something else writes the object
// between two of them, as in a fight with a person, the fold stops there,
// so no undo puts back a value from before that write. A sync of many
// objects, and the changes the fight is about, stay people's.
func TestASelfHealFightFoldsAndKeepsPeoplesChanges(t *testing.T) {
	l := NewLog(1000)
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	for i := range 300 {
		if c := l.Add(update(t0.Add(time.Duration(i)*time.Millisecond), fmt.Sprintf("uid-%d", i), "ConfigMap", fmt.Sprintf("cm-%d", i), "argocd-controller", FieldChange{Path: "data.a", Old: "0", New: "1"})); c.Automatic {
			t.Fatalf("the sync's %d: %+v", i, c)
		}
	}
	heal := func(at time.Time, uid string, n int) Change {
		return l.Add(update(at, uid, "ConfigMap", "web", "argocd-controller", FieldChange{Path: "data.replicas", Old: fmt.Sprint(n + 10), New: "2"}))
	}
	// Alone, its updates fold.
	at := t0.Add(time.Hour)
	var alone []Change
	for n := range 8 {
		alone = append(alone, heal(at.Add(time.Duration(n)*time.Minute), "uid-alone", n))
	}
	if last := alone[7]; !alone[3].Automatic || last.ID != alone[3].ID || last.Count != 5 || !last.Revertible {
		t.Fatalf("alone: %+v, last %+v", alone[3], last)
	}
	// In a fight with someone who scales it by hand, each is its own.
	var heals, edits []Change
	at = t0.Add(2 * time.Hour)
	for n := range 8 {
		edits = append(edits, l.Add(update(at, "uid-web", "ConfigMap", "web", "kubectl-edit", FieldChange{Path: "data.replicas", Old: "2", New: fmt.Sprint(n + 10)})))
		heals = append(heals, heal(at.Add(10*time.Second), "uid-web", n))
		at = at.Add(time.Minute)
	}
	ids := map[uint64]bool{}
	for i, c := range heals {
		if c.Automatic != (i >= 3) || !c.Revertible || c.Count != 0 || ids[c.ID] {
			t.Fatalf("heal %d: %+v", i, c)
		}
		ids[c.ID] = true
		if got, _ := l.Get(c.ID); string(got.Undo.Patch) != fmt.Sprintf(`{"data.replicas":"%d"}`, i+10) {
			t.Fatalf("heal %d undoes to %s", i, got.Undo.Patch)
		}
	}
	for i, c := range edits {
		if c.Automatic || !c.Revertible {
			t.Fatalf("edit %d: %+v", i, c)
		}
	}
	checkUndoBytes(t, l)
}

// A change undone through KubeGlass takes in no more updates: the next
// one is a change of its own, which can be undone.
func TestNothingFoldsIntoAChangeThatWasUndone(t *testing.T) {
	l := NewLog(100)
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	var last Change
	for n := range 4 {
		last = l.Add(update(t0.Add(time.Duration(n)*time.Minute), "uid-x", "ConfigMap", "x", "curl", FieldChange{Path: "data.k", Old: fmt.Sprint(n), New: fmt.Sprint(n + 1)}))
	}
	if !last.Automatic || !l.MarkReverted(last.ID) {
		t.Fatalf("the fourth: %+v", last)
	}
	next := l.Add(update(t0.Add(5*time.Minute), "uid-x", "ConfigMap", "x", "curl", FieldChange{Path: "data.k", Old: "3", New: "9"}))
	if next.ID == last.ID || next.Reverted || !next.Revertible {
		t.Fatalf("after the undo: %+v", next)
	}
}

// A field manager's updates fold into one change whose undo, applied to
// the object after the last of them, gives the object before the first.
// The one thing a merge patch can't say is "replace": when an update
// removed a field that holds other fields, or gave it a value of another
// type, and a later one set it to other fields again, the merged patch
// would merge the earlier fields into what the later one set. Such a
// change can't be undone, and says why. A field removed and set again to
// a value, as an annotation, can be.
func TestAFoldUndoesToBeforeItsFirstUpdate(t *testing.T) {
	t0 := time.Date(2026, 10, 12, 9, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name, kind string
		// The object before the fold, then after each update folded.
		states  []string
		refused bool
	}{
		{"data added, then removed", "ConfigMap", []string{`{}`, `{"data":{"x":"1"}}`, `{}`}, false},
		{"data.x changed, then data removed", "ConfigMap", []string{`{"data":{"x":"1","y":"2"}}`, `{"data":{"x":"3","y":"2"}}`, `{}`}, false},
		{"an annotation removed, then set again", "ConfigMap", []string{`{"metadata":{"annotations":{"a":"1"}}}`, `{}`, `{"metadata":{"annotations":{"a":"2"}}}`}, false},
		// The merged undo removes data, and the merged expectation names y as null: absent, as it is.
		{"data added, then one of its keys removed", "ConfigMap", []string{`{}`, `{"data":{"x":"1","y":"2"}}`, `{"data":{"x":"1"}}`}, false},
		{"a selector added, then one of its keys removed", "Service", []string{`{"spec":{"type":"ClusterIP"}}`, `{"spec":{"selector":{"app":"web","tier":"api"},"type":"ClusterIP"}}`, `{"spec":{"selector":{"app":"web"},"type":"ClusterIP"}}`}, false},
		{"data removed, then set again", "ConfigMap", []string{`{"data":{"x":"1"}}`, `{}`, `{"data":{"y":"2"}}`}, true},
		{"a selector removed, then set again", "Service", []string{`{"spec":{"selector":{"app":"web"},"type":"ClusterIP"}}`, `{"spec":{"type":"ClusterIP"}}`, `{"spec":{"selector":{"tier":"api"},"type":"ClusterIP"}}`}, true},
		{"a field that holds others set to a string, then to others again", "ConfigMap", []string{`{"k":{"a":1}}`, `{"k":"s"}`, `{"k":{"b":2}}`}, true},
		{"a field that holds others set to a list, then to others again", "ConfigMap", []string{`{"k":{"a":1}}`, `{"k":[1]}`, `{"k":{"b":2}}`}, true},
	} {
		objects := make([]*unstructured.Unstructured, len(tc.states))
		for i, s := range tc.states {
			u := &unstructured.Unstructured{}
			if err := json.Unmarshal([]byte(s), &u.Object); err != nil {
				t.Fatal(err)
			}
			u.SetAPIVersion("v1")
			u.SetKind(tc.kind)
			u.SetNamespace("shop")
			u.SetName("f")
			objects[i] = u
		}
		l := NewLog(100)
		// Three updates make curl a controller of the object; the next fold.
		for n := range controllerRepeats {
			l.Add(update(t0.Add(time.Duration(n)*time.Minute), "uid-f", tc.kind, "f", "curl", FieldChange{Path: "metadata.labels.n", Old: fmt.Sprint(n), New: fmt.Sprint(n + 1)}))
		}
		var first, last Change
		for i := 1; i < len(objects); i++ {
			fields, _ := Diff(objects[i-1], objects[i], false)
			c := update(t0.Add(time.Duration(controllerRepeats+i)*time.Minute), "uid-f", tc.kind, "f", "curl", fields...)
			c.Undo, c.NoRevert = undoUpdate(tc.kind, objects[i-1], objects[i])
			c.Revertible = c.Undo != nil
			if last = l.Add(c); i == 1 {
				first = last
			}
		}
		checkUndoBytes(t, l)
		if !first.Automatic || last.ID != first.ID || last.Count != len(objects)-1 {
			t.Fatalf("%s: not folded: %+v, then %+v", tc.name, first, last)
		}
		if tc.refused {
			if last.Revertible || last.Undo != nil || last.NoRevert != NoRevertFolded {
				t.Errorf("%s: %+v, want it refused as folded", tc.name, last)
			}
			continue
		}
		if !last.Revertible || last.Undo == nil {
			t.Errorf("%s: can't be undone (%q)", tc.name, last.NoRevert)
			continue
		}
		after := desired(objects[len(objects)-1])
		var expect, patch map[string]any
		if err := json.Unmarshal(last.Undo.Expect, &expect); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(last.Undo.Patch, &patch); err != nil {
			t.Fatal(err)
		}
		var differ []string
		if mismatches(expect, after, patch, "", &differ); len(differ) > 0 {
			t.Errorf("%s: expects %s, which the object after the fold doesn't hold at %v", tc.name, last.Undo.Expect, differ)
		}
		now, _ := json.Marshal(after)
		undone, err := jsonpatch.MergePatch(now, last.Undo.Patch)
		if err != nil {
			t.Fatal(err)
		}
		want, _ := json.Marshal(desired(objects[0]))
		if !jsonpatch.Equal(undone, want) {
			t.Errorf("%s: undone with %s, it is %s, want %s", tc.name, last.Undo.Patch, undone, want)
		}
	}
}

// After a restart, a controller's next update folds into its change still
// open, and a field manager in the middle of a burst stays in it.
func TestARestartKeepsOpenFoldsAndBursts(t *testing.T) {
	now := time.Now()
	old := timeNow
	timeNow = func() time.Time { return now }
	t.Cleanup(func() { timeNow = old })
	l := NewLog(1000)
	for n := range 5 {
		l.Add(update(now.Add(time.Duration(n-6)*time.Minute), "uid-x", "ConfigMap", "x", "python-requests", FieldChange{Path: "data.k", Old: fmt.Sprint(n), New: fmt.Sprint(n + 1)}))
	}
	for i := range burstObjects + 50 {
		l.Add(update(now.Add(-30*time.Second+time.Duration(i)*100*time.Millisecond), fmt.Sprintf("uid-b-%d", i), "ConfigMap", fmt.Sprintf("b-%d", i), "acme-sync", FieldChange{Path: "data.k", Old: "0", New: "1"}))
	}
	saved := slices.Concat(l.people.live(), l.auto.live())
	slices.SortStableFunc(saved, func(a, b Change) int { return a.Time.Compare(b.Time) })
	l2 := NewLogFrom(1000, saved, nil)
	open := l.Add(update(now, "uid-x", "ConfigMap", "x", "python-requests", FieldChange{Path: "data.k", Old: "5", New: "6"}))
	reopened := l2.Add(update(now, "uid-x", "ConfigMap", "x", "python-requests", FieldChange{Path: "data.k", Old: "5", New: "6"}))
	if reopened.ID != open.ID || reopened.Count != open.Count {
		t.Fatalf("after a restart %+v, without %+v", reopened, open)
	}
	if c := l2.Add(update(now.Add(time.Second), "uid-b-new", "ConfigMap", "b-new", "acme-sync", FieldChange{Path: "data.k", Old: "0", New: "1"})); !c.Automatic {
		t.Fatalf("the burst's next after a restart: %+v", c)
	}
}
