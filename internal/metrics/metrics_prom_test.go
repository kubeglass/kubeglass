// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	v1 "github.com/prometheus/client_golang/api/prometheus/v1"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/common/model"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/kubernetes/scheme"
	fakerest "k8s.io/client-go/rest/fake"
)

// mockV1API - mock implementation of v1.API for PrometheusClient tests.
// Only Query and QueryRange are used by PrometheusClient.

type mockV1API struct {
	v1.API // embed to satisfy interface; unused methods panic

	QueryFunc      func(ctx context.Context, query string, ts time.Time, opts ...v1.Option) (model.Value, v1.Warnings, error)
	QueryRangeFunc func(ctx context.Context, query string, r v1.Range, opts ...v1.Option) (model.Value, v1.Warnings, error)
}

func (m *mockV1API) Query(ctx context.Context, query string, ts time.Time, opts ...v1.Option) (model.Value, v1.Warnings, v1.Infos, error) {
	if m.QueryFunc != nil {
		v, w, err := m.QueryFunc(ctx, query, ts, opts...)
		return v, w, nil, err
	}
	return model.Vector{}, nil, nil, nil
}

func (m *mockV1API) QueryRange(ctx context.Context, query string, r v1.Range, opts ...v1.Option) (model.Value, v1.Warnings, v1.Infos, error) {
	if m.QueryRangeFunc != nil {
		v, w, err := m.QueryRangeFunc(ctx, query, r, opts...)
		return v, w, nil, err
	}
	return model.Matrix{}, nil, nil, nil
}

// newTestPrometheusClient constructs a PrometheusClient with an injected
// mock API. This bypasses NewPrometheusClient's auto-discovery.
func newTestPrometheusClient(api v1.API) *PrometheusClient {
	ctx := context.Background()
	return &PrometheusClient{
		api:     api,
		cache:   NewCache(ctx, 5*time.Second, 100),
		breaker: NewCircuitBreaker(5, 30*time.Second),
		baseURL: "http://test-prometheus:9090",
	}
}

// PrometheusClient.Source / Close / CircuitBreakerState

func TestPrometheusClient_Source(t *testing.T) {
	t.Parallel()
	pc := newTestPrometheusClient(&mockV1API{})
	defer pc.Close()
	if got := pc.Source(); got != "prometheus" {
		t.Errorf("Source() = %q, want %q", got, "prometheus")
	}
}

func TestPrometheusClient_CircuitBreakerState(t *testing.T) {
	t.Parallel()
	pc := newTestPrometheusClient(&mockV1API{})
	defer pc.Close()
	if got := pc.CircuitBreakerState(); got != "closed" {
		t.Errorf("CircuitBreakerState() = %q, want %q", got, "closed")
	}
}

func TestPrometheusClient_Close(t *testing.T) {
	t.Parallel()
	pc := newTestPrometheusClient(&mockV1API{})
	pc.Close() // should not panic
}

// QueryInstant

func TestPrometheusClient_QueryInstant_Success(t *testing.T) {
	t.Parallel()
	expected := model.Vector{
		{Value: 42, Metric: model.Metric{"__name__": "up"}},
	}
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, query string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			return expected, nil, nil
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	result, err := pc.QueryInstant(context.Background(), "up")
	if err != nil {
		t.Fatalf("QueryInstant: %v", err)
	}
	vec, ok := result.(model.Vector)
	if !ok {
		t.Fatalf("expected model.Vector, got %T", result)
	}
	if len(vec) != 1 || float64(vec[0].Value) != 42 {
		t.Errorf("unexpected result: %v", vec)
	}
}

func TestPrometheusClient_QueryInstant_CacheHit(t *testing.T) {
	t.Parallel()
	calls := 0
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, _ string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			calls++
			return model.Vector{{Value: 1}}, nil, nil
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	ctx := context.Background()
	_, _ = pc.QueryInstant(ctx, "test_query")
	_, _ = pc.QueryInstant(ctx, "test_query") // should hit cache
	if calls != 1 {
		t.Errorf("expected 1 API call (cached), got %d", calls)
	}
}

func TestPrometheusClient_QueryInstant_Error(t *testing.T) {
	t.Parallel()
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, _ string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			return nil, nil, fmt.Errorf("prometheus unavailable")
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	_, err := pc.QueryInstant(context.Background(), "bad_query")
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	if !strings.Contains(err.Error(), "prometheus unavailable") {
		t.Errorf("unexpected error: %v", err)
	}
}

func TestPrometheusClient_QueryInstant_CircuitBreakerTrips(t *testing.T) {
	t.Parallel()
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, _ string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			return nil, nil, fmt.Errorf("fail")
		},
	}
	pc := &PrometheusClient{
		api:     mock,
		cache:   NewCache(context.Background(), 5*time.Second, 100),
		breaker: NewCircuitBreaker(2, time.Hour), // low threshold, long cooldown
		baseURL: "http://test:9090",
	}
	defer pc.Close()

	ctx := context.Background()
	// Trip the circuit breaker with 2 failures.
	_, _ = pc.QueryInstant(ctx, "q1")
	_, _ = pc.QueryInstant(ctx, "q2")

	// Third call should be rejected by circuit breaker.
	_, err := pc.QueryInstant(ctx, "q3")
	if err == nil {
		t.Fatal("expected circuit breaker error")
	}
	if !strings.Contains(err.Error(), "circuit breaker") {
		t.Errorf("expected circuit breaker error, got: %v", err)
	}
}

func TestPrometheusClient_QueryInstant_WithWarnings(t *testing.T) {
	t.Parallel()
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, _ string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			return model.Vector{{Value: 1}}, v1.Warnings{"some warning"}, nil
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	result, err := pc.QueryInstant(context.Background(), "up")
	if err != nil {
		t.Fatalf("QueryInstant: %v", err)
	}
	// Warnings are logged, not returned - but should not prevent success.
	if result == nil {
		t.Fatal("expected non-nil result despite warnings")
	}
}

// QueryRange

