// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package inventory

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// helpers

// makeHelmSecretData creates a base64-encoded, gzip-compressed JSON payload
// matching the Helm release format stored in Kubernetes secrets.
func makeHelmSecretData(t *testing.T, chart, version, appVersion, status string, config map[string]any) []byte {
	t.Helper()
	release := struct {
		Chart struct {
			Metadata struct {
				Name       string `json:"name"`
				Version    string `json:"version"`
				AppVersion string `json:"appVersion"`
			} `json:"metadata"`
		} `json:"chart"`
		Config map[string]any `json:"config"`
		Info   struct {
			Status string `json:"status"`
		} `json:"info"`
	}{}
	release.Chart.Metadata.Name = chart
	release.Chart.Metadata.Version = version
	release.Chart.Metadata.AppVersion = appVersion
	release.Info.Status = status
	release.Config = config

	jsonData, err := json.Marshal(release)
	if err != nil {
		t.Fatal(err)
	}

	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	if _, err := gw.Write(jsonData); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}

	encoded := base64.StdEncoding.EncodeToString(buf.Bytes())
	return []byte(encoded)
}

// extractFluxStatus

func TestExtractFluxStatus_NoStatus(t *testing.T) {
	t.Parallel()
	item := unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "kustomize.toolkit.fluxcd.io/v1",
		"kind":       "Kustomization",
	}}

	sync, health := extractFluxStatus(item)
	if sync != "Unknown" || health != "Unknown" {
		t.Errorf("got (%q, %q), want (Unknown, Unknown)", sync, health)
	}
}

func TestExtractFluxStatus_EmptyConditions(t *testing.T) {
	t.Parallel()
	item := unstructured.Unstructured{Object: map[string]any{
		"status": map[string]any{
			"conditions": []any{},
		},
	}}

	sync, health := extractFluxStatus(item)
	if sync != "Unknown" || health != "Unknown" {
		t.Errorf("got (%q, %q), want (Unknown, Unknown)", sync, health)
	}
}

func TestExtractFluxStatus_ReadyTrue(t *testing.T) {
	t.Parallel()
	item := unstructured.Unstructured{Object: map[string]any{
		"status": map[string]any{
			"conditions": []any{
				map[string]any{
					"type":   "Ready",
					"status": "True",
				},
			},
		},
	}}

	sync, health := extractFluxStatus(item)
	if sync != "Synced" || health != "Healthy" {
		t.Errorf("got (%q, %q), want (Synced, Healthy)", sync, health)
	}
}

func TestExtractFluxStatus_ReadyFalseWithReason(t *testing.T) {
	t.Parallel()
	item := unstructured.Unstructured{Object: map[string]any{
		"status": map[string]any{
			"conditions": []any{
				map[string]any{
					"type":   "Ready",
					"status": "False",
					"reason": "ReconciliationFailed",
				},
			},
		},
	}}

	sync, health := extractFluxStatus(item)
	if sync != "OutOfSync" || health != "ReconciliationFailed" {
		t.Errorf("got (%q, %q), want (OutOfSync, ReconciliationFailed)", sync, health)
	}
}

func TestExtractFluxStatus_ReadyNotFirst(t *testing.T) {
	t.Parallel()
	item := unstructured.Unstructured{Object: map[string]any{
		"status": map[string]any{
			"conditions": []any{
				map[string]any{
					"type":   "Reconciling",
					"status": "True",
				},
				map[string]any{
					"type":   "Ready",
					"status": "True",
				},
			},
		},
	}}

	sync, health := extractFluxStatus(item)
	if sync != "Synced" || health != "Healthy" {
		t.Errorf("got (%q, %q), want (Synced, Healthy)", sync, health)
	}
}

func TestExtractFluxStatus_NonMapCondition(t *testing.T) {
	t.Parallel()
	item := unstructured.Unstructured{Object: map[string]any{
		"status": map[string]any{
			"conditions": []any{
				"not-a-map",
				map[string]any{
					"type":   "Ready",
					"status": "True",
				},
			},
		},
	}}

	sync, health := extractFluxStatus(item)
	if sync != "Synced" || health != "Healthy" {
		t.Errorf("got (%q, %q), want (Synced, Healthy) - should skip non-map", sync, health)
	}
}

func TestExtractFluxStatus_ReadyFalseNoReason(t *testing.T) {
	t.Parallel()
	item := unstructured.Unstructured{Object: map[string]any{
		"status": map[string]any{
			"conditions": []any{
				map[string]any{
					"type":   "Ready",
					"status": "False",
				},
			},
		},
	}}

	sync, health := extractFluxStatus(item)
	if sync != "OutOfSync" || health != "" {
		t.Errorf("got (%q, %q), want (OutOfSync, \"\")", sync, health)
	}
}

// decodeHelmRelease

