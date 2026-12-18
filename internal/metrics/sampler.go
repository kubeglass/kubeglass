// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"sort"
	"sync"
	"time"

	"github.com/rs/zerolog"
	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/kubeglass/kubeglass/internal/util"
)

// Sampler states, as SamplerStatus.State reports them.
const (
	SamplerStarting     = "starting"
	SamplerOK           = "ok"
	SamplerNotInstalled = "not-installed" // the cluster has no metrics-server
	SamplerForbidden    = "forbidden"     // KubeGlass may not read its metrics
	SamplerUnavailable  = "unavailable"   // metrics-server is there but doesn't answer
)

// Tunables, variables so tests can shorten them.
var (
	sampleInterval = 30 * time.Second
	sampleTimeout  = 20 * time.Second
	samplerIdle    = 24 * time.Hour
	// maxSampled is more than the clusters one tab's lists show at once
	// (the current one and ten picked), so lists across all of them don't
	// stop sampling one cluster and start another on every request.
	maxSampled      = 16
	maxWanted       = 64
	pruneInterval   = 10 * time.Minute
	persistInterval = 15 * time.Minute
)

// HistoryPersister keeps usage history across restarts.
type HistoryPersister interface {
	SaveUsageHistory(cluster string, data []byte) error
	// LoadUsageHistory returns nil when nothing is saved for cluster.
	LoadUsageHistory(cluster string) ([]byte, error)
}

// SamplerStatus says how sampling a cluster goes.
type SamplerStatus struct {
	// State is one of the Sampler* states, or "" when the cluster isn't
	// being sampled.
	State string
	// Pods is false when the cluster's pods aren't sampled because
	// Prometheus has their usage.
	Pods bool
	// LastSample is when the last round read anything.
	LastSample time.Time
}

type sampling struct {
	cancel   context.CancelFunc
	lastUsed time.Time
	wanted   map[string]time.Time // namespaces asked for, read one by one when KubeGlass may not list every pod's metrics
	// tried are the wanted namespaces read since they were asked for.
	tried  map[string]bool
	status SamplerStatus
	// kick asks for a round now: a namespace was asked for.
	kick chan struct{}
}

// Sampler reads metrics-server every 30 s, as KubeGlass's own identity,
// for each cluster in use and records what it reads in a HistoryStore.
// A cluster's sampling starts the first time it is used and stops after a
// day without use; the cluster named by keep is never stopped.
type Sampler struct {
	store    *HistoryStore
	ctx      context.Context
	reader   func(cluster string) (UsageReader, error)
	persist  HistoryPersister
	skipPods func(cluster string) bool
	keep     func() string
	logger   zerolog.Logger

	mu       sync.Mutex
	clusters map[string]*sampling
}

// NewSampler returns a sampler that records into store, reading each
// cluster with the reader that reader makes, until ctx ends. persist may
// be nil. skipPods, which may be nil, says which clusters' pods not to
// sample; keep, which may be nil, names the cluster never to stop.
func NewSampler(ctx context.Context, store *HistoryStore, reader func(cluster string) (UsageReader, error), persist HistoryPersister, skipPods func(cluster string) bool, keep func() string, logger zerolog.Logger) *Sampler {
	if skipPods == nil {
		skipPods = func(string) bool { return false }
	}
	if keep == nil {
		keep = func() string { return "" }
	}
	return &Sampler{
		store: store, ctx: ctx, reader: reader, persist: persist, skipPods: skipPods, keep: keep,
		logger: logger, clusters: map[string]*sampling{},
	}
}

// Store is the store the sampler records into.
func (s *Sampler) Store() *HistoryStore { return s.store }

