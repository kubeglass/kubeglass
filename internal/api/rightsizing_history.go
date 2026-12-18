// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"time"

	"github.com/kubeglass/kubeglass/internal/metrics"
)

const (
	// rightsizingQuantile is the share of a container's usage history a
	// suggestion covers: the 95th percentile ignores the rarest spikes.
	rightsizingQuantile = 0.95
	// minHistoryMinutes is how much history a container needs before
	// suggestions come from it rather than from one reading.
	minHistoryMinutes = 60
	// promNamespaceFilterMax is how many namespaces the Prometheus query
	// names; past it, it asks for all and drops the others.
	promNamespaceFilterMax = 20
)

// usageHistoryP95 returns the 95th percentile of the last day's usage of
// each container in namespaces with at least an hour of history: from
// Prometheus when it has container metrics, from KubeGlass's own history
// otherwise. Both hold every namespace's usage, so only namespaces whose
// pod metrics the user may read are looked at.
func (h *Handler) usageHistoryP95(ctx context.Context, namespaces []string) map[metrics.ContainerRef]metrics.UsagePercentile {
	allowed := make(map[string]bool, len(namespaces))
	var list []string
	for _, ns := range namespaces {
		if !allowed[ns] && canI(ctx, "get", "metrics.k8s.io", "pods", ns) {
			allowed[ns] = true
			list = append(list, ns)
		}
	}
	if len(list) == 0 {
		return nil
	}

	var got map[metrics.ContainerRef]metrics.UsagePercentile
	if prom, info := h.clusterPrometheus(ctx); prom != nil && info.ContainerMetrics {
		filter := list
		if len(filter) > promNamespaceFilterMax {
			filter = nil
		}
		var err error
		if got, err = prom.ContainerPercentiles(ctx, filter, rightsizingQuantile, metrics.HistoryRetention); err != nil {
			h.logger.Warn().Err(err).Msg("Could not read usage percentiles from Prometheus; suggesting from current usage")
			return nil
		}
	} else if h.usageSampler != nil {
		got = h.usageSampler.Store().Percentiles(h.requestCluster(ctx), list, rightsizingQuantile, time.Now().Add(-metrics.HistoryRetention))
	}
	for ref, p := range got {
		if !allowed[ref.Namespace] || p.Minutes < minHistoryMinutes {
			delete(got, ref)
		}
	}
	return got
}
