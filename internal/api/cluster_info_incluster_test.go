// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// The cluster info the page reads says whether KubeGlass runs in a
// cluster, in the detector's answer too, the one a running server gives:
// a shell whose KubeGlass stops says to wait for it there, not to start it.
func TestClusterInfo_SaysWhetherKubeGlassRunsInACluster(t *testing.T) {
	t.Parallel()
	for _, inCluster := range []bool{true, false} {
		h := testAPIHandler(t)
		k8s.SetInClusterForTest(h.kubeManager, inCluster)
		pd := k8s.NewProviderDetector(h.kubeManager.Clientset(), nil)
		if _, err := pd.Detect(context.Background()); err != nil {
			t.Fatal(err)
		}
		h.providerDetector = pd
		rec := httptest.NewRecorder()
		h.handleGetClusterInfo(rec, httptest.NewRequest(http.MethodGet, "/api/v1/cluster/info", nil))
		var answer struct {
			Data map[string]any `json:"data"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &answer); err != nil {
			t.Fatalf("HTTP %d %s: %v", rec.Code, rec.Body.String(), err)
		}
		if got, ok := answer.Data["isInCluster"].(bool); !ok || got != inCluster {
			t.Errorf("in a cluster %v: isInCluster = %v (%v); want %v", inCluster, answer.Data["isInCluster"], ok, inCluster)
		}
	}
}

// The Settings page shows how to set up MCP over HTTP when the server
// serves /mcp, and why not otherwise: cluster/info passes on what the
// server says, from the detector's answer and without one.
func TestClusterInfo_SaysWhetherMCPOverHTTPIsOn(t *testing.T) {
	t.Parallel()
	for _, detected := range []bool{true, false} {
		for _, c := range []struct {
			on  bool
			off string
		}{{true, ""}, {false, "exposed"}, {false, "auth_mode"}} {
			h := testAPIHandler(t)
			if detected {
				pd := k8s.NewProviderDetector(h.kubeManager.Clientset(), nil)
				if _, err := pd.Detect(context.Background()); err != nil {
					t.Fatal(err)
				}
				h.providerDetector = pd
			}
			h.SetMCPHTTPChecker(func() (bool, string) { return c.on, c.off })
			rec := httptest.NewRecorder()
			h.handleGetClusterInfo(rec, httptest.NewRequest(http.MethodGet, "/api/v1/cluster/info", nil))
			var answer struct {
				Data map[string]any `json:"data"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &answer); err != nil {
				t.Fatalf("HTTP %d %s: %v", rec.Code, rec.Body.String(), err)
			}
			on, ok := answer.Data["mcpHttp"].(bool)
			off, _ := answer.Data["mcpHttpOff"].(string)
			if !ok || on != c.on || off != c.off {
				t.Errorf("detected %v, server says (%v, %q): mcpHttp %v (%v), mcpHttpOff %q", detected, c.on, c.off, answer.Data["mcpHttp"], ok, off)
			}
			if _, has := answer.Data["mcpHttpOff"]; c.off == "" && has {
				t.Errorf("detected %v: mcpHttpOff %v sent while on", detected, answer.Data["mcpHttpOff"])
			}
		}
	}
	// Without a checker, as before the server sets one: off, with no reason.
	h := testAPIHandler(t)
	if on, off := h.mcpHTTP(); on || off != "" {
		t.Errorf("no checker: (%v, %q)", on, off)
	}
}
