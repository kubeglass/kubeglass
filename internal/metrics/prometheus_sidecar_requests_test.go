// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"math"
	"strings"
	"sync"
	"testing"
	"time"

	v1 "github.com/prometheus/client_golang/api/prometheus/v1"
	"github.com/prometheus/common/model"
)

// sidecarPrometheus answers as a Prometheus that scrapes cAdvisor and
// kube-state-metrics for sidecarPod: app and the native sidecar proxy each
// use 50m and 32Mi and request 100m and 64Mi; the setup init container,
// finished, requested 50m and 32Mi. A request query is answered with the
// requests it selects: the containers', and the init containers' as its
// matchers pick them.
func sidecarPrometheus(t *testing.T, queries *[]string) *mockV1API {
	t.Helper()
	var mu sync.Mutex
	return &mockV1API{QueryFunc: func(_ context.Context, query string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
		mu.Lock()
		*queries = append(*queries, query)
		mu.Unlock()
		pod := model.Metric{"namespace": "shop", "pod": "web-1"}
		withContainer := func(name string) model.Metric {
			m := pod.Clone()
			m["container"] = model.LabelValue(name)
			return m
		}
		cpu := strings.Contains(query, `resource="cpu"`)
		unit := func(cores, bytes float64) float64 {
			if cpu {
				return cores
			}
			return bytes
		}
		// sum(...) of the usage is one sample; per container otherwise.
		usage := func(each model.SampleValue) model.Vector {
			if strings.HasPrefix(query, "sum(") {
				return model.Vector{{Metric: pod, Value: 2 * each}}
			}
			return model.Vector{{Metric: withContainer("app"), Value: each}, {Metric: withContainer("proxy"), Value: each}}
		}
		switch {
		case strings.Contains(query, "container_cpu_usage_seconds_total"):
			return usage(0.05), nil, nil
		case strings.Contains(query, "container_memory_working_set_bytes"):
			return usage(32 << 20), nil, nil
		case strings.Contains(query, "kube_pod_container_resource_requests"):
			req := unit(0.1, 64<<20) // app
			if strings.Contains(query, "kube_pod_init_container_resource_requests") {
				switch {
				case strings.Contains(query, `kube_pod_init_container_info{`) && strings.Contains(query, `restart_policy="Always"`) && strings.Contains(query, "group_left"):
					req += unit(0.1, 64<<20) // proxy
				default:
					req += unit(0.1, 64<<20) + unit(0.05, 32<<20) // proxy and setup
				}
			}
			return model.Vector{{Metric: pod, Value: model.SampleValue(req)}}, nil, nil
		}
		return model.Vector{}, nil, nil
	}}
}

// cAdvisor's usage holds the native sidecar's with the app's, so the request
// it is a share of counts the sidecar's too, as metrics-server's does
// (TestPodRequestMap_CountsNativeSidecars), and not the finished init
// container's: 100m of 200m used read 100% of the app's request.
func TestPrometheusGetPodResourceUsage_CountsNativeSidecars(t *testing.T) {
	t.Parallel()
	var queries []string
	pc := newTestPrometheusClient(sidecarPrometheus(t, &queries))
	defer pc.Close()

	pods, err := pc.GetPodResourceUsage(context.Background(), "shop")
	if err != nil || len(pods) != 1 {
		t.Fatalf("pods %+v, err %v", pods, err)
	}
	if p := pods[0]; math.Abs(p.CPUUsagePercent-50) > 0.01 || math.Abs(p.MemoryUsagePercent-50) > 0.01 {
		t.Errorf("cpu %.1f%%, memory %.1f%% of requests, want 50%% each: 100m of 200m, 64Mi of 128Mi\nqueries: %q", p.CPUUsagePercent, p.MemoryUsagePercent, queries)
	}
}

func TestPrometheusGetSinglePodResourceUsage_CountsNativeSidecars(t *testing.T) {
	t.Parallel()
	var queries []string
	pc := newTestPrometheusClient(sidecarPrometheus(t, &queries))
	defer pc.Close()

	p, err := pc.GetSinglePodResourceUsage(context.Background(), "shop", "web-1")
	if err != nil || p == nil {
		t.Fatalf("usage %+v, err %v", p, err)
	}
	if math.Abs(p.CPUUsagePercent-50) > 0.01 || math.Abs(p.MemoryUsagePercent-50) > 0.01 {
		t.Errorf("cpu %.1f%%, memory %.1f%% of requests, want 50%% each: 100m of 200m, 64Mi of 128Mi\nqueries: %q", p.CPUUsagePercent, p.MemoryUsagePercent, queries)
	}
	want := `sum(kube_pod_container_resource_requests{namespace="shop",pod="web-1",resource="cpu"} or ` +
		`(kube_pod_init_container_resource_requests{namespace="shop",pod="web-1",resource="cpu"} * on (namespace, pod, container) group_left() ` +
		`max by (namespace, pod, container) (kube_pod_init_container_info{namespace="shop",pod="web-1",restart_policy="Always"})))`
	found := false
	for _, q := range queries {
		found = found || q == want
	}
	if !found {
		t.Errorf("no CPU request query %s among %q", want, queries)
	}
}