func TestPrometheusClient_QueryRange_Success(t *testing.T) {
	t.Parallel()
	now := time.Now()
	expected := model.Matrix{
		{
			Metric: model.Metric{"instance": "node-1"},
			Values: []model.SamplePair{
				{Timestamp: model.TimeFromUnix(now.Unix()), Value: 50},
				{Timestamp: model.TimeFromUnix(now.Add(time.Minute).Unix()), Value: 55},
			},
		},
	}
	mock := &mockV1API{
		QueryRangeFunc: func(_ context.Context, _ string, _ v1.Range, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			return expected, nil, nil
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	series, err := pc.QueryRange(context.Background(), "rate(cpu[5m])", now.Add(-time.Hour), now, time.Minute)
	if err != nil {
		t.Fatalf("QueryRange: %v", err)
	}
	if len(series) != 1 {
		t.Fatalf("expected 1 series, got %d", len(series))
	}
	if series[0].Labels["instance"] != "node-1" {
		t.Errorf("labels = %v, want instance=node-1", series[0].Labels)
	}
	if len(series[0].Points) != 2 {
		t.Errorf("expected 2 points, got %d", len(series[0].Points))
	}
}

func TestPrometheusClient_QueryRange_Error(t *testing.T) {
	t.Parallel()
	mock := &mockV1API{
		QueryRangeFunc: func(_ context.Context, _ string, _ v1.Range, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			return nil, nil, fmt.Errorf("range error")
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	_, err := pc.QueryRange(context.Background(), "q", time.Now().Add(-time.Hour), time.Now(), time.Minute)
	if err == nil {
		t.Fatal("expected error")
	}
}

func TestPrometheusClient_QueryRange_CacheHit(t *testing.T) {
	t.Parallel()
	calls := 0
	mock := &mockV1API{
		QueryRangeFunc: func(_ context.Context, _ string, _ v1.Range, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			calls++
			return model.Matrix{}, nil, nil
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	ctx := context.Background()
	start := time.Unix(1000, 0)
	end := time.Unix(2000, 0)
	step := time.Minute
	_, _ = pc.QueryRange(ctx, "q", start, end, step)
	_, _ = pc.QueryRange(ctx, "q", start, end, step) // cache hit
	if calls != 1 {
		t.Errorf("expected 1 API call, got %d", calls)
	}
}

// GetClusterCPUUsage

func TestPrometheusClient_GetClusterCPUUsage(t *testing.T) {
	t.Parallel()
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, query string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			// Return 75% CPU usage.
			return model.Vector{{Value: 75.5}}, nil, nil
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	result, err := pc.GetClusterCPUUsage(context.Background())
	if err != nil {
		t.Fatalf("GetClusterCPUUsage: %v", err)
	}
	if result.CPUUsagePercent != 75.5 {
		t.Errorf("CPUUsagePercent = %f, want 75.5", result.CPUUsagePercent)
	}
}

func TestPrometheusClient_GetClusterCPUUsage_Error(t *testing.T) {
	t.Parallel()
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, _ string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			return nil, nil, fmt.Errorf("down")
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	_, err := pc.GetClusterCPUUsage(context.Background())
	if err == nil {
		t.Fatal("expected error")
	}
}

// GetClusterMemoryUsage

func TestPrometheusClient_GetClusterMemoryUsage(t *testing.T) {
	t.Parallel()
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, _ string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			return model.Vector{{Value: 62.3}}, nil, nil
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	result, err := pc.GetClusterMemoryUsage(context.Background())
	if err != nil {
		t.Fatalf("GetClusterMemoryUsage: %v", err)
	}
	if result.MemoryUsagePercent != 62.3 {
		t.Errorf("MemoryUsagePercent = %f, want 62.3", result.MemoryUsagePercent)
	}
}

// GetNodeResourceUsage

func TestPrometheusClient_GetNodeResourceUsage(t *testing.T) {
	t.Parallel()
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, query string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			if strings.Contains(query, "cpu") {
				return model.Vector{
					{Value: 45, Metric: model.Metric{"instance": "node-1"}},
					{Value: 60, Metric: model.Metric{"instance": "node-2"}},
				}, nil, nil
			}
			if strings.Contains(query, "MemAvailable") {
				return model.Vector{
					{Value: 30, Metric: model.Metric{"instance": "node-1"}},
					{Value: 55, Metric: model.Metric{"instance": "node-2"}},
				}, nil, nil
			}
			if strings.Contains(query, "filesystem") {
				return model.Vector{
					{Value: 20, Metric: model.Metric{"instance": "node-1"}},
				}, nil, nil
			}
			return model.Vector{}, nil, nil
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	nodes, err := pc.GetNodeResourceUsage(context.Background())
	if err != nil {
		t.Fatalf("GetNodeResourceUsage: %v", err)
	}
	if len(nodes) < 1 {
		t.Fatal("expected at least 1 node")
	}
}

func TestPrometheusClient_GetNodeResourceUsage_Error(t *testing.T) {
	t.Parallel()
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, _ string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			return nil, nil, fmt.Errorf("fail")
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	_, err := pc.GetNodeResourceUsage(context.Background())
	if err == nil {
		t.Fatal("expected error")
	}
}

// GetPodResourceUsage

func TestPrometheusClient_GetPodResourceUsage(t *testing.T) {
	t.Parallel()
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, query string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			if strings.Contains(query, "cpu_usage") {
				return model.Vector{
					{Value: 0.5, Metric: model.Metric{"namespace": "default", "pod": "web-1"}},
				}, nil, nil
			}
			if strings.Contains(query, "memory_working_set") {
				return model.Vector{
					{Value: 1024 * 1024 * 100, Metric: model.Metric{"namespace": "default", "pod": "web-1"}},
				}, nil, nil
			}
			if strings.Contains(query, "resource_requests") && strings.Contains(query, "cpu") {
				return model.Vector{
					{Value: 1.0, Metric: model.Metric{"namespace": "default", "pod": "web-1"}},
				}, nil, nil
			}
			if strings.Contains(query, "resource_requests") && strings.Contains(query, "memory") {
				return model.Vector{
					{Value: 1024 * 1024 * 256, Metric: model.Metric{"namespace": "default", "pod": "web-1"}},
				}, nil, nil
			}
			return model.Vector{}, nil, nil
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	pods, err := pc.GetPodResourceUsage(context.Background(), "default")
	if err != nil {
		t.Fatalf("GetPodResourceUsage: %v", err)
	}
	if len(pods) == 0 {
		t.Fatal("expected at least 1 pod")
	}
	for _, p := range pods {
		if p.PodName == "web-1" {
			if p.CPUCores != 0.5 {
				t.Errorf("CPUCores = %f, want 0.5", p.CPUCores)
			}
			if p.CPUUsagePercent == 0 {
				t.Error("expected non-zero CPUUsagePercent")
			}
		}
	}
}

func TestPrometheusClient_GetPodResourceUsage_PerContainer(t *testing.T) {
	t.Parallel()
	sample := func(container string, v float64) *model.Sample {
		return &model.Sample{Value: model.SampleValue(v), Metric: model.Metric{"namespace": "shop", "pod": "web-1", "container": model.LabelValue(container)}}
	}
	var mu sync.Mutex
	var usageQueries []string
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, query string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			switch {
			case strings.Contains(query, "cpu_usage"):
				mu.Lock()
				usageQueries = append(usageQueries, query)
				mu.Unlock()
				return model.Vector{sample("app", 0.4), sample("proxy", 0.01)}, nil, nil
			case strings.Contains(query, "memory_working_set"):
				return model.Vector{sample("app", 400), sample("proxy", 20)}, nil, nil
			}
			return model.Vector{}, nil, nil
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	pods, err := pc.GetPodResourceUsage(context.Background(), "shop")
	if err != nil {
		t.Fatalf("GetPodResourceUsage: %v", err)
	}
	if len(pods) != 1 {
		t.Fatalf("want 1 pod, got %d", len(pods))
	}
	p := pods[0]
	if math.Abs(p.CPUCores-0.41) > 1e-9 || p.MemoryBytes != 420 {
		t.Errorf("pod total = %v cores, %v bytes; want 0.41 and 420", p.CPUCores, p.MemoryBytes)
	}
	slices.SortFunc(p.Containers, func(a, b ContainerUsage) int { return strings.Compare(a.Name, b.Name) })
	want := []ContainerUsage{{Name: "app", CPUCores: 0.4, MemoryBytes: 400}, {Name: "proxy", CPUCores: 0.01, MemoryBytes: 20}}
	if !reflect.DeepEqual(p.Containers, want) {
		t.Errorf("Containers = %+v, want %+v", p.Containers, want)
	}
	if len(usageQueries) != 1 || !strings.Contains(usageQueries[0], "sum by (namespace, pod, container)") {
		t.Errorf("CPU query should sum by container, got %v", usageQueries)
	}
}

func TestPrometheusClient_GetPodResourceUsage_AllNamespaces(t *testing.T) {
	t.Parallel()
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, _ string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			return model.Vector{}, nil, nil
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	pods, err := pc.GetPodResourceUsage(context.Background(), "")
	if err != nil {
		t.Fatalf("GetPodResourceUsage: %v", err)
	}
	if pods == nil {
		t.Fatal("expected non-nil result")
	}
}

func TestPrometheusClient_GetPodResourceUsage_InvalidNamespace(t *testing.T) {
	t.Parallel()
	pc := newTestPrometheusClient(&mockV1API{})
	defer pc.Close()

	_, err := pc.GetPodResourceUsage(context.Background(), "ns{injection}")
	if err == nil {
		t.Fatal("expected sanitization error for invalid namespace")
	}
}

// GetSinglePodResourceUsage

func TestPrometheusClient_GetSinglePodResourceUsage(t *testing.T) {
	t.Parallel()
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, query string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			if strings.Contains(query, "cpu_usage") {
				return model.Vector{{Value: 0.25}}, nil, nil
			}
			if strings.Contains(query, "memory_working_set") {
				return model.Vector{{Value: 1024 * 1024 * 50}}, nil, nil
			}
			if strings.Contains(query, "resource_requests") && strings.Contains(query, "cpu") {
				return model.Vector{{Value: 0.5}}, nil, nil
			}
			if strings.Contains(query, "resource_requests") && strings.Contains(query, "memory") {
				return model.Vector{{Value: 1024 * 1024 * 100}}, nil, nil
			}
			return model.Vector{}, nil, nil
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	pod, err := pc.GetSinglePodResourceUsage(context.Background(), "default", "web-1")
	if err != nil {
		t.Fatalf("GetSinglePodResourceUsage: %v", err)
	}
	if pod == nil {
		t.Fatal("expected non-nil pod")
	}
	if pod.CPUCores != 0.25 {
		t.Errorf("CPUCores = %f, want 0.25", pod.CPUCores)
	}
	if pod.CPUUsagePercent != 50 {
		t.Errorf("CPUUsagePercent = %f, want 50", pod.CPUUsagePercent)
	}
}

func TestPrometheusClient_GetSinglePodResourceUsage_NoMetrics(t *testing.T) {
	t.Parallel()
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, _ string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			return model.Vector{}, nil, nil // empty results
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	pod, err := pc.GetSinglePodResourceUsage(context.Background(), "default", "missing-pod")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if pod != nil {
		t.Errorf("expected nil for pod with no metrics, got %+v", pod)
	}
}

func TestPrometheusClient_GetSinglePodResourceUsage_InvalidPodName(t *testing.T) {
	t.Parallel()
	pc := newTestPrometheusClient(&mockV1API{})
	defer pc.Close()

	_, err := pc.GetSinglePodResourceUsage(context.Background(), "default", "pod{inject}")
	if err == nil {
		t.Fatal("expected sanitization error")
	}
}

// GetContainerResourceUsage

func TestPrometheusClient_GetContainerResourceUsage(t *testing.T) {
	t.Parallel()
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, query string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			if strings.Contains(query, "cpu_usage") {
				return model.Vector{
					{Value: 0.1, Metric: model.Metric{"container": "app"}},
					{Value: 0.05, Metric: model.Metric{"container": "sidecar"}},
				}, nil, nil
			}
			if strings.Contains(query, "memory_working_set") {
				return model.Vector{
					{Value: 1024 * 1024, Metric: model.Metric{"container": "app"}},
				}, nil, nil
			}
			if strings.Contains(query, "resource_limits") && strings.Contains(query, "cpu") {
				return model.Vector{
					{Value: 0.5, Metric: model.Metric{"container": "app"}},
				}, nil, nil
			}
			if strings.Contains(query, "resource_limits") && strings.Contains(query, "memory") {
				return model.Vector{
					{Value: 1024 * 1024 * 10, Metric: model.Metric{"container": "app"}},
				}, nil, nil
			}
			return model.Vector{}, nil, nil
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	containers, err := pc.GetContainerResourceUsage(context.Background(), "default", "web-1")
	if err != nil {
		t.Fatalf("GetContainerResourceUsage: %v", err)
	}
	if len(containers) < 1 {
		t.Fatal("expected at least 1 container")
	}
	found := false
	for _, c := range containers {
		if c.ContainerName == "app" {
			found = true
			if c.CPUCores != 0.1 {
				t.Errorf("app CPUCores = %f, want 0.1", c.CPUCores)
			}
			if c.CPUUsagePercent != 20 {
				t.Errorf("app CPUUsagePercent = %f, want 20", c.CPUUsagePercent)
			}
		}
	}
	if !found {
		t.Error("container 'app' not found in results")
	}
}

func TestPrometheusClient_GetContainerResourceUsage_InvalidNamespace(t *testing.T) {
	t.Parallel()
	pc := newTestPrometheusClient(&mockV1API{})
	defer pc.Close()

	_, err := pc.GetContainerResourceUsage(context.Background(), "ns[bad]", "pod")
	if err == nil {
		t.Fatal("expected sanitization error")
	}
}

// GetNamespaceResourceQuotas

func TestPrometheusClient_GetNamespaceResourceQuotas(t *testing.T) {
	t.Parallel()
	mock := &mockV1API{
		QueryFunc: func(_ context.Context, query string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			if strings.Contains(query, `type="hard"`) {
				return model.Vector{
					{Value: 4, Metric: model.Metric{"resource": "requests.cpu"}},
					{Value: 8 * 1024 * 1024 * 1024, Metric: model.Metric{"resource": "requests.memory"}},
					{Value: 8, Metric: model.Metric{"resource": "limits.cpu"}},
					{Value: 16 * 1024 * 1024 * 1024, Metric: model.Metric{"resource": "limits.memory"}},
				}, nil, nil
			}
			if strings.Contains(query, `type="used"`) {
				return model.Vector{
					{Value: 2, Metric: model.Metric{"resource": "requests.cpu"}},
					{Value: 4 * 1024 * 1024 * 1024, Metric: model.Metric{"resource": "requests.memory"}},
					{Value: 3, Metric: model.Metric{"resource": "limits.cpu"}},
					{Value: 6 * 1024 * 1024 * 1024, Metric: model.Metric{"resource": "limits.memory"}},
				}, nil, nil
			}
			return model.Vector{}, nil, nil
		},
	}
	pc := newTestPrometheusClient(mock)
	defer pc.Close()

	quota, err := pc.GetNamespaceResourceQuotas(context.Background(), "prod")
	if err != nil {
		t.Fatalf("GetNamespaceResourceQuotas: %v", err)
	}
	if quota.Namespace != "prod" {
		t.Errorf("Namespace = %q, want prod", quota.Namespace)
	}
	if quota.CPURequestQuota != 4 {
		t.Errorf("CPURequestQuota = %f, want 4", quota.CPURequestQuota)
	}
	if quota.CPURequestUsed != 2 {
		t.Errorf("CPURequestUsed = %f, want 2", quota.CPURequestUsed)
	}
	if quota.CPULimitQuota != 8 {
		t.Errorf("CPULimitQuota = %f, want 8", quota.CPULimitQuota)
	}
	if quota.CPULimitUsed != 3 {
		t.Errorf("CPULimitUsed = %f, want 3", quota.CPULimitUsed)
	}
}

func TestPrometheusClient_GetNamespaceResourceQuotas_InvalidNamespace(t *testing.T) {
	t.Parallel()
	pc := newTestPrometheusClient(&mockV1API{})
	defer pc.Close()

	_, err := pc.GetNamespaceResourceQuotas(context.Background(), "ns|bad")
	if err == nil {
		t.Fatal("expected sanitization error")
	}
}

// scalarFromVector

func TestScalarFromVector(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name   string
		input  model.Value
		want   float64
		wantOK bool
	}{
		{
			name:   "vector with one element",
			input:  model.Vector{{Value: 42.5}},
			want:   42.5,
			wantOK: true,
		},
		{
			name:   "vector with multiple elements returns first",
			input:  model.Vector{{Value: 10}, {Value: 20}},
			want:   10,
			wantOK: true,
		},
		{
			name:   "empty vector",
			input:  model.Vector{},
			want:   0,
			wantOK: false,
		},
		{
			name:   "scalar value",
			input:  &model.Scalar{Value: 99},
			want:   99,
			wantOK: true,
		},
		{
			name:   "matrix returns 0",
			input:  model.Matrix{},
			want:   0,
			wantOK: false,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, gotOK := scalarFromVector(tc.input)
			if got != tc.want {
				t.Errorf("scalarFromVector() value = %f, want %f", got, tc.want)
			}
			if gotOK != tc.wantOK {
				t.Errorf("scalarFromVector() ok = %v, want %v", gotOK, tc.wantOK)
			}
		})
	}
}

// matrixToTimeSeries

func TestMatrixToTimeSeries(t *testing.T) {
	t.Parallel()
	now := time.Now()
	matrix := model.Matrix{
		{
			Metric: model.Metric{"instance": "node-1", "job": "prometheus"},
			Values: []model.SamplePair{
				{Timestamp: model.TimeFromUnix(now.Unix()), Value: 10},
				{Timestamp: model.TimeFromUnix(now.Add(time.Minute).Unix()), Value: 20},
			},
		},
	}

	series := matrixToTimeSeries(matrix)
	if len(series) != 1 {
		t.Fatalf("expected 1 series, got %d", len(series))
	}
	if series[0].Labels["instance"] != "node-1" {
		t.Errorf("instance label = %q, want node-1", series[0].Labels["instance"])
	}
	if len(series[0].Points) != 2 {
		t.Errorf("expected 2 points, got %d", len(series[0].Points))
	}
	if series[0].Points[0].Value != 10 {
		t.Errorf("first point value = %f, want 10", series[0].Points[0].Value)
	}
}

func TestMatrixToTimeSeries_NonMatrix(t *testing.T) {
	t.Parallel()
	series := matrixToTimeSeries(model.Vector{})
	if series != nil {
		t.Errorf("expected nil for non-matrix, got %v", series)
	}
}

func TestMatrixToTimeSeries_Empty(t *testing.T) {
	t.Parallel()
	series := matrixToTimeSeries(model.Matrix{})
	if len(series) != 0 {
		t.Errorf("expected 0 series, got %d", len(series))
	}
}

// AlertManager tests

func TestAlertManager_GetFiringAlerts_Empty(t *testing.T) {
	t.Parallel()
	am := &AlertManager{
		alerts: make([]Alert, 0),
		stopCh: make(chan struct{}),
	}

	alerts := am.GetFiringAlerts()
	if len(alerts) != 0 {
		t.Errorf("expected 0 alerts, got %d", len(alerts))
	}
}

func TestAlertManager_GetFiringAlerts_ReturnsCopy(t *testing.T) {
	t.Parallel()
	am := &AlertManager{
		alerts: []Alert{
			{Name: "TestAlert", Severity: SeverityWarning},
		},
		stopCh: make(chan struct{}),
	}

	alerts := am.GetFiringAlerts()
	alerts[0].Name = "Modified"
	// Original should be unchanged.
	if am.alerts[0].Name != "TestAlert" {
		t.Error("GetFiringAlerts should return a copy, not a reference")
	}
}

func TestAlertManager_GetAlertsBySeverity(t *testing.T) {
	t.Parallel()
	am := &AlertManager{
		alerts: []Alert{
			{Name: "C1", Severity: SeverityCritical},
			{Name: "W1", Severity: SeverityWarning},
			{Name: "C2", Severity: SeverityCritical},
		},
		stopCh: make(chan struct{}),
	}

	got := am.GetAlertsBySeverity(SeverityCritical)
	if len(got) != 2 {
		t.Errorf("expected 2 critical alerts, got %d", len(got))
	}
}

func TestAlertManager_Refresh_Success(t *testing.T) {
	t.Parallel()

	type alertStatus struct {
		State string `json:"state"`
	}
	type fakeAlert struct {
		Labels      map[string]string `json:"labels"`
		Annotations map[string]string `json:"annotations"`
		StartsAt    time.Time         `json:"startsAt"`
		Fingerprint string            `json:"fingerprint"`
		Status      alertStatus       `json:"status"`
	}

	// Set up a fake Alertmanager server.
	alerts := []fakeAlert{
		{
			Labels:      map[string]string{"alertname": "HighMemory", "severity": "critical", "namespace": "prod"},
			Annotations: map[string]string{"message": "Memory is high"},
			StartsAt:    time.Now(),
			Fingerprint: "fp1",
			Status:      alertStatus{State: "active"},
		},
		{
			Labels:      map[string]string{"alertname": "DiskFull", "severity": "warning"},
			Annotations: map[string]string{"summary": "Disk is full"},
			Fingerprint: "fp2",
			Status:      alertStatus{State: "active"},
		},
		{
			Labels:      map[string]string{"alertname": "Silenced", "severity": "info"},
			Fingerprint: "fp3",
			Status:      alertStatus{State: "suppressed"},
		},
	}

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(alerts)
	}))
	defer server.Close()

	am := &AlertManager{
		endpoint: staticEndpoint(server.URL, server.Client()),
		alerts:   make([]Alert, 0),
		stopCh:   make(chan struct{}),
	}

	if err := am.Refresh(context.Background()); err != nil {
		t.Fatalf("Refresh: %v", err)
	}

	// 2 active alerts (suppressed should be excluded).
	if len(am.alerts) != 2 {
		t.Fatalf("expected 2 alerts, got %d", len(am.alerts))
	}
	// Should be sorted - critical first.
	if am.alerts[0].Severity != SeverityCritical {
		t.Errorf("first alert severity = %q, want critical", am.alerts[0].Severity)
	}
}

func TestAlertManager_Refresh_EmptyURL(t *testing.T) {
	t.Parallel()
	am := &AlertManager{
		endpoint: staticEndpoint("", http.DefaultClient),
		alerts:   make([]Alert, 0),
		stopCh:   make(chan struct{}),
	}

	// No Alertmanager is not an error; there are simply no alerts.
	if err := am.Refresh(context.Background()); err != nil {
		t.Fatalf("Refresh with no Alertmanager: %v", err)
	}
	if len(am.alerts) != 0 {
		t.Errorf("alerts = %v, want none", am.alerts)
	}
}

func TestAlertManager_Refresh_ServerError(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()

	am := &AlertManager{
		endpoint: staticEndpoint(server.URL, server.Client()),
		alerts:   make([]Alert, 0),
		stopCh:   make(chan struct{}),
	}

	err := am.Refresh(context.Background())
	if err == nil {
		t.Fatal("expected error for server error")
	}
}

func TestAlertManager_Refresh_InvalidJSON(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("not json"))
	}))
	defer server.Close()

	am := &AlertManager{
		endpoint: staticEndpoint(server.URL, server.Client()),
		alerts:   make([]Alert, 0),
		stopCh:   make(chan struct{}),
	}

	err := am.Refresh(context.Background())
	if err == nil {
		t.Fatal("expected error for invalid JSON")
	}
}

