// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"errors"
	"sync/atomic"
)

var _ Provider = (*Switch)(nil)

// errNoProvider is returned by a Switch that has no provider yet.
var errNoProvider = errors.New("no metrics source is available")

// ErrNoClusterUsage is a cluster usage figure no node reported data for, as
// when metrics-server has just started or can't reach a kubelet, or
// Prometheus has no node-exporter series. Its usage is unknown, not 0 %.
var ErrNoClusterUsage = errors.New("no node reported its usage")

// Switch is a Provider whose backend can be replaced while the server runs.
// The server starts on metrics-server and switches to Prometheus once it has
// found one, so looking for Prometheus does not delay startup.
type Switch struct {
	current atomic.Pointer[providerBox]
}

// providerBox lets atomic.Pointer hold an interface value.
type providerBox struct{ p Provider }

// NewSwitch returns a Switch that starts with p, which may be nil.
func NewSwitch(p Provider) *Switch {
	s := &Switch{}
	s.Set(p)
	return s
}

// Set replaces the backend.
func (s *Switch) Set(p Provider) { s.current.Store(&providerBox{p: p}) }

// Current returns the backend in use, or nil.
func (s *Switch) Current() Provider {
	if b := s.current.Load(); b != nil {
		return b.p
	}
	return nil
}

// Unwrap returns the backend behind p if p is a Switch, and p otherwise.
func Unwrap(p Provider) Provider {
	if s, ok := p.(*Switch); ok {
		return s.Current()
	}
	return p
}

// GetClusterCPUUsage calls the current backend.
func (s *Switch) GetClusterCPUUsage(ctx context.Context) (*ClusterResourceUsage, error) {
	if p := s.Current(); p != nil {
		return p.GetClusterCPUUsage(ctx)
	}
	return nil, errNoProvider
}

// GetClusterMemoryUsage calls the current backend.
func (s *Switch) GetClusterMemoryUsage(ctx context.Context) (*ClusterResourceUsage, error) {
	if p := s.Current(); p != nil {
		return p.GetClusterMemoryUsage(ctx)
	}
	return nil, errNoProvider
}

// GetNodeResourceUsage calls the current backend.
func (s *Switch) GetNodeResourceUsage(ctx context.Context) ([]NodeResourceUsage, error) {
	if p := s.Current(); p != nil {
		return p.GetNodeResourceUsage(ctx)
	}
	return nil, errNoProvider
}

// GetPodResourceUsage calls the current backend.
func (s *Switch) GetPodResourceUsage(ctx context.Context, namespace string) ([]PodResourceUsage, error) {
	if p := s.Current(); p != nil {
		return p.GetPodResourceUsage(ctx, namespace)
	}
	return nil, errNoProvider
}

// GetSinglePodResourceUsage calls the current backend.
func (s *Switch) GetSinglePodResourceUsage(ctx context.Context, namespace, podName string) (*PodResourceUsage, error) {
	if p := s.Current(); p != nil {
		return p.GetSinglePodResourceUsage(ctx, namespace, podName)
	}
	return nil, errNoProvider
}

// Source reports the current backend, or "" when there is none.
func (s *Switch) Source() string {
	if p := s.Current(); p != nil {
		return p.Source()
	}
	return ""
}
