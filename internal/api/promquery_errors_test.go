// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/metrics"
)

// promAnswering is a Prometheus that answers every query with status and
// body, as Prometheus answers a query it refuses or couldn't run.
func promAnswering(t *testing.T, status int, body string) *metrics.PrometheusClient {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(srv.Close)
	pc, err := metrics.NewPrometheusClient(t.Context(), srv.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pc.Close)
	return pc
}

// The Metrics Explorer says what Prometheus said about a query: a parse or
// evaluation error is the query's, a timeout is the query's size, and only
// no answer is Prometheus's.
func TestPromQuery_SaysWhatPrometheusSaid(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name        string
		status      int
		body        string
		wantStatus  int
		wantCode    string
		wantMessage string
	}{
		{
			"parse error", http.StatusBadRequest, `{"status":"error","errorType":"bad_data","error":"1:5: parse error: unexpected \"(\""}`,
			http.StatusBadRequest, "invalid_query", `1:5: parse error: unexpected "("`,
		},
		{
			"evaluation error", http.StatusUnprocessableEntity, `{"status":"error","errorType":"execution","error":"query processing would load too many samples into memory in query execution"}`,
			http.StatusUnprocessableEntity, "query_execution_failed", "too many samples",
		},
		{
			"timeout", http.StatusServiceUnavailable, `{"status":"error","errorType":"timeout","error":"query timed out in expression evaluation"}`,
			http.StatusGatewayTimeout, "query_timeout", "took too long",
		},
		{
			"down", http.StatusBadGateway, `upstream connect error`,
			http.StatusBadGateway, "query_failed", "Prometheus",
		},
	} {
		for _, kind := range []string{"instant", "range"} {
			t.Run(tc.name+"/"+kind, func(t *testing.T) {
				t.Parallel()
				mux := http.NewServeMux()
				NewPromQueryHandler(promAnswering(t, tc.status, tc.body)).RegisterRoutes(mux)
				rec := apiPost(t, mux, "/api/v1/metrics/query", `{"query":"sumx(rate(x[5m]))","type":"`+kind+`"}`)
				requireStatus(t, rec, tc.wantStatus)
				var body struct {
					Error   string `json:"error"`
					Message string `json:"message"`
				}
				if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
					t.Fatal(err)
				}
				if body.Error != tc.wantCode || !strings.Contains(body.Message, tc.wantMessage) {
					t.Errorf("answer %s %q, want %s with %q", body.Error, body.Message, tc.wantCode, tc.wantMessage)
				}
			})
		}
	}
}

// A Metrics Explorer query that runs past its deadline is the query's
// size, not Prometheus being down: five of them left every Prometheus chart
// waiting 30 seconds.
func TestPromQuery_UsersSlowQueriesDontStopTheCharts(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(300 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[]}}`)
	}))
	t.Cleanup(srv.Close)
	pc, err := metrics.NewPrometheusClient(t.Context(), srv.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pc.Close)
	mux := http.NewServeMux()
	NewPromQueryHandler(pc).RegisterRoutes(mux)
	for i := range 5 {
		ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
		req := httptest.NewRequestWithContext(ctx, http.MethodPost, "/api/v1/metrics/query", strings.NewReader(fmt.Sprintf(`{"query":"sum(rate(x[%dm]))","type":"instant"}`, i+1)))
		req.Header.Set("Content-Type", "application/json")
		mux.ServeHTTP(httptest.NewRecorder(), req)
		cancel()
	}
	if state := pc.CircuitBreakerState(); state != "closed" {
		t.Errorf("after five slow Explorer queries the breaker is %s, want closed", state)
	}
}

// The presets that set usage against requests count the requests of native
// sidecars, whose usage cAdvisor counts with the containers', as the pod
// usage figures do (metrics.RunningRequestsQuery).
func TestQueryPresets_RequestsCountNativeSidecars(t *testing.T) {
	t.Parallel()
	want := map[string]bool{
		"pod-cpu-request-vs-actual": true, "pod-memory-request-vs-actual": true,
		"cpu-requests-vs-usage-by-ns": true, "memory-requests-vs-usage-by-ns": true,
		"idle-cpu-requested-but-unused": true, "idle-memory-requested-but-unused": true,
		"cluster-cpu-allocatable-vs-requested": true, "cluster-memory-allocatable-vs-requested": true,
	}
	for _, p := range queryPresets() {
		if !want[p.ID] {
			continue
		}
		delete(want, p.ID)
		if !strings.Contains(p.Query, `kube_pod_init_container_info{restart_policy="Always"}`) || !strings.Contains(p.Query, "kube_pod_init_container_resource_requests") {
			t.Errorf("%s: %s, want the native sidecars' requests counted", p.ID, p.Query)
		}
	}
	if len(want) != 0 {
		t.Errorf("presets not found: %v", want)
	}
}
