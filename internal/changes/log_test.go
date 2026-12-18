// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"fmt"
	"testing"
	"time"
)

func TestLogKeepsTheNewestAndFilters(t *testing.T) {
	l := NewLog(3)
	t0 := time.Date(2026, 10, 3, 12, 0, 0, 0, time.UTC)
	for i := range 5 {
		l.Add(Change{Time: t0.Add(time.Duration(i) * time.Minute), Resource: "deployments", Namespace: fmt.Sprintf("ns%d", i%2), Name: fmt.Sprintf("d%d", i), Action: "updated"})
	}
	got, total := l.Query(Filter{}, 10)
	if total != 3 || len(got) != 3 || got[0].Name != "d4" || got[2].Name != "d2" || got[0].ID != 5 {
		t.Fatalf("newest first, oldest dropped: got %+v (total %d)", got, total)
	}
	if got, _ := l.Query(Filter{Namespace: "ns0"}, 10); len(got) != 2 || got[0].Name != "d4" {
		t.Fatalf("namespace filter: %+v", got)
	}
	if got, total := l.Query(Filter{After: t0.Add(3 * time.Minute)}, 10); total != 1 || got[0].Name != "d4" {
		t.Fatalf("after filter: %+v", got)
	}
	if got, total := l.Query(Filter{}, 1); len(got) != 1 || total != 3 {
		t.Fatalf("limit: %d of %d", len(got), total)
	}
}

func TestLogHidesAutomaticAndDisallowed(t *testing.T) {
	l := NewLog(10)
	l.Add(Change{Name: "scaled", Automatic: true})
	l.Add(Change{Name: "secret-thing", Namespace: "private"})
	l.Add(Change{Name: "mine", Namespace: "shop"})
	allow := func(c Change) bool { return c.Namespace != "private" }
	if got, _ := l.Query(Filter{Allow: allow}, 10); len(got) != 1 || got[0].Name != "mine" {
		t.Fatalf("got %+v", got)
	}
	if got, _ := l.Query(Filter{Allow: allow, Automatic: true}, 10); len(got) != 2 {
		t.Fatalf("with automatic: %+v", got)
	}
}

// A change saved before Diff left out an empty map given fields still has
// it ("resources" removed, its limit set). The log loaded from the store
// drops it, so the change reads as what it did and its twin, read from the
// cluster's records again, matches it.
func TestLogFromTheStoreDropsStandIns(t *testing.T) {
	t0 := time.Date(2026, 10, 3, 12, 0, 0, 0, time.UTC)
	limit := FieldChange{Path: "spec.template.spec.containers[app].resources.limits.memory", New: "64Mi"}
	// A StatefulSet's update the recorder saw: no revision to match it on.
	saved := Change{
		ID: 1, Time: t0, Action: "updated", Group: "apps", Resource: "statefulsets", Kind: "StatefulSet", Namespace: "shop", Name: "db", UID: "uid-db",
		Fields: []FieldChange{{Path: "spec.template.spec.containers[app].resources", Old: "{}"}, limit},
	}
	hidden := Change{ID: 2, Time: t0, Action: "updated", Resource: "secrets", Kind: "Secret", Namespace: "shop", Name: "s", Fields: []FieldChange{{Path: "data.a"}, {Path: "data.a.b"}}}
	l := NewLogFrom(10, []Change{saved, hidden}, nil)
	read := saved
	read.ID, read.Source, read.Revision, read.Time = 0, SourceControllerRevisions, 2, t0.Add(-time.Second)
	read.Fields = []FieldChange{limit}
	if added := l.Seed([]Change{read}); len(added) != 0 {
		t.Errorf("the rollout read again is the one saved: %+v", added)
	}
	got, _ := l.Query(Filter{}, 10)
	if len(got) != 2 || got[1].ID != 1 || len(got[1].Fields) != 1 || got[1].Fields[0] != limit {
		t.Fatalf("got %+v", got)
	}
	if len(got[0].Fields) != 2 {
		t.Errorf("values not kept stand for nothing: %+v", got[0].Fields)
	}
	if saved.Fields[0].Old != "{}" {
		t.Error("the changes given are left as they were")
	}
}

// The store keeps changes by time, and those with the same time by their
// IDs as text, so 10 comes before 9. A Deployment read from the cluster's
// records as made and changed in one second stays made first.
func TestLogFromTheStoreKeepsTheOrderOfChangesInOneSecond(t *testing.T) {
	t0 := time.Date(2026, 10, 3, 12, 0, 0, 0, time.UTC)
	created := Change{ID: 9, Time: t0, Action: "created", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "web", Source: SourceMetadata}
	updated := Change{ID: 10, Time: t0, Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "web", Source: SourceReplicaSets, Revision: 2}
	l := NewLogFrom(10, []Change{updated, created}, nil)
	if got, _ := l.Query(Filter{}, 10); len(got) != 2 || got[0].ID != 10 || got[1].ID != 9 {
		t.Fatalf("newest first: %+v", got)
	}
}

