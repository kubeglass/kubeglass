// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"cmp"
	"slices"
	"sync"
	"time"
)

// Change is one change to an object: one the recorder saw, or one the
// cluster's own records tell of (Source).
type Change struct {
	ID       uint64    `json:"id"`
	Time     time.Time `json:"time"`
	Action   string    `json:"action"` // "created", "updated" or "deleted"
	Group    string    `json:"group,omitempty"`
	Resource string    `json:"resource"` // plural, as in the API: "deployments"
	Kind     string    `json:"kind"`
	// Namespace is empty for cluster-scoped objects.
	Namespace string `json:"namespace,omitempty"`
	Name      string `json:"name"`
	// UID is the object's, when known; it tells apart two objects that had
	// the same name one after the other.
	UID string `json:"uid,omitempty"`
	// Manager is the field manager that made the change, such as
	// "kubectl-edit", "helm" or "kube-controller-manager".
	Manager string `json:"manager,omitempty"`
	// User is who made the change through KubeGlass, from its audit log,
	// when it was made that way.
	User string `json:"user,omitempty"`
	// Fields is what an update changed; empty for created and deleted.
	Fields []FieldChange `json:"fields,omitempty"`
	// Truncated is set when more fields changed than Fields holds.
	Truncated bool `json:"truncated,omitempty"`
	// FieldsUnknown is set on an update whose fields aren't known: the
	// cluster keeps when an object was last written and by which manager,
	// not what it held before.
	FieldsUnknown bool `json:"fieldsUnknown,omitempty"`
	// Automatic marks changes a controller made on its own, such as an
	// autoscaler setting replicas, and a controller's repeated updates to
	// one object (coalesce.go).
	Automatic bool `json:"automatic,omitempty"`
	// Count, on an automatic change, is how many updates by its field
	// manager it stands for, when more than one: those to the object in
	// the coalesceWindow from Time, the last of them at Until. Fields are
	// what they changed, from before the first to after the last.
	Count int       `json:"count,omitempty"`
	Until time.Time `json:"until,omitzero"`
	// Source is where a change KubeGlass didn't see happen was read from:
	// SourceReplicaSets, SourceControllerRevisions, SourceHelm or
	// SourceMetadata; or SourceAudit for one made through KubeGlass that
	// the recorder doesn't watch for. It is empty for the changes the
	// recorder saw.
	Source string `json:"source,omitempty"`
	// Revision is the workload's or Helm release's revision the change made.
	Revision int64 `json:"revision,omitempty"`
	// RollbackTo is the revision a Helm rollback went back to, from the
	// release's description ("Rollback to 1").
	RollbackTo int64 `json:"rollbackTo,omitempty"`
	// Release is the Helm release a deleted object was part of, from
	// Helm's annotation: an uninstall deletes them.
	Release string `json:"release,omitempty"`
	// TimeEstimated is set when Time is worked out rather than recorded:
	// a rollback brought back an older ReplicaSet or ControllerRevision,
	// and the time is when the template or the revision before was last
	// written.
	TimeEstimated bool `json:"timeEstimated,omitempty"`
	// Written is when the cluster's records say the change was written,
	// to the second: the creation time, or the time of the field
	// manager's entry. The recorder notes it besides when it saw the change.
	Written time.Time `json:"written,omitzero"`
	// Cause is what the cluster says about why: a revision's
	// kubernetes.io/change-cause, or Helm's description of a rollback or a
	// failed release.
	Cause string `json:"cause,omitempty"`
	// Revertible is set when KubeGlass can undo the change (see Revert);
	// NoRevert, when it can't, says why (NoRevertSecret and the like).
	Revertible bool   `json:"revertible,omitempty"`
	NoRevert   string `json:"noRevert,omitempty"`
	// Reverted is set once the change was undone through KubeGlass.
	Reverted bool `json:"reverted,omitempty"`
	// Undo is what it takes to undo the change. It holds ConfigMap values
	// and whole objects, so it is saved but never sent to the browser.
	Undo *Undo `json:"-"`
}

