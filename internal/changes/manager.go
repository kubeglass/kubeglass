// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"context"
	"slices"
	"sync"
	"time"

	"github.com/rs/zerolog"
	"k8s.io/client-go/dynamic"

	"github.com/kubeglass/kubeglass/internal/util"
)

// Persister keeps changes across restarts.
type Persister interface {
	Save(cluster string, c Change)
	// SaveAll keeps several at once, as a read of the cluster's records
	// gives them.
	SaveAll(cluster string, list []Change)
	// Load returns cluster's latest changes, oldest first: up to people of
	// those people and tools made and up to automatic of the automatic
	// ones; and when the newest change of each kind it left out, or
	// deleted to keep within its size, happened.
	Load(cluster string, people, automatic int) ([]Change, Dropped)
	// Started is when cluster was first recorded, noting now if never.
	Started(cluster string, now time.Time) time.Time
	// Retention is how long saved changes are kept.
	Retention() time.Duration
}

// Attributor names who made each change in list, in cluster, through
// KubeGlass: one user per change, "" for one it can't tell. It gets the
// changes of a request together so it reads what it matches them against
// once.
type Attributor func(cluster string, list []Change) []string

// Tunables, variables so tests can shorten them.
var (
	logCapacity = 5000
	// maxRecorders is more than the clusters one tab's lists show at once
	// (the current one and ten picked), so lists across all of them don't
	// stop one recorder and start another on every request.
	maxRecorders = 16
	idleAfter    = 24 * time.Hour
	// attributeAfter is how long after seeing a change the manager asks
	// who made it: KubeGlass audits a request when it has answered, which
	// can be after the watch delivers the change.
	attributeAfter = 3 * time.Second
	// historyKept is how far back the cluster's records are read without
	// a store, whose retention says it otherwise.
	historyKept = 30 * 24 * time.Hour
)

// Manager records the clusters people use: a cluster's recorder starts
// the first time a request uses it and stops after a day without use.
type Manager struct {
	ctx       context.Context
	newClient func(cluster string) (dynamic.Interface, error)
	persist   Persister
	logger    zerolog.Logger
	attribute Attributor
	helm      func(cluster string) (*HelmClients, error)
	hints     func(cluster string) []string
	// attributeAfter, now and afterFunc are the wait, clock and timer
	// attribution goes by. Each manager has its own, so a test can set
	// them on its manager, before its first Use, while another test's
	// timer is still to fire.
	attributeAfter time.Duration
	now            func() time.Time
	afterFunc      func(d time.Duration, f func())

	mu       sync.Mutex
	clusters map[string]*recording
}

type recording struct {
	log      *Log
	cancel   context.CancelFunc
	started  time.Time
	lastUsed time.Time
	// hintsChanged tells its recorder that the namespace hints changed.
	hintsChanged chan struct{}
}

// NewManager returns a manager whose recorders watch with the clients
// newClient makes, and live until ctx ends. persist may be nil.
func NewManager(ctx context.Context, newClient func(cluster string) (dynamic.Interface, error), persist Persister, logger zerolog.Logger) *Manager {
	return &Manager{
		ctx: ctx, newClient: newClient, persist: persist, logger: logger, clusters: map[string]*recording{},
		attributeAfter: attributeAfter,
		now:            time.Now,
		afterFunc:      func(d time.Duration, f func()) { time.AfterFunc(d, f) },
	}
}

// SetAttributor has the manager ask attribute who made each change, a
// moment after it is seen and again when it is listed. Set it before the
// first Use.
func (m *Manager) SetAttributor(attribute Attributor) {
	m.attribute = attribute
}

// SetHelmClients has the recorders read Helm's release records with the
// clients helm makes. Set it before the first Use.
func (m *Manager) SetHelmClients(helm func(cluster string) (*HelmClients, error)) {
	m.helm = helm
}

// SetNamespaceHints has the recorders look first at the namespaces hints
// gives for a cluster, when they work out where to record the kinds they
// may not list in every namespace: those the cluster's settings limit it
// to, and the kubeconfig context's. Set it before the first Use, and call
// NamespacesChanged when what it gives for a cluster changes.
func (m *Manager) SetNamespaceHints(hints func(cluster string) []string) {
	m.hints = hints
}

// NamespacesChanged tells cluster's recorder, if it has one, that the
// namespace hints for it changed, so it works out where to record soon
// rather than at its next round. One that starts later reads them then.
func (m *Manager) NamespacesChanged(cluster string) {
	m.mu.Lock()
	r := m.clusters[cluster]
	m.mu.Unlock()
	if r == nil {
		return
	}
	select {
	case r.hintsChanged <- struct{}{}:
	default:
		// One is waiting already; its round reads the hints as they are then.
	}
}

