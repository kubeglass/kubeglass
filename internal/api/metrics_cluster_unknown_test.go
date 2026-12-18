// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/rs/zerolog"

	"github.com/kubeglass/kubeglass/internal/metrics"
)

// noNodeSamples is a metrics source whose nodes reported nothing, as
// metrics-server right after a restart.
type noNodeSamples struct{ richMetricsProvider }

func (noNodeSamples) GetClusterCPUUsage(context.Context) (*metrics.ClusterResourceUsage, error) {
	return nil, fmt.Errorf("GetClusterCPUUsage: %w", metrics.ErrNoClusterUsage)
}

func (noNodeSamples) GetClusterMemoryUsage(context.Context) (*metrics.ClusterResourceUsage, error) {
	return nil, fmt.Errorf("GetClusterMemoryUsage: %w", metrics.ErrNoClusterUsage)
}

// The Overview's Cluster card shows "no metrics" for a null figure; a 0 it
// read as an idle cluster.
func TestClusterMetrics_UnknownUsageIsNull(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	h.metricsProvider = noNodeSamples{}
	rec := httptest.NewRecorder()
	h.handleClusterMetrics(rec, httptest.NewRequest(http.MethodGet, "/api/v1/metrics/cluster", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", rec.Code, rec.Body)
	}
	var body struct {
		Data map[string]json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"cpu", "memory"} {
		if string(body.Data[k]) != "null" {
			t.Errorf("%s = %s, want null", k, body.Data[k])
		}
	}
	if string(body.Data["source"]) != `"test"` {
		t.Errorf("source = %s, want \"test\"", body.Data["source"])
	}
}

// No node reporting yet is a state metrics-server is in for a while after it
// starts, read on every Overview poll: it goes at debug level, and another
// failure still at warn.
func TestClusterMetrics_NoNodeReportingIsLoggedAtDebug(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	var logged bytes.Buffer
	h.logger = zerolog.New(&logged)
	h.logClusterUsageError(fmt.Errorf("GetClusterCPUUsage: %w", metrics.ErrNoClusterUsage), "cpu")
	if strings.Contains(logged.String(), `"level":"warn"`) || !strings.Contains(logged.String(), `"level":"debug"`) {
		t.Errorf("no node reporting logged %s, want debug", logged.String())
	}
	logged.Reset()
	h.logClusterUsageError(errors.New("connection refused"), "cpu")
	if !strings.Contains(logged.String(), `"level":"warn"`) {
		t.Errorf("a failed read logged %s, want warn", logged.String())
	}
}