// Where the changes KubeGlass didn't see happen come from, in Change.Source.
const (
	// SourceReplicaSets: a Deployment's ReplicaSets, one per revision.
	SourceReplicaSets = "replicasets"
	// SourceControllerRevisions: a StatefulSet's or DaemonSet's
	// ControllerRevisions, one per revision.
	SourceControllerRevisions = "controllerrevisions"
	// SourceHelm: Helm's release records, one per revision.
	SourceHelm = "helm"
	// SourceMetadata: an object's creation time and managed fields.
	SourceMetadata = "metadata"
	// SourceAudit: KubeGlass's own audit record of a change made through
	// it, such as a pod deleted, which the recorder doesn't watch for.
	SourceAudit = "audit"
)

// Log keeps the latest changes for one cluster, oldest first by time,
// dropping the oldest when full. Automatic changes have room of their
// own, a fifth of the log's, so however many a controller makes, they
// never push out the changes people made. It is safe for concurrent use.
type Log struct {
	mu sync.RWMutex
	// people are the changes people and tools made, with those read from
	// the cluster's records; auto the automatic ones.
	people ring
	auto   ring
	next   uint64
	// undoBytes is the size of the undos the log holds, at most undoBudget.
	// Only people's changes have undos.
	undoBytes int
	// writes are the latest updates by field managers that aren't
	// people's tools, bursts their passes over many objects, and held how
	// many changes each has in the people ring: to tell their changes from
	// people's and fold them together (coalesce.go).
	writes writes
	bursts map[string]*burst
	held   map[string]int
	// heldTotal is the sum of held.
	heldTotal int
	// onAdd, when set, is called with each new change, outside the lock,
	// and onUpdate with each change SetUser, MarkReverted or Seed changed.
	// onSeed, when set, is called instead with all Seed added and changed
	// at once, so they can be saved together.
	onAdd    func(Change)
	onUpdate func(Change)
	onSeed   func(added, updated []Change)
	// unrecorded are the kinds the recorder records no changes to, since
	// it may list them in no namespace it looked at, and partlyRecorded
	// those it records in some namespaces only; unrecorded is nil until it
	// has looked.
	unrecorded     []string
	partlyRecorded []Partly
	// history says whether the cluster's own records were read into the log.
	history HistoryState
}

// Whether the cluster's own records were read into a log, in
// HistoryState.State; empty when nothing reads them.
const (
	HistoryReading = "reading"
	HistoryDone    = "done"
)

// HistoryState says whether the cluster's own records were read into a
// log, which of them couldn't be (resources such as "replicasets" or
// "helmreleases": the identity may not list them, or the cluster didn't
// answer in time), and which were read in some namespaces only, those
// the identity may list them in.
type HistoryState struct {
	State      string   `json:"state,omitempty"`
	Unread     []string `json:"unread,omitempty"`
	PartlyRead []Partly `json:"partlyRead,omitempty"`
}

// In is what s says of namespace ("" for the whole cluster): the records
// not read there are unread, and of those read in some namespaces only,
// it names the namespaces left out as PartlyIn does.
func (s HistoryState) In(namespace string) HistoryState {
	s.Unread = MissingIn(s.Unread, s.PartlyRead, namespace)
	s.PartlyRead = PartlyIn(s.PartlyRead, namespace)
	return s
}

// SetHistory notes whether the cluster's own records were read into the
// log, which couldn't be, and which were read in some namespaces only
// (see HistoryState).
func (l *Log) SetHistory(state string, unread []string, partly []Partly) {
	l.mu.Lock()
	defer l.mu.Unlock()
	u := slices.Clone(unread)
	slices.Sort(u)
	l.history = HistoryState{State: state, Unread: u, PartlyRead: clonePartly(partly)}
}

// History says whether the cluster's own records were read into the log.
func (l *Log) History() HistoryState {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return HistoryState{State: l.history.State, Unread: slices.Clone(l.history.Unread), PartlyRead: clonePartly(l.history.PartlyRead)}
}

func clonePartly(list []Partly) []Partly {
	if list == nil {
		return nil
	}
	out := slices.Clone(list)
	for i, p := range out {
		out[i].Namespaces, out[i].LeftOut = slices.Clone(p.Namespaces), slices.Clone(p.LeftOut)
	}
	return out
}

// undoBudget bounds the undos one log keeps; the oldest go first.
var undoBudget = 16 << 20

