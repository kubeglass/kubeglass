// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	corev1 "k8s.io/api/core/v1"
)

// UsageReader reads current usage, for the history sampler.
type UsageReader interface {
	// NodeSamples reads every node's usage.
	NodeSamples(ctx context.Context) ([]NodeSample, error)
	// ContainerSamples reads the usage of every container in namespace,
	// or in the whole cluster when namespace is "".
	ContainerSamples(ctx context.Context, namespace string) ([]ContainerSample, error)
}

var _ UsageReader = (*K8sMetricsClient)(nil)

// sampleTime is when metrics-server measured, or now if it doesn't say.
func sampleTime(ts, now time.Time) time.Time {
	if ts.IsZero() || ts.After(now) {
		return now
	}
	return ts
}

// NodeSamples reads every node's usage from metrics-server.
func (c *K8sMetricsClient) NodeSamples(ctx context.Context) ([]NodeSample, error) {
	body, err := c.restClient.Get().AbsPath("/apis/metrics.k8s.io/v1beta1/nodes").DoRaw(ctx)
	if err != nil {
		return nil, fmt.Errorf("fetch node metrics: %w", apiError(err, body))
	}
	var list NodeMetricsList
	if err := json.Unmarshal(body, &list); err != nil {
		return nil, fmt.Errorf("unmarshal node metrics: %w", err)
	}
	now := time.Now()
	out := make([]NodeSample, 0, len(list.Items))
	for _, nm := range list.Items {
		cpu, mem := nm.Usage[corev1.ResourceCPU], nm.Usage[corev1.ResourceMemory]
		out = append(out, NodeSample{
			Node:        nm.Name,
			At:          sampleTime(nm.Timestamp.Time, now),
			CPUCores:    cpu.AsApproximateFloat64(),
			MemoryBytes: float64(mem.Value()),
		})
	}
	return out, nil
}

// ContainerSamples reads container usage from metrics-server.
func (c *K8sMetricsClient) ContainerSamples(ctx context.Context, namespace string) ([]ContainerSample, error) {
	list, err := c.fetchPodMetrics(ctx, namespace)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	var out []ContainerSample
	for _, pm := range list.Items {
		at := sampleTime(pm.Timestamp.Time, now)
		for _, ct := range pm.Containers {
			cpu, mem := ct.Usage[corev1.ResourceCPU], ct.Usage[corev1.ResourceMemory]
			out = append(out, ContainerSample{
				ContainerRef: ContainerRef{Namespace: pm.Namespace, Pod: pm.Name, Container: ct.Name},
				At:           at,
				CPUCores:     cpu.AsApproximateFloat64(),
				MemoryBytes:  float64(mem.Value()),
			})
		}
	}
	return out, nil
}
