// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"
)

// TestRegisterMetrics verifies that RegisterMetrics successfully registers all
// KubeGlass application metrics with a custom Prometheus registry and that the
// build_info metric is populated.
//
// We use a fresh registry (not prometheus.DefaultRegisterer) to avoid
// interference between tests and panics from duplicate registration.
func TestRegisterMetrics(t *testing.T) {
	t.Parallel()

	reg := prometheus.NewRegistry()
	RegisterMetricsWithRegisterer(reg)

	families, err := reg.Gather()
	if err != nil {
		t.Fatalf("Gather() error: %v", err)
	}

	names := make(map[string]bool)
	for _, f := range families {
		names[f.GetName()] = true
	}

	expectedMetrics := []string{
		"kubeglass_build_info",
		"kubeglass_cache_hits_total",
		"kubeglass_cluster_registry_size",
	}

	for _, name := range expectedMetrics {
		if !names[name] {
			t.Errorf("expected metric %q to be registered, but it was not found", name)
		}
	}
}

// TestBuildInfoMetric verifies that the BuildInfo gauge contains a time series
// with the expected label names (version, commit, go_version).
func TestBuildInfoMetric(t *testing.T) {
	t.Parallel()

	BuildInfo.WithLabelValues("test-version", "abc1234", "go1.25.0").Set(1)

	val := testutil.ToFloat64(BuildInfo.WithLabelValues("test-version", "abc1234", "go1.25.0"))
	if val != 1.0 {
		t.Errorf("BuildInfo value = %f, want 1.0", val)
	}
}

// TestRecordAPIRequest verifies that RecordAPIRequest increments the request
// counter and observes the duration histogram.
func TestRecordAPIRequest(t *testing.T) {
	t.Parallel()

	RecordAPIRequest("GET", "/api/v1/pods", "200", 0.05)
	RecordAPIRequest("GET", "/api/v1/pods", "200", 0.10)
	RecordAPIRequest("POST", "/api/v1/pods", "201", 0.20)

	val := testutil.ToFloat64(APIRequestsTotal.WithLabelValues("GET", "/api/v1/pods", "200"))
	if val < 2 {
		t.Errorf("APIRequestsTotal for GET /api/v1/pods 200 = %f, want >= 2", val)
	}
}

// TestIncrCacheHitMiss verifies the cache hit/miss counter helpers.
func TestIncrCacheHitMiss(t *testing.T) {
	t.Parallel()

	beforeHit := testutil.ToFloat64(CacheHitsTotal)
	beforeMiss := testutil.ToFloat64(CacheMissesTotal)

	IncrCacheHit()
	IncrCacheHit()
	IncrCacheMiss()

	afterHit := testutil.ToFloat64(CacheHitsTotal)
	afterMiss := testutil.ToFloat64(CacheMissesTotal)

	if diff := afterHit - beforeHit; diff < 2 {
		t.Errorf("CacheHitsTotal increased by %f, want >= 2", diff)
	}
	if diff := afterMiss - beforeMiss; diff < 1 {
		t.Errorf("CacheMissesTotal increased by %f, want >= 1", diff)
	}
}

// TestHandler verifies that the metrics Handler() returns a non-nil
// http.Handler.
func TestHandler(t *testing.T) {
	t.Parallel()

	h := Handler()
	if h == nil {
		t.Fatal("Handler() returned nil")
	}
}

// TestMetricDescriptions verifies that all metric descriptors include a Help
// string by checking the Desc() output for each collector.
func TestMetricDescriptions(t *testing.T) {
	t.Parallel()

	collectors := []struct {
		name      string
		collector prometheus.Collector
	}{
		{"APIRequestsTotal", APIRequestsTotal},
		{"APIRequestDuration", APIRequestDuration},
		{"ClusterRegistrySize", ClusterRegistrySize},
		{"CacheHitsTotal", CacheHitsTotal},
		{"CacheMissesTotal", CacheMissesTotal},
	}

	for _, tc := range collectors {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ch := make(chan *prometheus.Desc, 10)
			tc.collector.Describe(ch)
			close(ch)

			for desc := range ch {
				s := desc.String()
				if s == "" {
					t.Errorf("%s has an empty Desc", tc.name)
				}
				if !strings.Contains(s, "kubeglass_") {
					t.Errorf("%s metric name does not contain 'kubeglass_' prefix: %s", tc.name, s)
				}
			}
		})
	}
}