// K8sMetricsClient helper tests

func TestNodeAllocatableMap(t *testing.T) {
	t.Parallel()
	nodes := &corev1.NodeList{
		Items: []corev1.Node{
			{
				ObjectMeta: metav1.ObjectMeta{Name: "node-1"},
				Status: corev1.NodeStatus{
					Allocatable: corev1.ResourceList{
						corev1.ResourceCPU:    resource.MustParse("4"),
						corev1.ResourceMemory: resource.MustParse("8Gi"),
					},
				},
			},
			{
				ObjectMeta: metav1.ObjectMeta{Name: "node-2"},
				Status: corev1.NodeStatus{
					Allocatable: corev1.ResourceList{
						corev1.ResourceCPU:    resource.MustParse("8"),
						corev1.ResourceMemory: resource.MustParse("16Gi"),
					},
				},
			},
		},
	}

	m := nodeAllocatableMap(nodes)
	if len(m) != 2 {
		t.Fatalf("expected 2 entries, got %d", len(m))
	}
	if m["node-1"].cpu != 4000 {
		t.Errorf("node-1 cpu = %d milliCPU, want 4000", m["node-1"].cpu)
	}
	if m["node-2"].cpu != 8000 {
		t.Errorf("node-2 cpu = %d milliCPU, want 8000", m["node-2"].cpu)
	}
}