func TestDecodeHelmRelease_FullRelease(t *testing.T) {
	t.Parallel()
	scanner := &Scanner{logger: zerolog.Nop()}

	data := makeHelmSecretData(t, "nginx-ingress", "4.10.0", "1.25.0", "deployed",
		map[string]any{"replicaCount": float64(3)})

	hr := &HelmRelease{Name: "my-release", Status: "unknown"}
	scanner.decodeHelmRelease(data, hr)

	if hr.Chart != "nginx-ingress" {
		t.Errorf("Chart = %q", hr.Chart)
	}
	if hr.ChartVersion != "4.10.0" {
		t.Errorf("ChartVersion = %q", hr.ChartVersion)
	}
	if hr.AppVersion != "1.25.0" {
		t.Errorf("AppVersion = %q", hr.AppVersion)
	}
	if hr.Status != "deployed" {
		t.Errorf("Status = %q", hr.Status)
	}
	if hr.ValuesHash == "" {
		t.Error("ValuesHash should be set when Config is non-nil")
	}
}

func TestDecodeHelmRelease_NilConfig(t *testing.T) {
	t.Parallel()
	scanner := &Scanner{logger: zerolog.Nop()}

	data := makeHelmSecretData(t, "redis", "17.0.0", "7.0.0", "deployed", nil)

	hr := &HelmRelease{}
	scanner.decodeHelmRelease(data, hr)

	if hr.Chart != "redis" {
		t.Errorf("Chart = %q", hr.Chart)
	}
	if hr.ValuesHash != "" {
		t.Errorf("ValuesHash should be empty for nil Config, got %q", hr.ValuesHash)
	}
}

func TestDecodeHelmRelease_EmptyStatus(t *testing.T) {
	t.Parallel()
	scanner := &Scanner{logger: zerolog.Nop()}

	data := makeHelmSecretData(t, "chart", "1.0.0", "", "", nil)

	hr := &HelmRelease{Status: "pre-existing"}
	scanner.decodeHelmRelease(data, hr)

	// Empty Info.Status should preserve existing hr.Status.
	if hr.Status != "pre-existing" {
		t.Errorf("Status = %q, want pre-existing", hr.Status)
	}
}

func TestDecodeHelmRelease_InvalidBase64(t *testing.T) {
	t.Parallel()
	scanner := &Scanner{logger: zerolog.Nop()}

	hr := &HelmRelease{Status: "original"}
	scanner.decodeHelmRelease([]byte("not-valid-base64!!!"), hr)

	// Should silently return - hr unchanged.
	if hr.Chart != "" || hr.Status != "original" {
		t.Errorf("hr modified on invalid base64: %+v", hr)
	}
}

func TestDecodeHelmRelease_ValidBase64InvalidGzip(t *testing.T) {
	t.Parallel()
	scanner := &Scanner{logger: zerolog.Nop()}

	data := base64.StdEncoding.EncodeToString([]byte("not-gzip-data"))

	hr := &HelmRelease{}
	scanner.decodeHelmRelease([]byte(data), hr)

	if hr.Chart != "" {
		t.Errorf("Chart = %q, expected empty", hr.Chart)
	}
}

func TestDecodeHelmRelease_ValidGzipInvalidJSON(t *testing.T) {
	t.Parallel()
	scanner := &Scanner{logger: zerolog.Nop()}

	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	_, _ = gw.Write([]byte("not-json"))
	_ = gw.Close()
	data := base64.StdEncoding.EncodeToString(buf.Bytes())

	hr := &HelmRelease{}
	scanner.decodeHelmRelease([]byte(data), hr)

	if hr.Chart != "" {
		t.Errorf("Chart = %q, expected empty", hr.Chart)
	}
}

func TestDecodeHelmRelease_ValuesHash(t *testing.T) {
	t.Parallel()
	scanner := &Scanner{logger: zerolog.Nop()}

	config := map[string]any{"key": "value", "num": float64(42)}
	data := makeHelmSecretData(t, "app", "1.0.0", "1.0.0", "deployed", config)

	hr := &HelmRelease{}
	scanner.decodeHelmRelease(data, hr)

	// Verify hash is a hex string of the right length (sha256 first 8 bytes = 16 hex chars).
	if len(hr.ValuesHash) != 16 {
		t.Errorf("ValuesHash len = %d, want 16", len(hr.ValuesHash))
	}

	// Compute expected hash.
	configJSON, _ := json.Marshal(config)
	hash := sha256.Sum256(configJSON)
	expected := fmt.Sprintf("%x", hash[:8])
	if hr.ValuesHash != expected {
		t.Errorf("ValuesHash = %q, want %q", hr.ValuesHash, expected)
	}
}

// NewScanner / SetCacheTTL

func TestNewInventoryScanner(t *testing.T) {
	t.Parallel()
	scanner := NewScanner(nil, zerolog.Nop())
	if scanner == nil {
		t.Fatal("NewScanner returned nil")
	}
	if scanner.cache == nil {
		t.Fatal("cache map should be initialized")
	}
	if scanner.cacheTTL != 5*time.Minute {
		t.Errorf("cacheTTL = %v, want 5m", scanner.cacheTTL)
	}
}

func TestInventoryScanner_SetCacheTTL(t *testing.T) {
	t.Parallel()
	scanner := NewScanner(nil, zerolog.Nop())
	scanner.SetCacheTTL(10 * time.Second)

	scanner.cacheMu.RLock()
	defer scanner.cacheMu.RUnlock()
	if scanner.cacheTTL != 10*time.Second {
		t.Errorf("cacheTTL = %v, want 10s", scanner.cacheTTL)
	}
}
