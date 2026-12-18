// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"testing"
)

func TestSwitch(t *testing.T) {
	s := NewSwitch(nil)
	if s.Source() != "" || Unwrap(s) != nil {
		t.Fatal("an empty Switch should have no source")
	}
	if _, err := s.GetClusterCPUUsage(context.Background()); err == nil {
		t.Fatal("an empty Switch should return an error")
	}

	k := &K8sMetricsClient{}
	s.Set(k)
	if s.Source() != k.Source() || Unwrap(s) != Provider(k) {
		t.Fatalf("Source() = %q, want %q", s.Source(), k.Source())
	}

	p := &PrometheusClient{}
	s.Set(p)
	if _, ok := Unwrap(s).(*PrometheusClient); !ok {
		t.Fatal("Unwrap should return the Prometheus client after Set")
	}
	if Unwrap(k) != Provider(k) {
		t.Fatal("Unwrap should return a plain provider unchanged")
	}
}