func TestPodRequestMap(t *testing.T) {
	t.Parallel()
	pods := &corev1.PodList{
		Items: []corev1.Pod{
			{
				ObjectMeta: metav1.ObjectMeta{Name: "web-1", Namespace: "default"},
				Spec: corev1.PodSpec{
					Containers: []corev1.Container{
						{
							Resources: corev1.ResourceRequirements{
								Requests: corev1.ResourceList{
									corev1.ResourceCPU:    resource.MustParse("500m"),
									corev1.ResourceMemory: resource.MustParse("256Mi"),
								},
							},
						},
						{
							Resources: corev1.ResourceRequirements{
								Requests: corev1.ResourceList{
									corev1.ResourceCPU:    resource.MustParse("250m"),
									corev1.ResourceMemory: resource.MustParse("128Mi"),
								},
							},
						},
					},
				},
			},
		},
	}

	m := podRequestMap(pods)
	key := "default/web-1"
	if m[key].cpu != 750 {
		t.Errorf("cpu = %d milliCPU, want 750", m[key].cpu)
	}
}

func TestPodRequestMap_Nil(t *testing.T) {
	t.Parallel()
	m := podRequestMap(nil)
	if m != nil {
		t.Errorf("expected nil, got %v", m)
	}
}

// K8sMetricsClient.Source