// A delete through KubeGlass, from its audit record, is one change with
// the delete the recorder sees, whichever comes first, and keeps who made it.
func TestAuditedDeleteAndTheRecordersAreOne(t *testing.T) {
	t.Parallel()
	at := time.Date(2026, 10, 11, 9, 0, 0, 0, time.UTC)
	audited := Change{Time: at, Action: "deleted", Resource: "configmaps", Kind: "ConfigMap", Namespace: "shop", Name: "cfg", User: "alice", Manager: "kubeglass", Source: SourceAudit}
	seen := Change{Time: at.Add(2 * time.Second), Action: "deleted", Resource: "configmaps", Kind: "ConfigMap", Namespace: "shop", Name: "cfg", UID: "u1", Revertible: true, Undo: &Undo{}}

	// Audit record first: the recorder's change takes its place and keeps the user.
	l := NewLog(10)
	l.Seed([]Change{audited})
	l.Add(seen)
	got, _ := l.Query(Filter{}, 10)
	if len(got) != 1 || got[0].Source != "" || got[0].UID != "u1" || !got[0].Revertible || got[0].User != "alice" {
		t.Fatalf("audit then recorder = %+v, want the recorder's change by alice", got)
	}

	// The recorder first: the audit record says who.
	l = NewLog(10)
	l.Add(seen)
	if added := l.Seed([]Change{audited}); len(added) != 0 {
		t.Errorf("added %+v, want nothing new", added)
	}
	got, _ = l.Query(Filter{}, 10)
	if len(got) != 1 || got[0].UID != "u1" || got[0].User != "alice" {
		t.Fatalf("recorder then audit = %+v, want the recorder's change by alice", got)
	}

	// From the store, the two are one again.
	audited.ID, seen.ID = 1, 2
	seen.User = ""
	l = NewLogFrom(10, []Change{audited, seen}, nil)
	got, _ = l.Query(Filter{}, 10)
	if len(got) != 1 || got[0].UID != "u1" || got[0].User != "alice" {
		t.Fatalf("from the store = %+v, want one change by alice", got)
	}
}

// An object with finalizers goes minutes after KubeGlass asked for its
// delete; the recorder's delete is still the one KubeGlass made. One the
// recorder saw before the audited delete is another delete.
func TestAuditedDeleteAndALateGoingAreOne(t *testing.T) {
	t.Parallel()
	at := time.Date(2026, 10, 11, 9, 0, 0, 0, time.UTC)
	audited := Change{Time: at, Action: "deleted", Resource: "services", Kind: "Service", Namespace: "shop", Name: "lb", User: "alice", Source: SourceAudit}
	gone := Change{Time: at.Add(4 * time.Minute), Action: "deleted", Resource: "services", Kind: "Service", Namespace: "shop", Name: "lb", UID: "u1"}
	l := NewLog(10)
	l.Seed([]Change{audited})
	l.Add(gone)
	if got, total := l.Query(Filter{}, 10); total != 1 || got[0].User != "alice" || got[0].UID != "u1" {
		t.Fatalf("got %d: %+v, want the recorder's delete by alice", total, got)
	}

	earlier := gone
	earlier.Time = at.Add(-4 * time.Minute)
	l = NewLog(10)
	l.Seed([]Change{audited})
	l.Add(earlier)
	if _, total := l.Query(Filter{}, 10); total != 2 {
		t.Errorf("got %d changes, want a delete before the audited one kept apart", total)
	}
}

// A Helm rollback the log stored before it knew rollbacks, as an upgrade,
// is a rollback once the release's records are read again.
func TestARollbackReadAgainIsARollback(t *testing.T) {
	t.Parallel()
	at := time.Date(2026, 10, 11, 9, 0, 0, 0, time.UTC)
	stored := Change{ID: 1, Time: at, Action: "updated", Group: "helm.sh", Resource: "releases", Kind: "HelmRelease", Namespace: "shop", Name: "web", Manager: "helm", Source: SourceHelm, Revision: 3, NoRevert: NoRevertHelm}
	l := NewLogFrom(10, []Change{stored}, nil)
	read := stored
	read.ID, read.Cause, read.RollbackTo = 0, "Rollback to 1", 1
	l.Seed([]Change{read})
	got, _ := l.Query(Filter{}, 10)
	if len(got) != 1 || got[0].RollbackTo != 1 || got[0].Cause != "Rollback to 1" {
		t.Fatalf("got %+v, want one change that rolled back to revision 1", got)
	}
}

// A pod deleted through KubeGlass isn't watched by the recorder; its
// audit record is the change. Another object's delete, or one long
// after, is another change.
func TestAuditedDeletesOfOtherObjectsStayApart(t *testing.T) {
	t.Parallel()
	at := time.Date(2026, 10, 11, 9, 0, 0, 0, time.UTC)
	pod := func(name string, after time.Duration) Change {
		return Change{Time: at.Add(after), Action: "deleted", Resource: "pods", Kind: "Pod", Namespace: "shop", Name: name, User: "alice", Source: SourceAudit}
	}
	l := NewLog(10)
	l.Seed([]Change{pod("web-1", 0), pod("web-2", 0), pod("web-1", 2*time.Minute)})
	if got, total := l.Query(Filter{Resource: "pods"}, 10); total != 3 || got[0].User != "alice" {
		t.Errorf("got %d: %+v, want three deletes by alice", total, got)
	}
}