// ring holds changes oldest first by time, up to its capacity, dropping
// the oldest when full.
type ring struct {
	// list[head:] are the changes, oldest first. Dropping the oldest moves
	// head; the slice is compacted once head is far along.
	list     []Change
	head     int
	capacity int
	// dropped is when the newest change dropped to make room happened: the
	// ring holds every change after it.
	dropped time.Time
}

func (r *ring) live() []Change { return r.list[r.head:] }

// full reports whether c would be dropped as soon as it is added: the
// ring is full and c is older than all it holds.
func (r *ring) full(c Change) bool {
	live := r.live()
	return len(live) >= r.capacity && (len(live) == 0 || c.Time.Before(live[0].Time))
}

// insert puts c after the changes no newer than it, and returns where
// among them, 0 for the oldest.
func (r *ring) insert(c Change) int {
	live := r.live()
	i := len(live)
	for i > 0 && live[i-1].Time.After(c.Time) {
		i--
	}
	r.list = slices.Insert(r.list, r.head+i, c)
	return i
}

// trim drops the oldest changes past the capacity, telling drop of each,
// and returns how many and the size of the undos they held.
func (r *ring) trim(drop func(Change)) (dropped, undoBytes int) {
	for len(r.list)-r.head > r.capacity {
		c := r.list[r.head]
		drop(c)
		undoBytes += c.Undo.size()
		if end := c.End(); end.After(r.dropped) {
			r.dropped = end
		}
		r.list[r.head] = Change{}
		r.head++
		dropped++
	}
	if r.head > 0 && r.head >= r.capacity/2 {
		n := copy(r.list, r.list[r.head:])
		clear(r.list[n:])
		r.list = r.list[:n]
		r.head = 0
	}
	return dropped, undoBytes
}

// find is the index in r.list of the change with id, or -1.
func (r *ring) find(id uint64) int {
	for i := len(r.list) - 1; i >= r.head; i-- {
		if r.list[i].ID == id {
			return i
		}
	}
	return -1
}

// End is when c happened: for one that stands for several updates, when
// the last of them did.
func (c Change) End() time.Time {
	if c.Until.After(c.Time) {
		return c.Until
	}
	return c.Time
}

// NewLog returns a log that keeps up to capacity changes people and tools
// made, and autoCapacity(capacity) automatic ones.
func NewLog(capacity int) *Log {
	auto := autoCapacity(capacity)
	return &Log{
		people: ring{list: make([]Change, 0, capacity), capacity: capacity},
		auto:   ring{list: make([]Change, 0, auto), capacity: auto},
	}
}

// autoCapacity is how many automatic changes a log of capacity keeps: a
// fifth as many.
func autoCapacity(capacity int) int { return max(capacity/5, 1) }

// ringFor is the ring c goes in.
func (l *Log) ringFor(c Change) *ring {
	if c.Automatic {
		return &l.auto
	}
	return &l.people
}

// Dropped says when the newest change of each kind that was dropped to
// make room happened: one the log dropped, one the store left out when
// the log was loaded from it, or one it deleted to keep within its size
// (NoteDropped). The log holds every change of that kind after it. A zero
// time means none was dropped.
type Dropped struct {
	People    time.Time
	Automatic time.Time
}

// Dropped says when the newest change of each kind dropped happened.
func (l *Log) Dropped() Dropped {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return Dropped{People: l.people.dropped, Automatic: l.auto.dropped}
}

// NoteDropped notes changes dropped before the log got its changes, such
// as those the store left out when the log was loaded from it.
func (l *Log) NoteDropped(d Dropped) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if d.People.After(l.people.dropped) {
		l.people.dropped = d.People
	}
	if d.Automatic.After(l.auto.dropped) {
		l.auto.dropped = d.Automatic
	}
}

// SetRecorded notes the kinds (resources, such as "deployments") the
// recorder records no changes to, since it may list them in none of the
// namespaces it looked at, and those it records in some namespaces only,
// since it may not list them in every namespace.
func (l *Log) SetRecorded(unrecorded []string, partly []Partly) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.unrecorded = append([]string{}, unrecorded...)
	l.partlyRecorded = clonePartly(partly)
}

