// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"sync"
	"time"

	"github.com/rs/zerolog"

	"github.com/kubeglass/kubeglass/internal/util"
)

// reprobeInterval is how long a Prometheus that didn't answer the probe
// waits before it is probed again.
const reprobeInterval = time.Minute

// probeTimeout bounds one probe of a cluster's Prometheus.
const probeTimeout = 10 * time.Second

// ClusterPrometheus keeps a Prometheus client for each cluster that has a
// URL of its own (internal/config.ClusterSettingsStore). A client is made
// when its cluster is first asked about and replaced when the URL changes,
// so a new URL applies without a restart. Which metrics the Prometheus has
// is probed in the background; until it answers it is taken to have them
// all, since someone set it.
type ClusterPrometheus struct {
	ctx    context.Context
	urlFor func(cluster string) string
	logger zerolog.Logger
	// probe is ProbePrometheus; tests replace it.
	probe func(ctx context.Context, pc *PrometheusClient, location string) (PrometheusInfo, error)

	mu      sync.Mutex
	entries map[string]*clusterProm
}

type clusterProm struct {
	url     string
	prom    *PrometheusClient
	info    PrometheusInfo
	probed  bool
	probing bool
	tried   time.Time
}

// NewClusterPrometheus returns the clients for the URLs urlFor gives, which
// is asked on every lookup. The clients live until ctx ends.
func NewClusterPrometheus(ctx context.Context, urlFor func(cluster string) string, logger zerolog.Logger) *ClusterPrometheus {
	c := &ClusterPrometheus{ctx: ctx, urlFor: urlFor, logger: logger, probe: ProbePrometheus, entries: map[string]*clusterProm{}}
	context.AfterFunc(ctx, c.closeAll)
	return c
}

// For returns the cluster's own Prometheus and what it has, or nil when
// the cluster has no URL of its own. It never waits for the network.
func (c *ClusterPrometheus) For(cluster string) (*PrometheusClient, PrometheusInfo) {
	if c == nil || cluster == "" {
		return nil, PrometheusInfo{}
	}
	url := c.urlFor(cluster)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ctx.Err() != nil {
		return nil, PrometheusInfo{}
	}
	e := c.entries[cluster]
	if e != nil && e.url != url {
		e.prom.Close()
		delete(c.entries, cluster)
		e = nil
	}
	if url == "" {
		return nil, PrometheusInfo{}
	}
	if e == nil {
		prom, err := NewPrometheusClient(c.ctx, url, nil)
		if err != nil {
			c.logger.Warn().Err(err).Str("cluster", cluster).Str("url", url).Msg("Cannot use the cluster's Prometheus")
			return nil, PrometheusInfo{}
		}
		e = &clusterProm{url: url, prom: prom, info: PrometheusInfo{Location: url, NodeMetrics: true, ContainerMetrics: true}}
		c.entries[cluster] = e
	}
	if !e.probed && !e.probing && time.Since(e.tried) >= reprobeInterval {
		e.probing = true
		e.tried = time.Now()
		util.SafeGoNamed("prometheus-probe", func() { c.probeEntry(cluster, e) })
	}
	return e.prom, e.info
}

// HasOwn reports whether the cluster has a Prometheus URL of its own.
func (c *ClusterPrometheus) HasOwn(cluster string) bool {
	return c != nil && cluster != "" && c.urlFor(cluster) != ""
}

// Forget drops the cluster's client, so the next lookup makes a new one
// and probes it again. Call it when the cluster's URL is saved.
func (c *ClusterPrometheus) Forget(cluster string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if e := c.entries[cluster]; e != nil {
		e.prom.Close()
		delete(c.entries, cluster)
	}
}

func (c *ClusterPrometheus) probeEntry(cluster string, e *clusterProm) {
	ctx, cancel := context.WithTimeout(c.ctx, probeTimeout)
	defer cancel()
	info, err := c.probe(ctx, e.prom, e.url)
	c.mu.Lock()
	defer c.mu.Unlock()
	e.probing = false
	if c.entries[cluster] != e {
		return // replaced while the probe ran
	}
	if err != nil {
		c.logger.Warn().Err(err).Str("cluster", cluster).Str("url", e.url).Msg("The cluster's Prometheus does not answer; using it anyway")
		return
	}
	e.info, e.probed = info, true
	c.logger.Info().Str("cluster", cluster).Str("prometheus", e.url).Bool("node_metrics", info.NodeMetrics).
		Bool("container_metrics", info.ContainerMetrics).Msg("Using the cluster's own Prometheus")
}

func (c *ClusterPrometheus) closeAll() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for cluster, e := range c.entries {
		e.prom.Close()
		delete(c.entries, cluster)
	}
}
