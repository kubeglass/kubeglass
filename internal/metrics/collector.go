// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

// App-level Prometheus metrics registration.

import (
	"net/http"
	"sync"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/kubeglass/kubeglass/internal/version"
)

// Metric descriptors - declared as package-level vars so all other packages
// can import and use them (e.g. middleware increments request counters).

var (
	// APIRequestsTotal counts HTTP API requests, partitioned by HTTP method,
	// path (route pattern), and response status code.
	APIRequestsTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "kubeglass_api_requests_total",
		Help: "Total number of HTTP API requests handled, by method, path, and status.",
	}, []string{"method", "path", "status"})

	// APIRequestDuration observes the latency of HTTP API requests in
	// seconds.  The default bucket boundaries cover the 5ms-10s range
	// which is appropriate for dashboard API calls.
	APIRequestDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "kubeglass_api_request_duration_seconds",
		Help:    "Histogram of HTTP API request durations in seconds.",
		Buckets: prometheus.DefBuckets, // .005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10
	}, []string{"method", "path"})

	// CacheHitsTotal counts the number of cache hits in the metrics cache
	// layer (see cache.go).
	CacheHitsTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "kubeglass_cache_hits_total",
		Help: "Total number of metrics cache hits.",
	})

	// CacheMissesTotal counts the number of cache misses.
	CacheMissesTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "kubeglass_cache_misses_total",
		Help: "Total number of metrics cache misses.",
	})

	// BuildInfo is a constant gauge labeled with build metadata.
	// It follows the Prometheus convention (prometheus_build_info), so a
	// query shows which version is running:
	//   kubeglass_build_info{version="v1.2.3", commit="abc1234"}
	BuildInfo = prometheus.NewGaugeVec(prometheus.GaugeOpts{
		Name: "kubeglass_build_info",
		Help: "Build information for the running KubeGlass instance. Value is always 1.",
	}, []string{"version", "commit", "go_version"})

	// K8sAPIErrorsTotal counts Kubernetes API errors by error type
	// (not_found, forbidden, conflict, timeout, etc.) for dashboards
	// and alerts on error rate spikes.
	K8sAPIErrorsTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "kubeglass_k8s_api_errors_total",
		Help: "Total number of Kubernetes API errors by type.",
	}, []string{"resource", "error_type"})

	// ClusterRegistrySize tracks the current number of cached cluster
	// clients in the multi-cluster connection pool.
	ClusterRegistrySize = prometheus.NewGauge(prometheus.GaugeOpts{
		Name: "kubeglass_cluster_registry_size",
		Help: "Current number of cached cluster clients in the connection pool.",
	})

	// ClusterRegistryEvictionsTotal counts the cluster clients dropped
	// from the connection pool because their kubeconfig entry changed or
	// was removed.
	ClusterRegistryEvictionsTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "kubeglass_cluster_registry_evictions_total",
		Help: "Total number of cluster clients dropped from the connection pool because their kubeconfig entry changed or was removed.",
	})

	// ClusterRegistryHitsTotal counts cache hits in the cluster registry
	// (existing client reused).
	ClusterRegistryHitsTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "kubeglass_cluster_registry_hits_total",
		Help: "Total number of cluster client cache hits.",
	})

	// ClusterRegistryMissesTotal counts cache misses in the cluster
	// registry (new client created).
	ClusterRegistryMissesTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "kubeglass_cluster_registry_misses_total",
		Help: "Total number of cluster client cache misses (new client created).",
	})

	// AlertQueueFullTotal counts alerts dropped because the dispatch queue
	// was full. A non-zero rate means the queue size or worker count needs
	// to be increased.
	AlertQueueFullTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "kubeglass_alert_queue_full_total",
		Help: "Total number of alerts dropped because the dispatch queue was full.",
	})

	// AlertsSentTotal counts the total number of alerts successfully
	// dispatched to notification channels.
	AlertsSentTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "kubeglass_alerts_sent_total",
		Help: "Total number of alerts dispatched to notification channels.",
	}, []string{"channel"})

	// AlertsDedupedTotal counts alerts suppressed by the dedup window.
	AlertsDedupedTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "kubeglass_alerts_deduped_total",
		Help: "Total number of alerts suppressed by the deduplication window.",
	})
)

// registerOnce gates RegisterMetrics to at most one execution, preventing
// panics from duplicate prometheus.MustRegister calls (e.g. in tests).
var registerOnce sync.Once

// RegisterMetrics registers all KubeGlass application metrics with the
// default Prometheus registry.  It should be called once during application
// startup, before the HTTP server begins accepting requests.
//
// The function is guarded by sync.Once so that repeated calls (e.g., from
// multiple test files or integration harnesses) are safe and idempotent.
//
// For test isolation, use [RegisterMetricsWithRegisterer] with a custom
// prometheus.NewRegistry() instead.
func RegisterMetrics() {
	registerOnce.Do(func() {
		doRegisterMetrics(prometheus.DefaultRegisterer)
	})
}

// RegisterMetricsWithRegisterer registers all KubeGlass application metrics
// with the provided Prometheus registerer, allowing test isolation by passing
// a custom registry (e.g. prometheus.NewRegistry()).
//
// If registerer is nil, [prometheus.DefaultRegisterer] is used as a fallback.
//
// Unlike [RegisterMetrics], this function is NOT guarded by sync.Once, so it
// may be called with different registerers in separate tests.  Callers must
// ensure metrics are not double-registered on the same registerer.
func RegisterMetricsWithRegisterer(registerer prometheus.Registerer) {
	if registerer == nil {
		registerer = prometheus.DefaultRegisterer
	}
	doRegisterMetrics(registerer)
}

// doRegisterMetrics performs the actual metric registration against the
// provided registerer.
func doRegisterMetrics(registerer prometheus.Registerer) {
	info := version.GetVersionInfo()
	BuildInfo.WithLabelValues(info.Version, info.Commit, info.GoVersion).Set(1)

	registerer.MustRegister(
		APIRequestsTotal,
		APIRequestDuration,
		CacheHitsTotal,
		CacheMissesTotal,
		BuildInfo,
		K8sAPIErrorsTotal,
		ClusterRegistrySize,
		ClusterRegistryEvictionsTotal,
		ClusterRegistryHitsTotal,
		ClusterRegistryMissesTotal,
		AlertQueueFullTotal,
		AlertsSentTotal,
		AlertsDedupedTotal,
	)
}

// Handler returns an http.Handler that serves the /metrics endpoint in the
// Prometheus exposition format.  The handler includes all Go runtime metrics
// (memory, GC, goroutines) in addition to the KubeGlass-specific metrics
// defined above.
//
//	router.Handle("/metrics", metrics.Handler())
func Handler() http.Handler {
	return promhttp.Handler()
}

// Convenience helpers - these wrappers make it ergonomic for other packages
// to record metrics without importing the prometheus package directly.

// RecordAPIRequest increments the API request counter and observes the
// request duration for the given method, path, and status code.
//
// The RouteMetrics middleware calls it once each request has been served.
func RecordAPIRequest(method, path, status string, durationSec float64) {
	APIRequestsTotal.WithLabelValues(method, path, status).Inc()
	APIRequestDuration.WithLabelValues(method, path).Observe(durationSec)
}

// IncrCacheHit increments the cache-hit counter by one.
func IncrCacheHit() {
	CacheHitsTotal.Inc()
}

// IncrCacheMiss increments the cache-miss counter by one.
func IncrCacheMiss() {
	CacheMissesTotal.Inc()
}