// Unrecorded returns the kinds SetRecorded noted are recorded nowhere: nil
// before the recorder looked, empty when it records every kind somewhere.
func (l *Log) Unrecorded() []string {
	l.mu.RLock()
	defer l.mu.RUnlock()
	if l.unrecorded == nil {
		return nil
	}
	return append([]string{}, l.unrecorded...)
}

// PartlyRecorded returns the kinds SetRecorded noted are recorded in some
// namespaces only.
func (l *Log) PartlyRecorded() []Partly {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return clonePartly(l.partlyRecorded)
}

// NewLogFrom returns a log holding earlier changes, oldest first, that
// calls onAdd with each one added after. A change read from the cluster's
// records that the recorder saw too, or that was read twice, is left out,
// and so are the fields of a change saved earlier that stand for others
// (withoutStandIns).
func NewLogFrom(capacity int, earlier []Change, onAdd func(Change)) *Log {
	l := NewLog(capacity)
	earlier = l.keepLatest(earlier)
	for i := range earlier {
		earlier[i].Fields = withoutStandIns(earlier[i].Fields)
	}
	key := func(c Change) string { return c.Group + "/" + c.Resource + "/" + c.Namespace + "/" + c.Name }
	recorded := map[string][]Change{}
	for _, c := range earlier {
		if c.Source == "" {
			recorded[key(c)] = append(recorded[key(c)], c)
		}
	}
	seeded := map[string][]Change{}
	kept := make([]Change, 0, len(earlier))
	// Who made the changes kept, from the audit records of them left out.
	userOf := map[uint64]string{}
	for _, c := range earlier {
		l.next = max(l.next, c.ID)
		if c.Source != "" {
			k := key(c)
			isTwin := func(e Change) bool { return twinsIn(earlier, e, c) }
			twin, found := Change{}, false
			if i := slices.IndexFunc(recorded[k], isTwin); i >= 0 {
				twin, found = recorded[k][i], true
			} else if i := slices.IndexFunc(seeded[k], isTwin); i >= 0 {
				twin, found = seeded[k][i], true
			}
			if found {
				if c.User != "" && userOf[twin.ID] == "" {
					userOf[twin.ID] = c.User
				}
				continue
			}
			seeded[k] = append(seeded[k], c)
		}
		kept = append(kept, c)
	}
	for i := range kept {
		if e := &kept[i]; e.User == "" {
			e.User = userOf[e.ID]
		}
	}
	// Changes with the same time are in the order the log gave them IDs,
	// which the store's keys, IDs as text, don't keep past 9.
	slices.SortStableFunc(kept, func(a, b Change) int { return cmp.Or(a.Time.Compare(b.Time), cmp.Compare(a.ID, b.ID)) })
	now := timeNow()
	for _, c := range kept {
		r := l.ringFor(c)
		r.list = append(r.list, c)
		l.undoBytes += c.Undo.size()
		if r == &l.people {
			l.holdLocked(c, 1)
		}
		l.rememberLocked(c, now)
	}
	l.trimUndosLocked()
	l.onAdd = onAdd
	return l
}

// keepLatest is a clone of list, oldest first, without the changes of
// each kind older than the newest that fit its ring; it notes when the
// newest it leaves out happened.
func (l *Log) keepLatest(list []Change) []Change {
	people, auto := 0, 0
	out := make([]Change, 0, min(len(list), l.people.capacity+l.auto.capacity))
	for i := len(list) - 1; i >= 0; i-- {
		c := list[i]
		r, n := &l.people, &people
		if c.Automatic {
			r, n = &l.auto, &auto
		}
		if *n >= r.capacity {
			if end := c.End(); end.After(r.dropped) {
				r.dropped = end
			}
			continue
		}
		*n++
		out = append(out, c)
	}
	slices.Reverse(out)
	return out
}

