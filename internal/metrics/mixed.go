// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"fmt"
)

// PrometheusInfo is what KubeGlass knows about the Prometheus it found.
type PrometheusInfo struct {
	// Location is the configured URL, or the namespace/name of the service
	// found in the cluster.
	Location string `json:"location"`
	// NodeMetrics is whether it has node-exporter's metrics.
	NodeMetrics bool `json:"nodeMetrics"`
	// ContainerMetrics is whether it has cAdvisor's container metrics.
	ContainerMetrics bool `json:"containerMetrics"`
}

// ProbePrometheus checks that pc answers queries and finds out which of the
// metrics KubeGlass reads it has.
func ProbePrometheus(ctx context.Context, pc *PrometheusClient, location string) (PrometheusInfo, error) {
	info := PrometheusInfo{Location: location}
	if _, err := pc.QueryInstant(ctx, "vector(1)"); err != nil {
		return info, err
	}
	has := func(query string) (bool, error) {
		v, err := pc.QueryInstant(ctx, query)
		if err != nil {
			return false, err
		}
		n, ok := scalarFromVector(v)
		return ok && n > 0, nil
	}
	var err error
	if info.NodeMetrics, err = has("count(node_cpu_seconds_total)"); err != nil {
		return info, fmt.Errorf("look for node metrics: %w", err)
	}
	if info.ContainerMetrics, err = has(`count(container_cpu_usage_seconds_total{container!=""})`); err != nil {
		return info, fmt.Errorf("look for container metrics: %w", err)
	}
	return info, nil
}

var _ Provider = (*Mixed)(nil)

// Mixed reads node usage and pod usage from different backends: each from
// Prometheus when it has those metrics and from metrics-server otherwise.
// It keeps the Prometheus for queries even when it has neither, as one that
// only watches applications still answers PromQL and has alert rules.
type Mixed struct {
	nodes Provider
	pods  Provider
	prom  *PrometheusClient
	info  PrometheusInfo
}

// NewMixed returns the provider for a cluster with metricsServer (which may
// be nil) and prom, which info describes.
func NewMixed(metricsServer Provider, prom *PrometheusClient, info PrometheusInfo) *Mixed {
	m := &Mixed{nodes: metricsServer, pods: metricsServer, prom: prom, info: info}
	if prom != nil && info.NodeMetrics {
		m.nodes = prom
	}
	if prom != nil && info.ContainerMetrics {
		m.pods = prom
	}
	return m
}

// PrometheusOf returns the Prometheus behind p, if there is one, and what
// it has. A Prometheus used directly is taken to have everything.
func PrometheusOf(p Provider) (*PrometheusClient, PrometheusInfo) {
	switch v := Unwrap(p).(type) {
	case *Mixed:
		return v.prom, v.info
	case *PrometheusClient:
		return v, PrometheusInfo{Location: v.baseURL, NodeMetrics: true, ContainerMetrics: true}
	}
	return nil, PrometheusInfo{}
}

// Sources returns where p reads node and pod usage from: "prometheus",
// "metrics-server", or "" for nowhere.
func Sources(p Provider) (nodes, pods string) {
	source := func(p Provider) string {
		if p == nil {
			return ""
		}
		return p.Source()
	}
	if m, ok := Unwrap(p).(*Mixed); ok {
		return source(m.nodes), source(m.pods)
	}
	s := source(Unwrap(p))
	return s, s
}

// GetClusterCPUUsage reads the node backend.
func (m *Mixed) GetClusterCPUUsage(ctx context.Context) (*ClusterResourceUsage, error) {
	if m.nodes == nil {
		return nil, errNoProvider
	}
	return m.nodes.GetClusterCPUUsage(ctx)
}

// GetClusterMemoryUsage reads the node backend.
func (m *Mixed) GetClusterMemoryUsage(ctx context.Context) (*ClusterResourceUsage, error) {
	if m.nodes == nil {
		return nil, errNoProvider
	}
	return m.nodes.GetClusterMemoryUsage(ctx)
}

// GetNodeResourceUsage reads the node backend.
func (m *Mixed) GetNodeResourceUsage(ctx context.Context) ([]NodeResourceUsage, error) {
	if m.nodes == nil {
		return nil, errNoProvider
	}
	return m.nodes.GetNodeResourceUsage(ctx)
}

// GetPodResourceUsage reads the pod backend.
func (m *Mixed) GetPodResourceUsage(ctx context.Context, namespace string) ([]PodResourceUsage, error) {
	if m.pods == nil {
		return nil, errNoProvider
	}
	return m.pods.GetPodResourceUsage(ctx, namespace)
}

// GetSinglePodResourceUsage reads the pod backend.
func (m *Mixed) GetSinglePodResourceUsage(ctx context.Context, namespace, podName string) (*PodResourceUsage, error) {
	if m.pods == nil {
		return nil, errNoProvider
	}
	return m.pods.GetSinglePodResourceUsage(ctx, namespace, podName)
}

// Source is "prometheus" when either kind of usage comes from it, and the
// metrics-server's name otherwise ("" when there is none).
func (m *Mixed) Source() string {
	if m.prom != nil && (m.info.NodeMetrics || m.info.ContainerMetrics) {
		return m.prom.Source()
	}
	if m.pods != nil {
		return m.pods.Source()
	}
	return ""
}
