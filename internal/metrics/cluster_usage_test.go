// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

// The Overview's Cluster card read "CPU 0% used, Memory 0% used" while
// metrics-server answered an empty NodeMetricsList (after a restart, or while
// it can't scrape a kubelet) and kubectl top said 65 %: an unknown figure was
// sent as 0. Prometheus without node-exporter series did the same.

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	v1 "github.com/prometheus/client_golang/api/prometheus/v1"
	"github.com/prometheus/common/model"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/kubernetes/scheme"
	fakerest "k8s.io/client-go/rest/fake"
)

// metricsServerWith is a K8sMetricsClient whose Metrics API answers items and
// whose cluster holds nodes.
func metricsServerWith(t *testing.T, items []NodeMetrics, nodes ...runtime.Object) *K8sMetricsClient {
	t.Helper()
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(NodeMetricsList{Items: items})
	}))
	t.Cleanup(ts.Close)
	client := fakerest.CreateHTTPClient(func(req *http.Request) (*http.Response, error) {
		req.URL.Scheme = "http"
		req.URL.Host = ts.Listener.Addr().String()
		return http.DefaultTransport.RoundTrip(req)
	})
	return &K8sMetricsClient{
		clientset:  fake.NewSimpleClientset(nodes...),
		restClient: &fakerest.RESTClient{NegotiatedSerializer: scheme.Codecs.WithoutConversion(), Client: client},
	}
}

func usageNode(name, cpu, memory string) *corev1.Node {
	return &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: name},
		Status: corev1.NodeStatus{Allocatable: corev1.ResourceList{
			corev1.ResourceCPU:    resource.MustParse(cpu),
			corev1.ResourceMemory: resource.MustParse(memory),
		}},
	}
}

func usageSample(name, cpu, memory string) NodeMetrics {
	return NodeMetrics{ObjectMeta: metav1.ObjectMeta{Name: name}, Usage: corev1.ResourceList{
		corev1.ResourceCPU:    resource.MustParse(cpu),
		corev1.ResourceMemory: resource.MustParse(memory),
	}}
}

func TestClusterUsage_MetricsServerWithNoNodeSamplesIsUnknown(t *testing.T) {
	t.Parallel()
	c := metricsServerWith(t, nil, usageNode("node-1", "4", "8Gi"))
	if got, err := c.GetClusterCPUUsage(context.Background()); !errors.Is(err, ErrNoClusterUsage) {
		t.Fatalf("CPU = %+v, %v; want ErrNoClusterUsage", got, err)
	}
	if got, err := c.GetClusterMemoryUsage(context.Background()); !errors.Is(err, ErrNoClusterUsage) {
		t.Fatalf("memory = %+v, %v; want ErrNoClusterUsage", got, err)
	}
}

// A sample for a node the node list doesn't have (it just left) has no
// capacity to compare with.
func TestClusterUsage_SamplesOfUnknownNodesAreUnknown(t *testing.T) {
	t.Parallel()
	c := metricsServerWith(t, []NodeMetrics{usageSample("gone", "1", "1Gi")}, usageNode("node-1", "4", "8Gi"))
	if _, err := c.GetClusterCPUUsage(context.Background()); !errors.Is(err, ErrNoClusterUsage) {
		t.Fatalf("CPU err = %v, want ErrNoClusterUsage", err)
	}
	if _, err := c.GetClusterMemoryUsage(context.Background()); !errors.Is(err, ErrNoClusterUsage) {
		t.Fatalf("memory err = %v, want ErrNoClusterUsage", err)
	}
}

// A node metrics-server hasn't scraped yet added its capacity and no use:
// 2 of 4 cores used on node-1 with node-2's 12 idle cores read 12.5 %.
func TestClusterUsage_CountsOnlyNodesWithASample(t *testing.T) {
	t.Parallel()
	c := metricsServerWith(t, []NodeMetrics{usageSample("node-1", "2", "2Gi"), {ObjectMeta: metav1.ObjectMeta{Name: "node-2"}}},
		usageNode("node-1", "4", "8Gi"), usageNode("node-2", "12", "24Gi"))
	cpu, err := c.GetClusterCPUUsage(context.Background())
	if err != nil {
		t.Fatalf("CPU: %v", err)
	}
	if cpu.CPUUsagePercent != 50 {
		t.Errorf("CPU = %v %%, want 50 (node-1 only)", cpu.CPUUsagePercent)
	}
	memory, err := c.GetClusterMemoryUsage(context.Background())
	if err != nil {
		t.Fatalf("memory: %v", err)
	}
	if memory.MemoryUsagePercent != 25 {
		t.Errorf("memory = %v %%, want 25 (node-1 only)", memory.MemoryUsagePercent)
	}
}

func TestClusterUsage_PrometheusWithNoSeriesIsUnknown(t *testing.T) {
	t.Parallel()
	for name, answer := range map[string]model.Value{
		"empty vector": model.Vector{},
		"NaN":          model.Vector{{Value: model.SampleValue(math.NaN())}},
		"+Inf":         model.Vector{{Value: model.SampleValue(math.Inf(1))}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			pc := newTestPrometheusClient(&mockV1API{QueryFunc: func(context.Context, string, time.Time, ...v1.Option) (model.Value, v1.Warnings, error) {
				return answer, nil, nil
			}})
			defer pc.Close()
			if got, err := pc.GetClusterCPUUsage(context.Background()); !errors.Is(err, ErrNoClusterUsage) {
				t.Errorf("CPU = %+v, %v; want ErrNoClusterUsage", got, err)
			}
			if got, err := pc.GetClusterMemoryUsage(context.Background()); !errors.Is(err, ErrNoClusterUsage) {
				t.Errorf("memory = %+v, %v; want ErrNoClusterUsage", got, err)
			}
		})
	}
}

// 0 % from a real series is a figure, and stays one.
func TestClusterUsage_PrometheusZeroIsAFigure(t *testing.T) {
	t.Parallel()
	pc := newTestPrometheusClient(&mockV1API{QueryFunc: func(context.Context, string, time.Time, ...v1.Option) (model.Value, v1.Warnings, error) {
		return model.Vector{{Value: 0}}, nil, nil
	}})
	defer pc.Close()
	got, err := pc.GetClusterCPUUsage(context.Background())
	if err != nil || got.CPUUsagePercent != 0 {
		t.Fatalf("CPU = %+v, %v; want 0 %%", got, err)
	}
}