func TestK8sMetricsClient_Source(t *testing.T) {
	t.Parallel()
	c := &K8sMetricsClient{}
	if got := c.Source(); got != "metrics-server" {
		t.Errorf("Source() = %q, want metrics-server", got)
	}
}

// K8sMetricsClient - integration with fake clientset for listPods

func TestK8sMetricsClient_ListPods(t *testing.T) {
	t.Parallel()
	clientset := fake.NewSimpleClientset(
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "pod-1", Namespace: "default"},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "pod-2", Namespace: "default"},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "pod-3", Namespace: "other"},
		},
	)

	c := &K8sMetricsClient{clientset: clientset}

	// List specific namespace.
	pods, err := c.listPods(context.Background(), "default")
	if err != nil {
		t.Fatalf("listPods: %v", err)
	}
	if len(pods.Items) != 2 {
		t.Errorf("expected 2 pods in default, got %d", len(pods.Items))
	}

	// List all namespaces.
	allPods, err := c.listPods(context.Background(), "")
	if err != nil {
		t.Fatalf("listPods all: %v", err)
	}
	if len(allPods.Items) != 3 {
		t.Errorf("expected 3 pods total, got %d", len(allPods.Items))
	}
}

// Heatmap generator tests with mock Prometheus

func TestRegisterMetricsWithRegisterer(t *testing.T) {
	t.Parallel()
	// Use a fresh prometheus registry for test isolation.
	reg := prometheus.NewRegistry()
	// Should not panic.
	RegisterMetricsWithRegisterer(reg)
}