// Add records c, giving it the next ID, and returns it. A change from the
// cluster's records that tells of the same change as c gives way to it. A
// controller's update to an object it updated within the last
// coalesceWindow is folded into the change that stands for those, which
// it returns (coalesce.go).
func (l *Log) Add(c Change) Change {
	l.mu.Lock()
	c, superseded := l.classifyLocked(c)
	if merged, ok := l.coalesceLocked(c); ok {
		onUpdate := l.onUpdate
		l.mu.Unlock()
		if onUpdate != nil {
			for _, s := range append(superseded, merged) {
				onUpdate(s)
			}
		}
		return merged
	}
	l.next++
	c.ID = l.next
	l.openLocked(c)
	if c.Source == "" {
		if seeded, ok := l.dropTwinLocked(c); ok {
			if c.Revision == 0 {
				c.Revision = seeded.Revision
			}
			// KubeGlass's audit record said who, before the recorder saw it.
			if c.User == "" {
				c.User = seeded.User
			}
		}
		superseded = append(superseded, l.supersedeLocked(c)...)
	}
	r := l.ringFor(c)
	at := l.insertLocked(r, c)
	dropped := l.trimLocked(r)
	onAdd, onUpdate := l.onAdd, l.onUpdate
	l.mu.Unlock()
	if onUpdate != nil {
		for _, s := range superseded {
			onUpdate(s)
		}
	}
	// A change older than all a full log holds goes at once.
	if onAdd != nil && at >= dropped {
		onAdd(c)
	}
	return c
}

// supersedeLocked marks the revisions read from the cluster's records
// that c, a rollout the recorder saw, comes after: going back to the
// revision before one of them would undo c too. It returns those it marked.
func (l *Log) supersedeLocked(c Change) []Change {
	if c.UID == "" || len(templatePairs(c)) == 0 {
		return nil
	}
	var out []Change
	p := &l.people
	for i := p.head; i < len(p.list); i++ {
		if e := &p.list[i]; e.UID == c.UID && e.Source != "" && e.Revision != 0 && e.Revertible && e.Time.Before(c.Time) {
			l.undoBytes -= e.Undo.size()
			e.Undo, e.Revertible, e.NoRevert = nil, false, NoRevertSuperseded
			out = append(out, *e)
		}
	}
	return out
}

// Seed adds the changes in list, read from the cluster's own records,
// that the log doesn't hold yet, each in its place by time, and returns
// those it added. Changes older than all the log holds are left out when
// it is full. A change it holds already from an earlier read is brought up
// to date, since a later revision can make it one that can't be undone;
// one the recorder saw gets the revision it made.
func (l *Log) Seed(list []Change) []Change {
	l.mu.Lock()
	var added, updated []Change
	p := &l.people
	for _, c := range list {
		if i := l.twinLocked(c); i >= 0 {
			if e := &p.list[i]; refresh(e, c) {
				if e.Source != "" {
					l.undoBytes += c.Undo.size() - e.Undo.size()
					e.Undo = c.Undo
				}
				updated = append(updated, *e)
			}
			continue
		}
		if p.full(c) {
			continue
		}
		l.next++
		c.ID = l.next
		l.insertLocked(p, c)
		added = append(added, c)
	}
	l.trimLocked(p)
	added = l.keptLocked(added)
	onAdd, onUpdate, onSeed := l.onAdd, l.onUpdate, l.onSeed
	l.mu.Unlock()
	if onSeed != nil {
		if len(added) > 0 || len(updated) > 0 {
			onSeed(added, updated)
		}
		return added
	}
	for _, c := range updated {
		if onUpdate != nil {
			onUpdate(c)
		}
	}
	for _, c := range added {
		if onAdd != nil {
			onAdd(c)
		}
	}
	return added
}

// keptLocked are the changes of list the log still holds: one older than
// all it holds when full goes as soon as it is added.
func (l *Log) keptLocked(list []Change) []Change {
	if len(list) == 0 {
		return list
	}
	held := make(map[uint64]bool, len(list))
	for _, c := range l.people.live() {
		held[c.ID] = true
	}
	return slices.DeleteFunc(list, func(c Change) bool { return !held[c.ID] })
}

