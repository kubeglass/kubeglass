// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/kubeglass/kubeglass/internal/metrics"
)

// failingMetrics answers every query with err, wrapped as the metrics
// client wraps the API server's answer.
type failingMetrics struct{ err error }

func (f failingMetrics) GetClusterCPUUsage(context.Context) (*metrics.ClusterResourceUsage, error) {
	return nil, f.err
}

func (f failingMetrics) GetClusterMemoryUsage(context.Context) (*metrics.ClusterResourceUsage, error) {
	return nil, f.err
}

func (f failingMetrics) GetNodeResourceUsage(context.Context) ([]metrics.NodeResourceUsage, error) {
	return nil, fmt.Errorf("fetch node metrics: %w", f.err)
}

func (f failingMetrics) GetPodResourceUsage(context.Context, string) ([]metrics.PodResourceUsage, error) {
	return nil, fmt.Errorf("fetch pod metrics: %w", f.err)
}

func (f failingMetrics) GetSinglePodResourceUsage(context.Context, string, string) (*metrics.PodResourceUsage, error) {
	return nil, fmt.Errorf("fetch pod metrics: %w", f.err)
}
func (failingMetrics) Source() string { return "metrics-server" }

// A user who may read pod metrics in one namespace only asked for them
// across the cluster and got 502 "metrics_query_failed", logged as an
// error, for what was the API server's 403.
func TestTop_RefusedByTheAPIServer(t *testing.T) {
	t.Parallel()
	refused := apierrors.NewForbidden(schema.GroupResource{Group: "metrics.k8s.io", Resource: "pods"}, "",
		errors.New(`User "system:serviceaccount:shop:viewer" cannot list resource "pods" in API group "metrics.k8s.io" at the cluster scope`))
	h := testAPIHandler(t)
	h.metricsProvider = failingMetrics{err: refused}
	r := http.NewServeMux()
	r.HandleFunc("GET /api/v1/top/pods", h.HandleTopPods)
	r.HandleFunc("GET /api/v1/top/nodes", h.HandleTopNodes)
	r.HandleFunc("GET /api/v1/metrics/namespaces/{namespace}/pods", h.handleNamespacePodMetrics)
	for _, path := range []string{"/api/v1/top/pods?limit=5000", "/api/v1/top/nodes", "/api/v1/metrics/namespaces/kube-system/pods"} {
		rec := apiGet(t, r, path)
		requireStatus(t, rec, http.StatusForbidden)
		var body struct{ Error, Detail string }
		if err := json.NewDecoder(rec.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body.Error != ErrCodeForbidden || !strings.Contains(body.Detail, "cannot list resource") {
			t.Errorf("%s: %+v, want forbidden with the API server's words", path, body)
		}
	}

	// A query that failed for another reason is still the failed query it is.
	h2 := testAPIHandler(t)
	h2.metricsProvider = failingMetrics{err: errors.New("connection refused")}
	r2 := http.NewServeMux()
	r2.HandleFunc("GET /api/v1/top/pods", h2.HandleTopPods)
	requireStatus(t, apiGet(t, r2, "/api/v1/top/pods"), http.StatusBadGateway)
}