// Attribute fills in the user of each change in list that has none and
// that the attributor can name now, recording it in cluster's log too.
func (m *Manager) Attribute(cluster string, list []Change) {
	if m.attribute == nil {
		return
	}
	m.mu.Lock()
	r := m.clusters[cluster]
	m.mu.Unlock()
	var ask []int
	var unnamed []Change
	for i := range list {
		if list[i].User == "" {
			ask = append(ask, i)
			unnamed = append(unnamed, list[i])
		}
	}
	if len(unnamed) == 0 {
		return
	}
	for j, user := range m.attribute(cluster, unnamed) {
		if user == "" || j >= len(ask) {
			continue
		}
		i := ask[j]
		list[i].User = user
		if r != nil {
			r.log.SetUser(list[i].ID, user)
		}
	}
}

// Record adds c, a change made through KubeGlass that its audit record
// tells of (SourceAudit), to cluster's log, unless the log has it already
// from the recorder; then it says who made it. A change the recorder sees
// later takes its place, keeping the user.
func (m *Manager) Record(cluster string, c Change) {
	if log := m.Use(cluster); log != nil {
		c.Source = SourceAudit
		log.Seed([]Change{c})
	}
}

// Use notes that cluster is in use, starting its recorder if it hasn't
// one, and returns its log. It is cheap enough to call on every request.
func (m *Manager) Use(cluster string) *Log {
	if cluster == "" {
		return nil
	}
	if log := m.used(cluster); log != nil {
		return log
	}

	// Loading the saved changes reads the disk, so other clusters' requests
	// don't wait for it.
	now := time.Now()
	r := &recording{started: now, lastUsed: now, hintsChanged: make(chan struct{}, 1)}
	if m.persist != nil {
		r.started = m.persist.Started(cluster, now)
		saved, dropped := m.persist.Load(cluster, logCapacity, autoCapacity(logCapacity))
		r.log = NewLogFrom(logCapacity, saved, nil)
		r.log.NoteDropped(dropped)
	} else {
		r.log = NewLog(logCapacity)
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if had, ok := m.clusters[cluster]; ok {
		// Another request started it meanwhile.
		had.lastUsed = time.Now()
		return had.log
	}
	if len(m.clusters) >= maxRecorders {
		m.stopLeastRecentLocked()
	}
	log := r.log
	save := func(c Change) {
		if m.persist != nil {
			m.persist.Save(cluster, c)
		}
	}
	log.onUpdate = save
	later := &attributions{}
	log.onAdd = func(c Change) {
		save(c)
		if m.attribute != nil {
			m.attributeLater(cluster, log, later, c)
		}
	}
	log.onSeed = func(added, updated []Change) {
		if m.persist != nil {
			m.persist.SaveAll(cluster, slices.Concat(added, updated))
		}
		if m.attribute != nil {
			for _, c := range added {
				m.attributeLater(cluster, log, later, c)
			}
		}
	}
	ctx, cancel := context.WithCancel(m.ctx)
	r.cancel = cancel
	m.clusters[cluster] = r
	m.startRecorder(ctx, cluster, r)
	return r.log
}

// Restart starts cluster's recorder again, on the log it has, with a
// client made now: the cluster's kubeconfig entry changed (another
// address, CA or credentials), and the recorder's client is the old
// entry's. A cluster that isn't recorded is left alone.
func (m *Manager) Restart(cluster string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.clusters[cluster]
	if !ok {
		return
	}
	r.cancel()
	ctx, cancel := context.WithCancel(m.ctx)
	r.cancel = cancel
	m.startRecorder(ctx, cluster, r)
}

// Stop stops recording cluster, which left the kubeconfig. Its changes are
// kept by the Persister; a request that uses the cluster again, once it is
// back in the kubeconfig, starts recording it again.
func (m *Manager) Stop(cluster string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if r, ok := m.clusters[cluster]; ok {
		r.cancel()
		delete(m.clusters, cluster)
	}
}

// startRecorder runs cluster's recorder into r's log until ctx ends.
func (m *Manager) startRecorder(ctx context.Context, cluster string, r *recording) {
	logger := m.logger.With().Str("context", cluster).Logger()
	util.SafeGoNamed("change-recorder", func() {
		client, err := m.newClient(cluster)
		if err != nil {
			logger.Warn().Err(err).Msg("Not recording changes in this cluster")
			return
		}
		var helm *HelmClients
		if m.helm != nil {
			if helm, err = m.helm(cluster); err != nil {
				logger.Debug().Err(err).Msg("Not reading Helm's release history")
			}
		}
		keep := historyKept
		if m.persist != nil {
			keep = m.persist.Retention()
		}
		logger.Debug().Msg("Recording changes")
		rec := NewRecorder(client, r.log, logger).WithHistory(keep, helm)
		if m.hints != nil {
			rec.WithNamespaces(func() []string { return m.hints(cluster) }, r.hintsChanged)
		}
		rec.Run(ctx)
	})
}

// used marks cluster's recording as used now and returns its log, or nil
// when it isn't being recorded.
func (m *Manager) used(cluster string) *Log {
	m.mu.Lock()
	defer m.mu.Unlock()
	if r, ok := m.clusters[cluster]; ok {
		r.lastUsed = time.Now()
		return r.log
	}
	return nil
}

// attributions are the changes in one cluster waiting to be attributed,
// oldest first, so that a bulk change is attributed in a few batches
// rather than one change at a time.
type attributions struct {
	mu      sync.Mutex
	pending []pendingChange
	// waiting is set while a timer is set for the first pending change.
	waiting bool
}

type pendingChange struct {
	change Change
	due    time.Time
}

// attributeLater has the attributor asked who made c attributeAfter after
// it was seen, together with the other changes due by then.
func (m *Manager) attributeLater(cluster string, log *Log, a *attributions, c Change) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.pending = append(a.pending, pendingChange{change: c, due: m.now().Add(m.attributeAfter)})
	if !a.waiting {
		a.waiting = true
		m.afterFunc(m.attributeAfter, func() { m.attributeDue(cluster, log, a) })
	}
}

