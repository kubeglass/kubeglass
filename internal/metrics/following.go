// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"sync"

	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

var (
	_ Provider    = (*FollowingK8sMetrics)(nil)
	_ UsageReader = (*FollowingK8sMetrics)(nil)
)

// ClientsSource returns a cluster's clients as they are now and their ID,
// which changes when they are built again (k8s.Clients.ID).
type ClientsSource func() (kubernetes.Interface, *rest.Config, uint64, error)

// FollowingK8sMetrics reads metrics-server with the clients a ClientsSource
// returns, through a K8sMetricsClient built again whenever their ID
// changes: KubeGlass builds a cluster's clients again when its kubeconfig
// entry changes (another address, another CA, new credentials), and a
// client built once would go on asking the old address.
type FollowingK8sMetrics struct {
	clients ClientsSource

	mu sync.Mutex
	id uint64
	c  *K8sMetricsClient
}

// NewFollowingK8sMetrics reads metrics-server with the clients clients
// returns.
func NewFollowingK8sMetrics(clients ClientsSource) *FollowingK8sMetrics {
	return &FollowingK8sMetrics{clients: clients}
}

// current is the client for the clients as they are now.
func (f *FollowingK8sMetrics) current() (*K8sMetricsClient, error) {
	cs, cfg, id, err := f.clients()
	if err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.c != nil && f.id == id && id != 0 {
		return f.c, nil
	}
	c, err := NewK8sMetricsClient(cs, cfg)
	if err != nil {
		return nil, err
	}
	f.c, f.id = c, id
	return c, nil
}

// Source says metrics-server.
func (f *FollowingK8sMetrics) Source() string { return "metrics-server" }

// GetClusterCPUUsage reads the current client.
func (f *FollowingK8sMetrics) GetClusterCPUUsage(ctx context.Context) (*ClusterResourceUsage, error) {
	c, err := f.current()
	if err != nil {
		return nil, err
	}
	return c.GetClusterCPUUsage(ctx)
}

// GetClusterMemoryUsage reads the current client.
func (f *FollowingK8sMetrics) GetClusterMemoryUsage(ctx context.Context) (*ClusterResourceUsage, error) {
	c, err := f.current()
	if err != nil {
		return nil, err
	}
	return c.GetClusterMemoryUsage(ctx)
}

// GetNodeResourceUsage reads the current client.
func (f *FollowingK8sMetrics) GetNodeResourceUsage(ctx context.Context) ([]NodeResourceUsage, error) {
	c, err := f.current()
	if err != nil {
		return nil, err
	}
	return c.GetNodeResourceUsage(ctx)
}

// GetPodResourceUsage reads the current client.
func (f *FollowingK8sMetrics) GetPodResourceUsage(ctx context.Context, namespace string) ([]PodResourceUsage, error) {
	c, err := f.current()
	if err != nil {
		return nil, err
	}
	return c.GetPodResourceUsage(ctx, namespace)
}

// GetSinglePodResourceUsage reads the current client.
func (f *FollowingK8sMetrics) GetSinglePodResourceUsage(ctx context.Context, namespace, podName string) (*PodResourceUsage, error) {
	c, err := f.current()
	if err != nil {
		return nil, err
	}
	return c.GetSinglePodResourceUsage(ctx, namespace, podName)
}

// NodeSamples reads the current client.
func (f *FollowingK8sMetrics) NodeSamples(ctx context.Context) ([]NodeSample, error) {
	c, err := f.current()
	if err != nil {
		return nil, err
	}
	return c.NodeSamples(ctx)
}

// ContainerSamples reads the current client.
func (f *FollowingK8sMetrics) ContainerSamples(ctx context.Context, namespace string) ([]ContainerSample, error) {
	c, err := f.current()
	if err != nil {
		return nil, err
	}
	return c.ContainerSamples(ctx, namespace)
}
