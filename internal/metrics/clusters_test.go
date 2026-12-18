// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/rs/zerolog"
)

// testClusterPrometheus returns a ClusterPrometheus over urls whose probe
// answers with probe.
func testClusterPrometheus(t *testing.T, urls *sync.Map, probe func(string) (PrometheusInfo, error)) *ClusterPrometheus {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	c := NewClusterPrometheus(ctx, func(cluster string) string {
		v, _ := urls.Load(cluster)
		s, _ := v.(string)
		return s
	}, zerolog.Nop())
	c.probe = func(_ context.Context, _ *PrometheusClient, location string) (PrometheusInfo, error) {
		return probe(location)
	}
	return c
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("timed out")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestClusterPrometheus_NoURL(t *testing.T) {
	var urls sync.Map
	c := testClusterPrometheus(t, &urls, func(string) (PrometheusInfo, error) { return PrometheusInfo{}, nil })
	if prom, _ := c.For("dev"); prom != nil {
		t.Error("a cluster without a URL has no Prometheus of its own")
	}
	if c.HasOwn("dev") {
		t.Error("HasOwn = true without a URL")
	}
	var nilC *ClusterPrometheus
	if prom, _ := nilC.For("dev"); prom != nil || nilC.HasOwn("dev") {
		t.Error("a nil ClusterPrometheus has nothing")
	}
	nilC.Forget("dev")
}

func TestClusterPrometheus_ProbesInTheBackground(t *testing.T) {
	var urls sync.Map
	urls.Store("prod", "http://prom.prod:9090")
	c := testClusterPrometheus(t, &urls, func(location string) (PrometheusInfo, error) {
		return PrometheusInfo{Location: location, NodeMetrics: false, ContainerMetrics: true}, nil
	})

	prom, info := c.For("prod")
	if prom == nil {
		t.Fatal("expected a client")
	}
	// Until the probe answers it is taken to have everything.
	if !info.NodeMetrics || !info.ContainerMetrics || info.Location != "http://prom.prod:9090" {
		t.Errorf("first info = %+v", info)
	}
	waitFor(t, func() bool { _, info := c.For("prod"); return !info.NodeMetrics })
	again, info := c.For("prod")
	if again != prom || !info.ContainerMetrics {
		t.Errorf("the same client should stay, with what the probe found: %+v", info)
	}
}

func TestClusterPrometheus_NewURLReplacesClient(t *testing.T) {
	var urls sync.Map
	urls.Store("prod", "http://a:9090")
	c := testClusterPrometheus(t, &urls, func(location string) (PrometheusInfo, error) {
		return PrometheusInfo{Location: location, NodeMetrics: true, ContainerMetrics: true}, nil
	})
	first, _ := c.For("prod")
	urls.Store("prod", "http://b:9090")
	second, info := c.For("prod")
	if second == nil || second == first || info.Location != "http://b:9090" {
		t.Errorf("a new URL should make a new client, got %p after %p (%+v)", second, first, info)
	}
	urls.Store("prod", "")
	if prom, _ := c.For("prod"); prom != nil {
		t.Error("clearing the URL drops the client")
	}
}

func TestClusterPrometheus_ForgetProbesAgain(t *testing.T) {
	var urls sync.Map
	urls.Store("prod", "http://a:9090")
	var mu sync.Mutex
	probes := 0
	c := testClusterPrometheus(t, &urls, func(string) (PrometheusInfo, error) {
		mu.Lock()
		defer mu.Unlock()
		probes++
		return PrometheusInfo{}, errors.New("down")
	})
	c.For("prod")
	waitFor(t, func() bool { mu.Lock(); defer mu.Unlock(); return probes == 1 })
	// A failed probe waits reprobeInterval before the next; Forget starts over.
	c.For("prod")
	c.Forget("prod")
	_, info := c.For("prod")
	if !info.NodeMetrics {
		t.Error("a Prometheus that doesn't answer is still taken to have everything")
	}
	waitFor(t, func() bool { mu.Lock(); defer mu.Unlock(); return probes == 2 })
}

func TestClusterPrometheus_ClosedWithContext(t *testing.T) {
	var urls sync.Map
	urls.Store("prod", "http://a:9090")
	ctx, cancel := context.WithCancel(context.Background())
	c := NewClusterPrometheus(ctx, func(string) string { return "http://a:9090" }, zerolog.Nop())
	c.probe = func(context.Context, *PrometheusClient, string) (PrometheusInfo, error) { return PrometheusInfo{}, nil }
	if prom, _ := c.For("prod"); prom == nil {
		t.Fatal("expected a client")
	}
	cancel()
	waitFor(t, func() bool { prom, _ := c.For("prod"); return prom == nil })
}