// attributeDue asks who made the changes that are due, all at once, and
// waits for the next one to come due.
func (m *Manager) attributeDue(cluster string, log *Log, a *attributions) {
	at := m.now()
	a.mu.Lock()
	n := 0
	for n < len(a.pending) && !a.pending[n].due.After(at) {
		n++
	}
	due := make([]Change, n)
	for i := range due {
		due[i] = a.pending[i].change
	}
	a.pending = append(a.pending[:0], a.pending[n:]...)
	a.waiting = len(a.pending) > 0
	if a.waiting {
		m.afterFunc(a.pending[0].due.Sub(at), func() { m.attributeDue(cluster, log, a) })
	}
	a.mu.Unlock()
	if len(due) == 0 {
		return
	}
	for i, user := range m.attribute(cluster, due) {
		if user != "" && i < len(due) {
			log.SetUser(due[i].ID, user)
		}
	}
}

// Log returns cluster's log if it is being recorded, without starting a
// recorder for it.
func (m *Manager) Log(cluster string) *Log {
	m.mu.Lock()
	defer m.mu.Unlock()
	if r, ok := m.clusters[cluster]; ok {
		return r.log
	}
	return nil
}

// Since is the time from which cluster's changes people and tools made are
// complete: when KubeGlass first recorded it, the oldest time the store
// still keeps, or when the newest change dropped to make room happened,
// whichever is latest. KubeGlass records only while it runs, so there may
// be gaps.
func (m *Manager) Since(cluster string) time.Time {
	since, _ := m.since(cluster)
	return since
}

// AutomaticSince is the time from which cluster's automatic changes are
// complete, when that is later than Since: they have less room. It is
// zero otherwise.
func (m *Manager) AutomaticSince(cluster string) time.Time {
	since, auto := m.since(cluster)
	if auto.After(since) {
		return auto
	}
	return time.Time{}
}

// since is Since, and when automatic changes are complete from.
func (m *Manager) since(cluster string) (time.Time, time.Time) {
	m.mu.Lock()
	r, ok := m.clusters[cluster]
	m.mu.Unlock()
	if !ok {
		return time.Time{}, time.Time{}
	}
	since := r.started
	if m.persist != nil {
		if kept := time.Now().Add(-m.persist.Retention()); kept.After(since) {
			since = kept
		}
	}
	dropped := r.log.Dropped()
	auto := since
	if dropped.People.After(since) {
		since = dropped.People
	}
	if dropped.Automatic.After(auto) {
		auto = dropped.Automatic
	}
	return since, auto
}

// Run stops recorders that have been idle for a day, until the manager's
// context ends.
func (m *Manager) Run() {
	tick := time.NewTicker(time.Hour)
	defer tick.Stop()
	for {
		select {
		case <-m.ctx.Done():
			return
		case <-tick.C:
			m.mu.Lock()
			for name, r := range m.clusters {
				if time.Since(r.lastUsed) > idleAfter {
					r.cancel()
					delete(m.clusters, name)
				}
			}
			m.mu.Unlock()
		}
	}
}

func (m *Manager) stopLeastRecentLocked() {
	var oldest string
	for name, r := range m.clusters {
		if oldest == "" || r.lastUsed.Before(m.clusters[oldest].lastUsed) {
			oldest = name
		}
	}
	if oldest != "" {
		m.clusters[oldest].cancel()
		delete(m.clusters, oldest)
	}
}
