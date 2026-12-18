// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/kubeglass/kubeglass/internal/metrics"
)

func TestRouteMetricsLabelsByPattern(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/namespaces/{namespace}/pods", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTeapot)
	})
	h := RouteMetrics(mux)(mux)

	route := metrics.APIRequestsTotal.WithLabelValues("GET", "/api/v1/namespaces/{namespace}/pods", "418")
	unmatched := metrics.APIRequestsTotal.WithLabelValues("GET", "unmatched", "404")
	beforeRoute, beforeUnmatched := testutil.ToFloat64(route), testutil.ToFloat64(unmatched)

	for _, path := range []string{"/api/v1/namespaces/a/pods", "/api/v1/namespaces/b/pods", "/api/v1/nope"} {
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, path, nil))
	}

	if got := testutil.ToFloat64(route) - beforeRoute; got != 2 {
		t.Errorf("requests counted for the route = %v, want 2 (one series for both namespaces)", got)
	}
	if got := testutil.ToFloat64(unmatched) - beforeUnmatched; got != 1 {
		t.Errorf("unmatched requests = %v, want 1", got)
	}
}
