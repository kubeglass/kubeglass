// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/metrics"
	"github.com/kubeglass/kubeglass/internal/util"
)

// userMetrics caches metrics-server clients per cluster, identity and REST
// config, as k8s.ClientsFor caches clients.
var userMetrics = util.NewTTLCache[userMetricsEntry](10*time.Minute, 1000)

// userMetricsEntry holds the config its key names, so that no other config
// can be at that address while the entry lives.
type userMetricsEntry struct {
	cfg *rest.Config
	p   metrics.Provider
}

// metricsFor returns the metrics source for a request. A cluster with a
// Prometheus of its own reads usage from it for users who may list pods
// everywhere (Prometheus is queried with KubeGlass's identity), with
// metrics-server for what it lacks. Otherwise the server-wide provider
// serves requests on the default cluster when it is metrics-server read as
// KubeGlass in local mode, or Prometheus for those users. Everyone else,
// and every other cluster, reads metrics-server as themselves, so the API
// server applies their RBAC. It returns nil when there is none.
func (h *Handler) metricsFor(ctx context.Context) metrics.Provider {
	shared := metrics.Unwrap(h.metricsProvider)
	c := k8s.ClientsFrom(ctx)
	if c == nil {
		return shared
	}
	if prom, info := h.clusterProm.For(h.requestCluster(ctx)); prom != nil && canI(ctx, "list", "", "pods", "") {
		return metrics.NewMixed(userMetricsServer(c), prom, info)
	}
	onDefault := c.Context == "" || c.Context == h.kubeManager.CurrentContext()
	if onDefault && shared != nil {
		if k8s.IsLocalUser(c.User) {
			return shared
		}
		if shared.Source() == "prometheus" && canI(ctx, "list", "", "pods", "") {
			return shared
		}
	}
	return userMetricsServer(c)
}

// userMetricsServer returns a metrics-server client that reads as c's
// identity, or nil when there is none.
func userMetricsServer(c *k8s.Clients) metrics.Provider {
	key := fmt.Sprintf("%q %q %p", c.Context, c.Identity(), c.Config)
	if e, ok := userMetrics.Get(key); ok && e.cfg == c.Config {
		return e.p
	}
	p, err := metrics.NewK8sMetricsClient(c.Clientset, c.Config)
	if err != nil {
		return nil
	}
	userMetrics.Set(key, userMetricsEntry{cfg: c.Config, p: p})
	return p
}

// MetricsSource says where the usage of the request's cluster comes from.
type MetricsSource struct {
	// Pods and Nodes are "prometheus", "metrics-server", or "" for none.
	Pods  string `json:"pods"`
	Nodes string `json:"nodes"`
	// MetricsServer is whether the cluster serves the metrics API.
	MetricsServer bool `json:"metricsServer"`
	// Prometheus is the Prometheus KubeGlass queries for this cluster. Only
	// users who may list pods in every namespace see it: only they may
	// query it.
	Prometheus *metrics.PrometheusInfo `json:"prometheus,omitempty"`
	// HistoryHours is how long KubeGlass keeps what it samples from
	// metrics-server, and HistorySince when that history begins.
	HistoryHours int        `json:"historyHours"`
	HistorySince *time.Time `json:"historySince,omitempty"`
}

// handleMetricsSource says which metrics source the request's cluster uses.
//
// GET /api/v1/metrics/source
func (h *Handler) handleMetricsSource(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	cluster := h.requestCluster(ctx)
	src := MetricsSource{HistoryHours: int(metrics.HistoryRetention / time.Hour)}
	src.MetricsServer = h.hasMetricsServer(ctx, cluster)

	prom, info := h.clusterPrometheus(ctx)
	switch {
	case h.clusterProm.HasOwn(cluster) && prom != nil:
		// As metricsFor reads: Prometheus for what it has, for those who may query it.
		src.Nodes, src.Pods = "metrics-server", "metrics-server"
		if canI(ctx, "list", "", "pods", "") {
			if info.NodeMetrics {
				src.Nodes = "prometheus"
			}
			if info.ContainerMetrics {
				src.Pods = "prometheus"
			}
		}
	case h.kubeManager == nil || cluster == h.kubeManager.CurrentContext():
		src.Nodes, src.Pods = metrics.Sources(h.metricsProvider)
	default:
		src.Nodes, src.Pods = "metrics-server", "metrics-server"
	}
	for _, s := range []*string{&src.Nodes, &src.Pods} {
		if *s == "metrics-server" && !src.MetricsServer {
			*s = ""
		}
	}
	if prom != nil && canI(ctx, "list", "", "pods", "") {
		// A user and password in its URL are for admins, who set it.
		if user, groups := getUserFromContext(r); h.config == nil || !h.config.IsAdmin(user, groups) {
			info.Location = withoutUserinfo(info.Location)
		}
		src.Prometheus = &info
	}
	if h.usageSampler != nil {
		h.usageSampler.Use(cluster)
		if since := h.usageSampler.Store().Since(cluster); !since.IsZero() {
			src.HistorySince = &since
		}
	}
	writeJSON(w, http.StatusOK, Response{Data: src})
}

// hasMetricsServer reports whether cluster serves metrics.k8s.io.
func (h *Handler) hasMetricsServer(ctx context.Context, cluster string) bool {
	if h.discovery != nil {
		for _, g := range requestDiscovery(ctx, h.kubeManager, h.discovery).Groups() {
			if g.Name == "metrics.k8s.io" {
				return true
			}
		}
		return false
	}
	return h.usageSampler != nil && h.usageSampler.Status(cluster).State != metrics.SamplerNotInstalled
}