// K8sMetricsClient - full provider tests using fake REST client + httptest

func TestK8sMetricsClient_GetClusterCPUUsage(t *testing.T) {
	t.Parallel()

	nodeMetrics := NodeMetricsList{
		Items: []NodeMetrics{
			{
				ObjectMeta: metav1.ObjectMeta{Name: "node-1"},
				Usage: corev1.ResourceList{
					corev1.ResourceCPU: resource.MustParse("2000m"),
				},
			},
			{
				ObjectMeta: metav1.ObjectMeta{Name: "node-2"},
				Usage: corev1.ResourceList{
					corev1.ResourceCPU: resource.MustParse("3000m"),
				},
			},
		},
	}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(nodeMetrics)
	})

	// Fake clientset with nodes that have allocatable resources.
	clientset := fake.NewSimpleClientset(
		&corev1.Node{
			ObjectMeta: metav1.ObjectMeta{Name: "node-1"},
			Status: corev1.NodeStatus{
				Allocatable: corev1.ResourceList{
					corev1.ResourceCPU: resource.MustParse("4"),
				},
			},
		},
		&corev1.Node{
			ObjectMeta: metav1.ObjectMeta{Name: "node-2"},
			Status: corev1.NodeStatus{
				Allocatable: corev1.ResourceList{
					corev1.ResourceCPU: resource.MustParse("8"),
				},
			},
		},
	)

	ts := httptest.NewServer(handler)
	defer ts.Close()

	fakeClient := fakerest.CreateHTTPClient(func(req *http.Request) (*http.Response, error) {
		req.URL.Scheme = "http"
		req.URL.Host = ts.Listener.Addr().String()
		return http.DefaultTransport.RoundTrip(req)
	})

	c := &K8sMetricsClient{
		clientset: clientset,
		restClient: &fakerest.RESTClient{
			NegotiatedSerializer: scheme.Codecs.WithoutConversion(),
			Client:               fakeClient,
		},
	}

	result, err := c.GetClusterCPUUsage(context.Background())
	if err != nil {
		t.Fatalf("GetClusterCPUUsage: %v", err)
	}
	// 5000m / 12000m = 41.67%
	if result.CPUUsagePercent < 40 || result.CPUUsagePercent > 43 {
		t.Errorf("CPUUsagePercent = %f, want ~41.67", result.CPUUsagePercent)
	}
}