// refresh brings e, a change the log holds, up to date with c, the same
// change read again from the cluster's records (a failed Helm upgrade is
// marked failed after it began), and reports whether it changed anything.
func refresh(e *Change, c Change) bool {
	if c.Source == SourceAudit {
		// KubeGlass's audit record of a change the log has: it says who.
		if e.User != "" || c.User == "" {
			return false
		}
		e.User = c.User
		return true
	}
	if e.Source == "" {
		if e.Revision != 0 || c.Revision == 0 {
			return false
		}
		e.Revision = c.Revision
		return true
	}
	changed := e.Cause != c.Cause || e.RollbackTo != c.RollbackTo
	e.Cause = c.Cause
	// A Helm rollback stored before rollbacks were told apart reads as one now.
	e.RollbackTo = c.RollbackTo
	if !e.Reverted && (e.Revertible != c.Revertible || e.NoRevert != c.NoRevert) {
		e.Revertible, e.NoRevert = c.Revertible, c.NoRevert
		changed = true
	}
	return changed
}

// insertLocked puts c in r after the changes no newer than it, and returns
// where among them, 0 for the oldest.
func (l *Log) insertLocked(r *ring, c Change) int {
	l.undoBytes += c.Undo.size()
	if r == &l.people {
		l.holdLocked(c, 1)
	}
	return r.insert(c)
}

// trimLocked drops the oldest changes past r's capacity, and the oldest
// undos past the budget. It returns how many changes it dropped.
func (l *Log) trimLocked(r *ring) int {
	drop := func(Change) {}
	if r == &l.people {
		drop = func(c Change) { l.holdLocked(c, -1) }
	}
	dropped, undoBytes := r.trim(drop)
	l.undoBytes -= undoBytes
	l.trimUndosLocked()
	return dropped
}

// trimUndosLocked drops the oldest undos until the rest fit the budget:
// those of automatic changes first, then those of people's.
func (l *Log) trimUndosLocked() {
	for _, r := range []*ring{&l.auto, &l.people} {
		for i := r.head; l.undoBytes > undoBudget && i < len(r.list); i++ {
			if c := &r.list[i]; c.Undo != nil {
				l.undoBytes -= c.Undo.size()
				c.Undo, c.Revertible, c.NoRevert = nil, false, NoRevertExpired
			}
		}
	}
}

// findLocked is the change with id while the log holds it, or nil.
func (l *Log) findLocked(id uint64) *Change {
	for _, r := range []*ring{&l.people, &l.auto} {
		if i := r.find(id); i >= 0 {
			return &r.list[i]
		}
	}
	return nil
}

// update applies change to the change with id while the log holds it.
// When change reports that it changed something, onUpdate is told.
func (l *Log) update(id uint64, change func(*Change) bool) bool {
	l.mu.Lock()
	var c Change
	updated := false
	if e := l.findLocked(id); e != nil && change(e) {
		c, updated = *e, true
	}
	onUpdate := l.onUpdate
	l.mu.Unlock()
	if !updated {
		return false
	}
	if onUpdate != nil {
		onUpdate(c)
	}
	return true
}

// SetUser records who made the change with id, if it has no user yet
// and the log still holds it, and reports whether it did.
func (l *Log) SetUser(id uint64, user string) bool {
	return l.update(id, func(c *Change) bool {
		if c.User != "" {
			return false
		}
		c.User = user
		return true
	})
}

// MarkGone records that the object with uid was deleted: the changes to
// it that could be undone can't any more, since their undo is for an
// object that is gone. Its deletion itself can still be undone.
func (l *Log) MarkGone(uid string) {
	if uid == "" {
		return
	}
	l.mu.Lock()
	var updated []Change
	for _, r := range []*ring{&l.people, &l.auto} {
		for i := r.head; i < len(r.list); i++ {
			if c := &r.list[i]; c.UID == uid && c.Revertible && c.Action != "deleted" {
				l.undoBytes -= c.Undo.size()
				c.Undo, c.Revertible, c.NoRevert = nil, false, NoRevertDeleted
				updated = append(updated, *c)
			}
		}
	}
	onUpdate := l.onUpdate
	l.mu.Unlock()
	if onUpdate != nil {
		for _, c := range updated {
			onUpdate(c)
		}
	}
}

// revisionWindow is how soon after a template change the Deployment
// controller numbers its revision: it does so as it makes the ReplicaSet.
const revisionWindow = 10 * time.Minute