// Use notes that cluster is in use, starting its sampling if it isn't
// sampled. It is cheap enough to call on every request.
func (s *Sampler) Use(cluster string) {
	if cluster == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if r, ok := s.clusters[cluster]; ok {
		r.lastUsed = now
		return
	}
	if len(s.clusters) >= maxSampled {
		s.stopLeastRecentLocked()
	}
	ctx, cancel := context.WithCancel(s.ctx)
	r := &sampling{cancel: cancel, lastUsed: now, wanted: map[string]time.Time{}, status: SamplerStatus{State: SamplerStarting}, kick: make(chan struct{}, 1)}
	s.clusters[cluster] = r
	util.SafeGoNamed("usage-sampler", func() { s.run(ctx, cluster, r) })
}

// Stop ends cluster's sampling now, the default cluster's too: it left the
// kubeconfig, and each round would ask for clients it no longer has. Its
// history stays in the store; using the cluster again, once it is back,
// samples it again.
func (s *Sampler) Stop(cluster string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r, ok := s.clusters[cluster]; ok {
		r.cancel()
		delete(s.clusters, cluster)
	}
}

// Want asks for namespace's pods to be sampled in cluster even when
// KubeGlass may not read the metrics of every pod there. Wanted
// namespaces are forgotten after a day without being asked for.
func (s *Sampler) Want(cluster, namespace string) {
	if cluster == "" || namespace == "" {
		return
	}
	s.Use(cluster)
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.clusters[cluster]
	if r == nil {
		return
	}
	_, had := r.wanted[namespace]
	if !had && len(r.wanted) >= maxWanted {
		oldest := ""
		for ns, at := range r.wanted {
			if oldest == "" || at.Before(r.wanted[oldest]) {
				oldest = ns
			}
		}
		delete(r.wanted, oldest)
	}
	r.wanted[namespace] = time.Now()
	if !had {
		// Read it now rather than at the next round: the page asking waits.
		delete(r.tried, namespace)
		select {
		case r.kick <- struct{}{}:
		default:
		}
	}
}

// Pending reports whether namespace was asked for in cluster (Want) and
// not read since: while KubeGlass may not read every pod's metrics, it
// may still read that namespace's, so its history may be on its way.
func (s *Sampler) Pending(cluster, namespace string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.clusters[cluster]
	if !ok {
		return false
	}
	_, wanted := r.wanted[namespace]
	return wanted && !r.tried[namespace]
}

func (s *Sampler) markTried(r *sampling, namespace string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r.tried == nil {
		r.tried = map[string]bool{}
	}
	r.tried[namespace] = true
}

// Status reports how sampling cluster goes.
func (s *Sampler) Status(cluster string) SamplerStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r, ok := s.clusters[cluster]; ok {
		return r.status
	}
	return SamplerStatus{}
}

func (s *Sampler) wantedNamespaces(r *sampling) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]string, 0, len(r.wanted))
	for ns, at := range r.wanted {
		if time.Since(at) > samplerIdle {
			delete(r.wanted, ns)
			continue
		}
		out = append(out, ns)
	}
	sort.Strings(out)
	return out
}

func (s *Sampler) setStatus(r *sampling, st SamplerStatus) {
	s.mu.Lock()
	r.status = st
	s.mu.Unlock()
}

// run samples cluster until ctx ends, first loading what was saved of it.
func (s *Sampler) run(ctx context.Context, cluster string, r *sampling) {
	logger := s.logger.With().Str("context", cluster).Logger()
	if s.persist != nil {
		if data, err := s.persist.LoadUsageHistory(cluster); err != nil {
			logger.Warn().Err(err).Msg("Could not load the saved usage history")
		} else if len(data) > 0 {
			if err := s.store.Unmarshal(cluster, data, time.Now()); err != nil {
				logger.Warn().Err(err).Msg("Ignoring saved usage history that doesn't read")
			}
		}
	}
	reader, err := s.reader(cluster)
	if err != nil {
		logger.Warn().Err(err).Msg("Not keeping usage history for this cluster")
		s.setStatus(r, SamplerStatus{State: SamplerUnavailable})
		return
	}
	logger.Debug().Msg("Keeping usage history")
	tick := time.NewTicker(sampleInterval)
	defer tick.Stop()
	for {
		s.sampleOnce(ctx, cluster, r, reader)
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		case <-r.kick:
		}
	}
}

