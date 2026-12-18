// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/kubeglass/kubeglass/internal/metrics"
)

// nodeUsageMetrics answers its nodes' usage.
type nodeUsageMetrics struct {
	richMetricsProvider
	nodes []metrics.NodeResourceUsage
}

func (p nodeUsageMetrics) GetNodeResourceUsage(context.Context) ([]metrics.NodeResourceUsage, error) {
	return slices.Clone(p.nodes), nil
}

// Pods that tie on the sort field come in namespace and name order, in both
// directions, and a limit keeps the same ones. The sort flipped its
// less-than for desc, so ties came back in an order that followed the
// metrics source's: reversed for desc, as given for asc.
func TestTopPodsTiesComeInNamespaceAndNameOrder(t *testing.T) {
	t.Parallel()
	pods := []metrics.PodResourceUsage{
		{Namespace: "a", PodName: "web", CPUCores: 0.001, MemoryBytes: 1 << 20},
		{Namespace: "b", PodName: "web", CPUCores: 0.001, MemoryBytes: 1 << 20},
		{Namespace: "a", PodName: "api", CPUCores: 0.001, MemoryBytes: 1 << 20},
		{Namespace: "c", PodName: "db", CPUCores: 0.5, MemoryBytes: 1 << 30},
	}
	for _, tc := range []struct {
		query string
		want  []string
	}{
		{"sort=cpu&order=desc", []string{"c/db", "a/api", "a/web", "b/web"}},
		{"sort=cpu&order=asc", []string{"a/api", "a/web", "b/web", "c/db"}},
		{"sort=cpu&order=desc&limit=2", []string{"c/db", "a/api"}},
		{"sort=memory&order=desc", []string{"c/db", "a/api", "a/web", "b/web"}},
		{"sort=name&order=desc", []string{"a/web", "b/web", "c/db", "a/api"}},
		{"sort=namespace&order=asc", []string{"a/api", "a/web", "b/web", "c/db"}},
	} {
		t.Run(tc.query, func(t *testing.T) {
			t.Parallel()
			h := testAPIHandler(t)
			h.metricsProvider = richMetricsProvider{pods: slices.Clone(pods)}
			rec := httptest.NewRecorder()
			h.HandleTopPods(rec, httptest.NewRequest(http.MethodGet, "/api/v1/top/pods?"+tc.query, nil))
			requireStatus(t, rec, http.StatusOK)
			var got topPodsAnswer
			if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			var order []string
			for _, p := range got.Data {
				order = append(order, p.Namespace+"/"+p.PodName)
			}
			if !slices.Equal(order, tc.want) {
				t.Errorf("order %v, want %v", order, tc.want)
			}
		})
	}
}

// Nodes that tie come in name order, in both directions.
func TestTopNodesTiesComeInNameOrder(t *testing.T) {
	t.Parallel()
	nodes := []metrics.NodeResourceUsage{
		{NodeName: "n1", CPUUsagePercent: 50, MemoryUsagePercent: 20},
		{NodeName: "n3", CPUUsagePercent: 50, MemoryUsagePercent: 20},
		{NodeName: "n2", CPUUsagePercent: 50, MemoryUsagePercent: 20},
		{NodeName: "n4", CPUUsagePercent: 90, MemoryUsagePercent: 80},
	}
	for _, tc := range []struct {
		query string
		want  []string
	}{
		{"sort=cpu&order=desc", []string{"n4", "n1", "n2", "n3"}},
		{"sort=cpu&order=asc", []string{"n1", "n2", "n3", "n4"}},
		{"sort=memory&order=desc", []string{"n4", "n1", "n2", "n3"}},
		{"sort=name&order=desc", []string{"n4", "n3", "n2", "n1"}},
	} {
		t.Run(tc.query, func(t *testing.T) {
			t.Parallel()
			h := testAPIHandler(t)
			h.metricsProvider = nodeUsageMetrics{nodes: nodes}
			rec := httptest.NewRecorder()
			h.HandleTopNodes(rec, httptest.NewRequest(http.MethodGet, "/api/v1/top/nodes?"+tc.query, nil))
			requireStatus(t, rec, http.StatusOK)
			var got struct {
				Data []TopNodeEntry `json:"data"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			var order []string
			for _, n := range got.Data {
				order = append(order, n.NodeName)
			}
			if !slices.Equal(order, tc.want) {
				t.Errorf("order %v, want %v", order, tc.want)
			}
		})
	}
}
