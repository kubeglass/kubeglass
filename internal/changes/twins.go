// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"slices"
	"strings"
	"time"
)

// A change can be in the log twice: seen by the recorder and read from
// the cluster's records, or read from the records on two starts. These
// tell such twins apart from two changes, so each is listed once.

const (
	// twinWindow is how far apart two times for one change can be when
	// nothing else says they are one: the recorder notes when it saw a
	// change by KubeGlass's clock, the records when it was made by the
	// cluster's.
	twinWindow = time.Minute
	// contentWindow bounds a match on what changed alone: a laptop that
	// slept sees the rollouts made meanwhile when it wakes, hours later.
	contentWindow = 7 * 24 * time.Hour
	// deleteWindow is how long after KubeGlass asked for a delete the
	// object may still be there for the recorder to see go: finalizers, a
	// cloud load balancer's, or foreground deletion of what it owns.
	deleteWindow = 10 * time.Minute
)

// sameObject reports whether a and b are the same action on one object.
func sameObject(a, b Change) bool {
	return a.Group == b.Group && a.Resource == b.Resource && a.Namespace == b.Namespace && a.Name == b.Name &&
		a.Action == b.Action && (a.UID == "" || b.UID == "" || a.UID == b.UID)
}

// templatePairs are the pod template fields c set, as path and new value,
// or nil when it set none.
func templatePairs(c Change) []string {
	var out []string
	for _, f := range c.Fields {
		if strings.HasPrefix(f.Path, "spec.template.") {
			out = append(out, f.Path+"\x00"+f.New)
		}
	}
	slices.Sort(out)
	return out
}

// twins reports whether a and b, one of them or both read from the
// cluster's records, tell of the same change.
//
// Two reads of the records match on the revision, or the time the records
// give. A seen change and a read one match on the revision when both have
// it (the recorder learns a rollout's from the Deployment); otherwise a
// rollout matches on the pod template fields it set, a write on when the
// records say it was written, and anything else on about the same time.
func twins(a, b Change) bool {
	if !sameObject(a, b) {
		return false
	}
	// KubeGlass's audit record tells of a change as it was made, by
	// KubeGlass's clock, as the recorder does: it is matched as a seen one.
	if a.Source == SourceAudit || b.Source == SourceAudit {
		audited, other := a, b
		if b.Source == SourceAudit {
			audited, other = b, a
		}
		// The object goes after the delete was asked for, sometimes minutes after.
		if other.Source != SourceAudit && a.Action == "deleted" && other.Time.After(audited.Time) {
			return other.Time.Sub(audited.Time) <= deleteWindow
		}
		return a.Time.Sub(b.Time).Abs() <= twinWindow
	}
	if a.Source != "" && b.Source != "" {
		if a.Revision != b.Revision {
			return false
		}
		// A revision's time can be worked out differently from one read
		// to the next (see revisionTimes); the object and revision say it all.
		if a.Revision != 0 && a.UID != "" && a.UID == b.UID {
			return true
		}
		return a.Time.Equal(b.Time)
	}
	seen, read := a, b
	if a.Source != "" {
		seen, read = b, a
	}
	gap := seen.Time.Sub(read.Time).Abs()
	if seen.Revision != 0 && read.Revision != 0 {
		return seen.Revision == read.Revision
	}
	if read.Revision != 0 && seen.Action == "updated" {
		// A rollout: the update to the workload's pod template.
		sp := templatePairs(seen)
		if len(sp) == 0 {
			return false
		}
		if !seen.Truncated && !read.Truncated && !read.FieldsUnknown {
			return slices.Equal(sp, templatePairs(read)) && gap <= contentWindow
		}
		return gap <= twinWindow
	}
	if !seen.Written.IsZero() && seen.Written.Truncate(time.Second).Equal(read.Time.Truncate(time.Second)) {
		return gap <= contentWindow
	}
	return gap <= twinWindow
}

// twinsIn is twins for a and b in list, or about to be. A rollout the
// recorder saw that sets what one read from the records set, with another
// rollout of the object between them, is a rollback to that template
// (kubectl rollout undo), not the same rollout.
func twinsIn(list []Change, a, b Change) bool {
	if !twins(a, b) {
		return false
	}
	seen, read := a, b
	if a.Source != "" {
		seen, read = b, a
	}
	if seen.Source != "" || (seen.Revision != 0 && read.Revision != 0) || len(templatePairs(seen)) == 0 {
		return true
	}
	for _, e := range list {
		if e.ID != seen.ID && e.ID != read.ID && sameObject(e, seen) && len(templatePairs(e)) > 0 &&
			e.Time.After(read.Time) && e.Time.Before(seen.Time) {
			return false
		}
	}
	return true
}

// twinLocked is the index in the log's people ring of the change that c
// tells of again, the closest in time when several could be, or -1.
func (l *Log) twinLocked(c Change) int {
	best := -1
	var gap time.Duration
	p := &l.people
	for i := p.head; i < len(p.list); i++ {
		if e := p.list[i]; twinsIn(p.live(), e, c) {
			if d := e.Time.Sub(c.Time).Abs(); best < 0 || d < gap {
				best, gap = i, d
			}
		}
	}
	return best
}

// dropTwinLocked removes the change read from the cluster's records that
// tells of c, a change the recorder saw, the closest in time, and returns it.
func (l *Log) dropTwinLocked(c Change) (Change, bool) {
	best := -1
	var gap time.Duration
	p := &l.people
	for i := len(p.list) - 1; i >= p.head; i-- {
		e := p.list[i]
		if e.Time.Before(c.Time.Add(-contentWindow)) {
			break
		}
		if e.Source != "" && twinsIn(p.live(), e, c) {
			if d := e.Time.Sub(c.Time).Abs(); best < 0 || d < gap {
				best, gap = i, d
			}
		}
	}
	if best < 0 {
		return Change{}, false
	}
	dropped := p.list[best]
	l.undoBytes -= dropped.Undo.size()
	p.list = slices.Delete(p.list, best, best+1)
	return dropped, true
}
