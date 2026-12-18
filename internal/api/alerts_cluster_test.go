// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/metrics"
)

// KubeGlass polls one cluster's Alertmanager and queries one cluster's
// Prometheus; a session on another cluster gets neither's data.
func TestAlertsStayWithTheirCluster(t *testing.T) {
	am := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v2/alerts" {
			_, _ = w.Write([]byte(`[{"labels":{"alertname":"KubePodCrashLooping","severity":"warning","namespace":"shop","pod":"web-1"},"status":{"state":"active"}}]`))
			return
		}
		_, _ = w.Write([]byte(`[]`))
	}))
	defer am.Close()
	h, router := testAPIRouter(t)
	h.alertManager = metrics.NewAlertManagerWithContext(t.Context(), metrics.AlertManagerConfig{
		Endpoint: func(context.Context) (string, *http.Client, error) { return am.URL, am.Client(), nil },
	})
	if err := h.alertManager.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	h.config.AlertmanagerURL = am.URL
	current := h.kubeManager.CurrentContext()
	NewPromQueryHandler(stubMetricsProvider{}).WithCurrentContext(h.kubeManager.CurrentContext).RegisterRoutes(router)

	do := func(method, path, cluster, body string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: cluster}))
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}
	alerts := func(cluster string) int {
		t.Helper()
		var resp struct{ Data []metrics.Alert }
		rec := do(http.MethodGet, "/api/v1/metrics/alerts", cluster, "")
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("%d %s", rec.Code, rec.Body)
		}
		return len(resp.Data)
	}

	if n := alerts(current); n != 1 {
		t.Errorf("the polled cluster has %d alerts, want 1", n)
	}
	if n := alerts("other"); n != 0 {
		t.Errorf("another cluster got %d of its alerts", n)
	}
	var status struct{ Data AlertmanagerInfo }
	_ = json.Unmarshal(do(http.MethodGet, "/api/v1/alertmanager/status", "other", "").Body.Bytes(), &status)
	if status.Data.Available || status.Data.OtherCluster != current {
		t.Errorf("status for another cluster = %+v, want unavailable, naming %q", status.Data, current)
	}
	status.Data = AlertmanagerInfo{}
	_ = json.Unmarshal(do(http.MethodGet, "/api/v1/alertmanager/status", current, "").Body.Bytes(), &status)
	if !status.Data.Available || status.Data.OtherCluster != "" {
		t.Errorf("status for the polled cluster = %+v", status.Data)
	}

	if rec := do(http.MethodGet, "/api/v1/alertmanager/silences", "other", ""); rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "No Alertmanager for this cluster") {
		t.Errorf("silences for another cluster: %d %s", rec.Code, rec.Body)
	}
	if rec := do(http.MethodPost, "/api/v1/metrics/query", "other", `{"query":"up"}`); rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "prometheus_other_cluster") {
		t.Errorf("PromQL for another cluster: %d %s", rec.Code, rec.Body)
	}
}