// sampleOnce reads the cluster's nodes and, unless Prometheus has them,
// its pods, and records what it read.
func (s *Sampler) sampleOnce(ctx context.Context, cluster string, r *sampling, reader UsageReader) {
	ctx, cancel := context.WithTimeout(ctx, sampleTimeout)
	defer cancel()
	prev := s.Status(cluster)
	st := SamplerStatus{Pods: !s.skipPods(cluster), LastSample: prev.LastSample}

	var errs []error
	nodes, err := reader.NodeSamples(ctx)
	if err == nil {
		s.store.AddNodes(cluster, nodes)
	} else {
		errs = append(errs, err)
	}
	read := err == nil
	if st.Pods {
		samples, err := reader.ContainerSamples(ctx, "")
		if apierrors.IsForbidden(err) {
			// KubeGlass may not read every pod's metrics: read the
			// namespaces people asked about.
			for _, ns := range s.wantedNamespaces(r) {
				got, nsErr := reader.ContainerSamples(ctx, ns)
				if ctx.Err() == nil {
					s.markTried(r, ns)
				}
				if nsErr == nil {
					samples = append(samples, got...)
					err = nil
				}
			}
		}
		if err == nil {
			s.store.AddContainers(cluster, samples)
			read = true
		} else {
			errs = append(errs, err)
		}
	}
	if ctx.Err() != nil && s.ctx.Err() != nil {
		return // shutting down
	}
	if read {
		st.State, st.LastSample = SamplerOK, time.Now()
	} else {
		st.State = samplerState(errs)
	}
	if st.State != prev.State && st.State != SamplerOK {
		s.logger.Debug().Str("context", cluster).Str("state", st.State).Errs("errors", errs).Msg("Usage history not sampled")
	}
	s.setStatus(r, st)
}

// samplerState names why nothing could be read.
func samplerState(errs []error) string {
	state := SamplerUnavailable
	forbidden := len(errs) > 0
	for _, err := range errs {
		if apierrors.IsNotFound(err) {
			return SamplerNotInstalled
		}
		if !apierrors.IsForbidden(err) {
			forbidden = false
		}
	}
	if forbidden {
		state = SamplerForbidden
	}
	return state
}

// Run stops sampling clusters idle for a day, prunes old history and saves
// it now and then, until the sampler's context ends.
func (s *Sampler) Run() {
	idle := time.NewTicker(time.Hour)
	prune := time.NewTicker(pruneInterval)
	save := time.NewTicker(persistInterval)
	defer idle.Stop()
	defer prune.Stop()
	defer save.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-idle.C:
			s.stopIdle(time.Now())
		case <-prune.C:
			s.store.Prune(time.Now())
		case <-save.C:
			s.Save()
		}
	}
}

func (s *Sampler) stopIdle(now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	keep := s.keep()
	for name, r := range s.clusters {
		if name != keep && now.Sub(r.lastUsed) > samplerIdle {
			r.cancel()
			delete(s.clusters, name)
		}
	}
}

func (s *Sampler) stopLeastRecentLocked() {
	keep := s.keep()
	var oldest string
	for name, r := range s.clusters {
		if name == keep {
			continue
		}
		if oldest == "" || r.lastUsed.Before(s.clusters[oldest].lastUsed) {
			oldest = name
		}
	}
	if oldest != "" {
		s.clusters[oldest].cancel()
		delete(s.clusters, oldest)
	}
}

// Save writes the history of every cluster in the store to the persister.
func (s *Sampler) Save() {
	if s.persist == nil {
		return
	}
	for _, cluster := range s.store.Clusters() {
		data, err := s.store.Marshal(cluster)
		if err == nil {
			err = s.persist.SaveUsageHistory(cluster, data)
		}
		if err != nil {
			s.logger.Warn().Err(err).Str("context", cluster).Msg("Could not save the usage history")
		}
	}
}
