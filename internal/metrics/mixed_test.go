// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	v1 "github.com/prometheus/client_golang/api/prometheus/v1"
	"github.com/prometheus/common/model"
)

// fakeProvider is a Provider that only names its source.
type fakeProvider struct{ name string }

func (f fakeProvider) GetClusterCPUUsage(context.Context) (*ClusterResourceUsage, error) {
	return &ClusterResourceUsage{CPUUsagePercent: 1}, nil
}

func (f fakeProvider) GetClusterMemoryUsage(context.Context) (*ClusterResourceUsage, error) {
	return &ClusterResourceUsage{}, nil
}

func (f fakeProvider) GetNodeResourceUsage(context.Context) ([]NodeResourceUsage, error) {
	return []NodeResourceUsage{{NodeName: f.name}}, nil
}

func (f fakeProvider) GetPodResourceUsage(context.Context, string) ([]PodResourceUsage, error) {
	return []PodResourceUsage{{PodName: f.name}}, nil
}

func (f fakeProvider) GetSinglePodResourceUsage(context.Context, string, string) (*PodResourceUsage, error) {
	return &PodResourceUsage{PodName: f.name}, nil
}
func (f fakeProvider) Source() string { return f.name }

// promAnswering answers vector(1) and the count queries ProbePrometheus asks.
func promAnswering(nodes, containers bool) *PrometheusClient {
	return newTestPrometheusClient(&mockV1API{QueryFunc: func(_ context.Context, q string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
		has := q == "vector(1)" || (nodes && strings.Contains(q, "node_cpu")) || (containers && strings.Contains(q, "container_cpu"))
		if !has {
			return model.Vector{}, nil, nil
		}
		return model.Vector{&model.Sample{Value: 3}}, nil, nil
	}})
}

func TestProbePrometheus(t *testing.T) {
	t.Parallel()
	for _, tt := range []struct{ nodes, containers bool }{{true, true}, {false, true}, {true, false}, {false, false}} {
		info, err := ProbePrometheus(context.Background(), promAnswering(tt.nodes, tt.containers), "monitoring/prometheus")
		if err != nil {
			t.Fatal(err)
		}
		if info.NodeMetrics != tt.nodes || info.ContainerMetrics != tt.containers || info.Location != "monitoring/prometheus" {
			t.Errorf("info = %+v, want nodes %v containers %v", info, tt.nodes, tt.containers)
		}
	}
	down := newTestPrometheusClient(&mockV1API{QueryFunc: func(context.Context, string, time.Time, ...v1.Option) (model.Value, v1.Warnings, error) {
		return nil, nil, errors.New("connection refused")
	}})
	if _, err := ProbePrometheus(context.Background(), down, "x"); err == nil {
		t.Error("a Prometheus that doesn't answer should fail the probe")
	}
}

func TestMixedReadsEachKindWhereItIs(t *testing.T) {
	t.Parallel()
	ms := fakeProvider{"metrics-server"}
	prom := promAnswering(true, true)
	tests := []struct {
		name               string
		info               PrometheusInfo
		wantNodes, wantPod string
		wantSource         string
	}{
		{"everything", PrometheusInfo{NodeMetrics: true, ContainerMetrics: true}, "prometheus", "prometheus", "prometheus"},
		{"no node-exporter", PrometheusInfo{ContainerMetrics: true}, "metrics-server", "prometheus", "prometheus"},
		{"no cAdvisor", PrometheusInfo{NodeMetrics: true}, "prometheus", "metrics-server", "prometheus"},
		{"neither", PrometheusInfo{}, "metrics-server", "metrics-server", "metrics-server"},
	}
	for _, tt := range tests {
		m := NewMixed(ms, prom, tt.info)
		nodes, pods := Sources(NewSwitch(m))
		if nodes != tt.wantNodes || pods != tt.wantPod || m.Source() != tt.wantSource {
			t.Errorf("%s: nodes %q pods %q source %q", tt.name, nodes, pods, m.Source())
		}
		if pc, _ := PrometheusOf(NewSwitch(m)); pc != prom {
			t.Errorf("%s: PrometheusOf lost the Prometheus", tt.name)
		}
	}
	// Without Prometheus or metrics-server there is nothing to read.
	empty := NewMixed(nil, nil, PrometheusInfo{})
	if _, err := empty.GetNodeResourceUsage(context.Background()); !errors.Is(err, errNoProvider) {
		t.Errorf("err = %v, want errNoProvider", err)
	}
	if _, err := empty.GetPodResourceUsage(context.Background(), ""); !errors.Is(err, errNoProvider) {
		t.Errorf("err = %v, want errNoProvider", err)
	}
	if empty.Source() != "" {
		t.Errorf("source = %q, want none", empty.Source())
	}
	// Calls go to the backend for their kind.
	m := NewMixed(ms, nil, PrometheusInfo{})
	if got, _ := m.GetSinglePodResourceUsage(context.Background(), "a", "b"); got.PodName != "metrics-server" {
		t.Errorf("pod usage from %q", got.PodName)
	}
	// A Prometheus used on its own is taken to have everything.
	if _, info := PrometheusOf(prom); !info.NodeMetrics || !info.ContainerMetrics {
		t.Errorf("info = %+v", info)
	}
	if pc, _ := PrometheusOf(ms); pc != nil {
		t.Error("metrics-server has no Prometheus")
	}
}