func TestK8sMetricsClient_GetClusterMemoryUsage(t *testing.T) {
	t.Parallel()

	nodeMetrics := NodeMetricsList{
		Items: []NodeMetrics{
			{
				ObjectMeta: metav1.ObjectMeta{Name: "node-1"},
				Usage: corev1.ResourceList{
					corev1.ResourceMemory: resource.MustParse("4Gi"),
				},
			},
		},
	}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(nodeMetrics)
	})

	clientset := fake.NewSimpleClientset(
		&corev1.Node{
			ObjectMeta: metav1.ObjectMeta{Name: "node-1"},
			Status: corev1.NodeStatus{
				Allocatable: corev1.ResourceList{
					corev1.ResourceMemory: resource.MustParse("8Gi"),
				},
			},
		},
	)

	ts := httptest.NewServer(handler)
	defer ts.Close()

	fakeClient := fakerest.CreateHTTPClient(func(req *http.Request) (*http.Response, error) {
		req.URL.Scheme = "http"
		req.URL.Host = ts.Listener.Addr().String()
		return http.DefaultTransport.RoundTrip(req)
	})

	c := &K8sMetricsClient{
		clientset: clientset,
		restClient: &fakerest.RESTClient{
			NegotiatedSerializer: scheme.Codecs.WithoutConversion(),
			Client:               fakeClient,
		},
	}

	result, err := c.GetClusterMemoryUsage(context.Background())
	if err != nil {
		t.Fatalf("GetClusterMemoryUsage: %v", err)
	}
	// 4Gi / 8Gi = 50%
	if result.MemoryUsagePercent < 49 || result.MemoryUsagePercent > 51 {
		t.Errorf("MemoryUsagePercent = %f, want ~50", result.MemoryUsagePercent)
	}
}

func TestK8sMetricsClient_GetNodeResourceUsage(t *testing.T) {
	t.Parallel()

	nodeMetrics := NodeMetricsList{
		Items: []NodeMetrics{
			{
				ObjectMeta: metav1.ObjectMeta{Name: "node-1"},
				Usage: corev1.ResourceList{
					corev1.ResourceCPU:    resource.MustParse("2"),
					corev1.ResourceMemory: resource.MustParse("4Gi"),
				},
			},
		},
	}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(nodeMetrics)
	})

	clientset := fake.NewSimpleClientset(
		&corev1.Node{
			ObjectMeta: metav1.ObjectMeta{Name: "node-1"},
			Status: corev1.NodeStatus{
				Allocatable: corev1.ResourceList{
					corev1.ResourceCPU:    resource.MustParse("4"),
					corev1.ResourceMemory: resource.MustParse("8Gi"),
				},
			},
		},
	)

	ts := httptest.NewServer(handler)
	defer ts.Close()

	fakeClient := fakerest.CreateHTTPClient(func(req *http.Request) (*http.Response, error) {
		req.URL.Scheme = "http"
		req.URL.Host = ts.Listener.Addr().String()
		return http.DefaultTransport.RoundTrip(req)
	})

	c := &K8sMetricsClient{
		clientset: clientset,
		restClient: &fakerest.RESTClient{
			NegotiatedSerializer: scheme.Codecs.WithoutConversion(),
			Client:               fakeClient,
		},
	}

	nodes, err := c.GetNodeResourceUsage(context.Background())
	if err != nil {
		t.Fatalf("GetNodeResourceUsage: %v", err)
	}
	if len(nodes) != 1 {
		t.Fatalf("expected 1 node, got %d", len(nodes))
	}
	if nodes[0].NodeName != "node-1" {
		t.Errorf("NodeName = %q, want node-1", nodes[0].NodeName)
	}
	// CPU: 2000m / 4000m = 50%
	if nodes[0].CPUUsagePercent < 49 || nodes[0].CPUUsagePercent > 51 {
		t.Errorf("CPUUsagePercent = %f, want ~50", nodes[0].CPUUsagePercent)
	}
	// DiskUsagePercent should be 0 (metrics-server doesn't provide it).
	if nodes[0].DiskUsagePercent != 0 {
		t.Errorf("DiskUsagePercent = %f, want 0", nodes[0].DiskUsagePercent)
	}
}

func TestK8sMetricsClient_GetPodResourceUsage(t *testing.T) {
	t.Parallel()

	podMetrics := PodMetricsList{
		Items: []PodMetricsItem{
			{
				ObjectMeta: metav1.ObjectMeta{Name: "web-1", Namespace: "default"},
				Containers: []PodMetricsContainer{
					{
						Name: "app",
						Usage: corev1.ResourceList{
							corev1.ResourceCPU:    resource.MustParse("500m"),
							corev1.ResourceMemory: resource.MustParse("128Mi"),
						},
					},
				},
			},
		},
	}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(podMetrics)
	})

	clientset := fake.NewSimpleClientset(
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "web-1", Namespace: "default"},
			Spec: corev1.PodSpec{
				Containers: []corev1.Container{
					{
						Name: "app",
						Resources: corev1.ResourceRequirements{
							Requests: corev1.ResourceList{
								corev1.ResourceCPU:    resource.MustParse("1"),
								corev1.ResourceMemory: resource.MustParse("256Mi"),
							},
						},
					},
				},
			},
		},
	)

	ts := httptest.NewServer(handler)
	defer ts.Close()

	fakeClient := fakerest.CreateHTTPClient(func(req *http.Request) (*http.Response, error) {
		req.URL.Scheme = "http"
		req.URL.Host = ts.Listener.Addr().String()
		return http.DefaultTransport.RoundTrip(req)
	})

	c := &K8sMetricsClient{
		clientset: clientset,
		restClient: &fakerest.RESTClient{
			NegotiatedSerializer: scheme.Codecs.WithoutConversion(),
			Client:               fakeClient,
		},
	}

	pods, err := c.GetPodResourceUsage(context.Background(), "default")
	if err != nil {
		t.Fatalf("GetPodResourceUsage: %v", err)
	}
	if len(pods) != 1 {
		t.Fatalf("expected 1 pod, got %d", len(pods))
	}
	if pods[0].PodName != "web-1" {
		t.Errorf("PodName = %q, want web-1", pods[0].PodName)
	}
	if pods[0].CPUCores != 0.5 {
		t.Errorf("CPUCores = %f, want 0.5", pods[0].CPUCores)
	}
	// 500m / 1000m = 50%
	if pods[0].CPUUsagePercent < 49 || pods[0].CPUUsagePercent > 51 {
		t.Errorf("CPUUsagePercent = %f, want ~50", pods[0].CPUUsagePercent)
	}
	want := []ContainerUsage{{Name: "app", CPUCores: 0.5, MemoryBytes: 128 * 1024 * 1024}}
	if !reflect.DeepEqual(pods[0].Containers, want) {
		t.Errorf("Containers = %+v, want %+v", pods[0].Containers, want)
	}
}