// SetRevision records that the latest rollout the recorder saw of the
// object with uid, one without a revision yet, made revision rev; the
// Deployment controller numbers it a moment after the change. A change
// read from the cluster's records that tells of the same rollout gives way.
func (l *Log) SetRevision(uid string, rev int64, now time.Time) {
	if uid == "" || rev == 0 {
		return
	}
	l.mu.Lock()
	// The latest rollout, in either ring: one in a burst is automatic.
	var latest *Change
	for _, r := range []*ring{&l.people, &l.auto} {
		for i := len(r.list) - 1; i >= r.head; i-- {
			c := &r.list[i]
			if c.Time.Before(now.Add(-revisionWindow)) {
				break
			}
			if c.UID == uid && c.Source == "" && c.Action == "updated" && len(templatePairs(*c)) > 0 {
				if latest == nil || c.Time.After(latest.Time) {
					latest = c
				}
				break
			}
		}
	}
	var updated *Change
	if latest != nil && latest.Revision == 0 {
		latest.Revision = rev
		updated = latest
	}
	var c Change
	if updated != nil {
		c = *updated
		l.dropTwinLocked(c)
	}
	onUpdate := l.onUpdate
	l.mu.Unlock()
	if updated != nil && onUpdate != nil {
		onUpdate(c)
	}
}

// MarkReverted records that the change with id was undone.
func (l *Log) MarkReverted(id uint64) bool {
	return l.update(id, func(c *Change) bool {
		if c.Reverted {
			return false
		}
		c.Reverted = true
		return true
	})
}

// Get returns the change with id while the log holds it.
func (l *Log) Get(id uint64) (Change, bool) {
	l.mu.RLock()
	defer l.mu.RUnlock()
	if c := l.findLocked(id); c != nil {
		return *c, true
	}
	return Change{}, false
}

// Filter picks changes. Empty fields match everything.
type Filter struct {
	Namespace string
	Resource  string
	Name      string
	// After keeps changes newer than this time: for one that stands for
	// several updates, the last of them.
	After time.Time
	// Automatic includes changes controllers made on their own.
	Automatic bool
	// Allow, when set, decides whether the caller may see a change.
	Allow func(Change) bool
}

func (f Filter) match(c Change) bool {
	if f.Namespace != "" && c.Namespace != f.Namespace {
		return false
	}
	if f.Resource != "" && c.Resource != f.Resource {
		return false
	}
	if f.Name != "" && c.Name != f.Name {
		return false
	}
	if !f.After.IsZero() && !c.End().After(f.After) {
		return false
	}
	return !c.Automatic || f.Automatic
}

// newestLocked are the changes match accepts, newest first: people's and,
// with automatic, the automatic ones, merged by time.
func (l *Log) newestLocked(match func(Change) bool, automatic bool) []Change {
	var out []Change
	p, a := l.people.live(), l.auto.live()
	if !automatic {
		a = nil
	}
	i, j := len(p)-1, len(a)-1
	for i >= 0 || j >= 0 {
		var c Change
		// Of two at the same time, the one made later goes first.
		if j < 0 || (i >= 0 && cmp.Or(p[i].Time.Compare(a[j].Time), cmp.Compare(p[i].ID, a[j].ID)) > 0) {
			c = p[i]
			i--
		} else {
			c = a[j]
			j--
		}
		if match(c) {
			out = append(out, c)
		}
	}
	return out
}

// Query returns up to limit changes that match f, newest first, and how
// many matched in all.
func (l *Log) Query(f Filter, limit int) ([]Change, int) {
	// Allow may ask the API server, so it runs after the lock is released.
	l.mu.RLock()
	matched := l.newestLocked(f.match, f.Automatic)
	l.mu.RUnlock()

	var out []Change
	total := 0
	for _, c := range matched {
		if f.Allow != nil && !f.Allow(c) {
			continue
		}
		total++
		if len(out) < limit {
			out = append(out, c)
		}
	}
	return out, total
}

// LatestAllowed returns the newest change that match accepts and allow
// lets through. allow runs after the lock is released, since it may ask
// the API server, and only on the changes match accepts.
func (l *Log) LatestAllowed(match, allow func(Change) bool) (Change, bool) {
	l.mu.RLock()
	candidates := l.newestLocked(match, true)
	l.mu.RUnlock()
	for _, c := range candidates {
		if allow(c) {
			return c, true
		}
	}
	return Change{}, false
}
