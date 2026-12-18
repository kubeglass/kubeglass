// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import "context"

// Provider defines the methods that metrics handlers require.
//
// Both PrometheusClient and K8sMetricsClient implement this interface.
// The API handlers use this abstraction so the data source is transparent
// to the rest of the application.
type Provider interface {
	// GetClusterCPUUsage returns aggregate cluster-wide CPU utilization.
	GetClusterCPUUsage(ctx context.Context) (*ClusterResourceUsage, error)

	// GetClusterMemoryUsage returns aggregate cluster-wide memory utilization.
	GetClusterMemoryUsage(ctx context.Context) (*ClusterResourceUsage, error)

	// GetNodeResourceUsage returns per-node CPU, memory, and disk utilization.
	// The K8s Metrics API fallback will return 0 for disk usage since
	// metrics-server doesn't expose filesystem metrics.
	GetNodeResourceUsage(ctx context.Context) ([]NodeResourceUsage, error)

	// GetPodResourceUsage returns per-pod CPU and memory utilization for the
	// given namespace.  Pass an empty namespace to query all namespaces.
	GetPodResourceUsage(ctx context.Context, namespace string) ([]PodResourceUsage, error)

	// GetSinglePodResourceUsage returns CPU and memory utilization for a
	// single pod.  Returns nil (without error) if the pod has no metrics.
	GetSinglePodResourceUsage(ctx context.Context, namespace, podName string) (*PodResourceUsage, error)

	// Source returns a human-readable identifier for the metrics backend
	// ("prometheus" or "metrics-server").  The frontend can display this
	// to let users know where the data comes from.
	Source() string
}

// Compile-time interface satisfaction checks.
var (
	_ Provider = (*PrometheusClient)(nil)
	_ Provider = (*K8sMetricsClient)(nil)
)