func TestK8sMetricsClient_GetSinglePodResourceUsage(t *testing.T) {
	t.Parallel()

	podMetrics := PodMetricsItem{
		ObjectMeta: metav1.ObjectMeta{Name: "web-1", Namespace: "default"},
		Containers: []PodMetricsContainer{
			{
				Name: "app",
				Usage: corev1.ResourceList{
					corev1.ResourceCPU:    resource.MustParse("250m"),
					corev1.ResourceMemory: resource.MustParse("64Mi"),
				},
			},
		},
	}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(podMetrics)
	})

	clientset := fake.NewSimpleClientset(
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "web-1", Namespace: "default"},
			Spec: corev1.PodSpec{
				Containers: []corev1.Container{
					{
						Name: "app",
						Resources: corev1.ResourceRequirements{
							Requests: corev1.ResourceList{
								corev1.ResourceCPU:    resource.MustParse("500m"),
								corev1.ResourceMemory: resource.MustParse("128Mi"),
							},
						},
					},
				},
			},
		},
	)

	ts := httptest.NewServer(handler)
	defer ts.Close()

	fakeClient := fakerest.CreateHTTPClient(func(req *http.Request) (*http.Response, error) {
		req.URL.Scheme = "http"
		req.URL.Host = ts.Listener.Addr().String()
		return http.DefaultTransport.RoundTrip(req)
	})

	c := &K8sMetricsClient{
		clientset: clientset,
		restClient: &fakerest.RESTClient{
			NegotiatedSerializer: scheme.Codecs.WithoutConversion(),
			Client:               fakeClient,
		},
	}

	pod, err := c.GetSinglePodResourceUsage(context.Background(), "default", "web-1")
	if err != nil {
		t.Fatalf("GetSinglePodResourceUsage: %v", err)
	}
	if pod == nil {
		t.Fatal("expected non-nil pod")
	}
	if pod.CPUCores != 0.25 {
		t.Errorf("CPUCores = %f, want 0.25", pod.CPUCores)
	}
	// 250m / 500m = 50%
	if pod.CPUUsagePercent < 49 || pod.CPUUsagePercent > 51 {
		t.Errorf("CPUUsagePercent = %f, want ~50", pod.CPUUsagePercent)
	}
}

func TestK8sMetricsClient_GetPodResourceUsage_AllNamespaces(t *testing.T) {
	t.Parallel()

	podMetrics := PodMetricsList{Items: []PodMetricsItem{}}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Verify the path is for all namespaces (no namespace in path).
		if strings.Contains(r.URL.Path, "namespaces") {
			t.Errorf("expected all-namespaces path, got %s", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(podMetrics)
	})

	ts := httptest.NewServer(handler)
	defer ts.Close()

	fakeClient := fakerest.CreateHTTPClient(func(req *http.Request) (*http.Response, error) {
		req.URL.Scheme = "http"
		req.URL.Host = ts.Listener.Addr().String()
		return http.DefaultTransport.RoundTrip(req)
	})

	c := &K8sMetricsClient{
		clientset: fake.NewSimpleClientset(),
		restClient: &fakerest.RESTClient{
			NegotiatedSerializer: scheme.Codecs.WithoutConversion(),
			Client:               fakeClient,
		},
	}

	pods, err := c.GetPodResourceUsage(context.Background(), "")
	if err != nil {
		t.Fatalf("GetPodResourceUsage all ns: %v", err)
	}
	if pods == nil {
		t.Fatal("expected non-nil result")
	}
}

// AlertManager constructor + discovery tests

func TestNewAlertManagerWithContext_WithExplicitURL(t *testing.T) {
	t.Parallel()

	// Provide a fake alertmanager that returns empty alerts.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("[]"))
	}))
	defer server.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	am := NewAlertManagerWithContext(ctx, AlertManagerConfig{
		Endpoint:        staticEndpoint(server.URL, server.Client()),
		RefreshInterval: time.Hour, // long interval so background loop doesn't interfere
		HTTPTimeout:     5 * time.Second,
	})
	defer am.Close()

	if url, _, _ := am.endpoint(ctx); url != server.URL {
		t.Errorf("endpoint URL = %q, want %q", url, server.URL)
	}
}

func TestNewPrometheusClient_EmptyURL(t *testing.T) {
	t.Parallel()
	if _, err := NewPrometheusClient(context.Background(), "", nil); err == nil {
		t.Fatal("expected an error for an empty URL")
	}
}

func staticEndpoint(url string, client *http.Client) AlertmanagerEndpoint {
	return func(context.Context) (string, *http.Client, error) { return url, client, nil }
}

func TestK8sMetricsClient_GetSinglePodResourceUsageContainers(t *testing.T) {
	t.Parallel()

	pm := PodMetricsItem{
		ObjectMeta: metav1.ObjectMeta{Name: "web-1", Namespace: "default"},
		Containers: []PodMetricsContainer{
			{Name: "app", Usage: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("150m"), corev1.ResourceMemory: resource.MustParse("64Mi")}},
			{Name: "proxy", Usage: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("50m"), corev1.ResourceMemory: resource.MustParse("16Mi")}},
		},
	}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(pm)
	}))
	defer ts.Close()

	c := &K8sMetricsClient{
		clientset: fake.NewSimpleClientset(),
		restClient: &fakerest.RESTClient{
			NegotiatedSerializer: scheme.Codecs.WithoutConversion(),
			Client: fakerest.CreateHTTPClient(func(req *http.Request) (*http.Response, error) {
				req.URL.Scheme = "http"
				req.URL.Host = ts.Listener.Addr().String()
				return http.DefaultTransport.RoundTrip(req)
			}),
		},
	}

	got, err := c.GetSinglePodResourceUsage(context.Background(), "default", "web-1")
	if err != nil {
		t.Fatalf("GetSinglePodResourceUsage: %v", err)
	}
	want := []ContainerUsage{
		{Name: "app", CPUCores: 0.15, MemoryBytes: 64 << 20},
		{Name: "proxy", CPUCores: 0.05, MemoryBytes: 16 << 20},
	}
	if len(got.Containers) != len(want) {
		t.Fatalf("containers = %+v, want %+v", got.Containers, want)
	}
	for i := range want {
		if got.Containers[i] != want[i] {
			t.Errorf("container %d = %+v, want %+v", i, got.Containers[i], want[i])
		}
	}
	if got.CPUCores != 0.2 {
		t.Errorf("pod CPU = %v, want 0.2", got.CPUCores)
	}
}
