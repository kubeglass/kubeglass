// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
)

func newSettingsRouter(t *testing.T, inCluster bool, configurable map[string]bool) (*config.SettingsManager, *http.ServeMux) {
	t.Helper()
	mgr := config.NewSettingsManager(&config.AppConfig{
		DataDir: t.TempDir(), LogLevel: "info",
	})
	km := k8s.NewTestKubeManager(fake.NewClientset(), nil)
	k8s.SetInClusterForTest(km, inCluster)
	router := http.NewServeMux()
	NewSettingsHandler(mgr, km, configurable, nil, nil).RegisterRoutes(router)
	return mgr, router
}

func decodeSettings(t *testing.T, rec *httptest.ResponseRecorder) config.SettingsResponse {
	t.Helper()
	var body struct {
		Data config.SettingsResponse `json:"data"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return body.Data
}

func TestSettings_GetListsEditableSettingsLocally(t *testing.T) {
	t.Parallel()
	_, router := newSettingsRouter(t, false, nil)

	rec := apiGet(t, router, "/api/v1/settings")
	requireStatus(t, rec, http.StatusOK)
	resp := decodeSettings(t, rec)
	if !resp.IsLocal || !resp.Editable || len(resp.Settings) == 0 {
		t.Errorf("response = %+v, want local, editable, with settings", resp)
	}
}

func TestSettings_UpdateAppliesImmediately(t *testing.T) {
	t.Parallel()
	mgr, router := newSettingsRouter(t, false, nil)

	rec := apiPut(t, router, "/api/v1/settings", `{"log_level":"debug","alert_slack_enabled":true}`)
	requireStatus(t, rec, http.StatusOK)

	if got := mgr.Current(); got.LogLevel != "debug" || !got.AlertSlackEnabled {
		t.Errorf("Current() = %q/%v, want debug/true", got.LogLevel, got.AlertSlackEnabled)
	}
	for _, e := range decodeSettings(t, rec).Settings {
		if e.Key == "log_level" && (e.Value != "debug" || e.Source != "override") {
			t.Errorf("log_level entry = %+v, want the new override", e)
		}
	}

	requireStatus(t, apiPut(t, router, "/api/v1/settings", `{"reset":["log_level"]}`), http.StatusOK)
	if got := mgr.Current().LogLevel; got != "info" {
		t.Errorf("LogLevel after reset = %q, want info", got)
	}
}

func TestSettings_UpdateRejectsBadInput(t *testing.T) {
	t.Parallel()
	tests := map[string]string{
		"invalid JSON":  `{nope`,
		"unknown key":   `{"rate_limit":5}`,
		"invalid value": `{"log_level":"loud"}`,
		"bad reset":     `{"reset":"log_level"}`,
		"not an object": `["log_level"]`,
	}
	for name, body := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			mgr, router := newSettingsRouter(t, false, nil)
			requireStatus(t, apiPut(t, router, "/api/v1/settings", body), http.StatusBadRequest)
			if got := mgr.Current().LogLevel; got != "info" {
				t.Errorf("LogLevel = %q, want unchanged", got)
			}
		})
	}
}

func TestSettings_InClusterOnlyConfigurableKeysAreEditable(t *testing.T) {
	t.Parallel()
	mgr, router := newSettingsRouter(t, true, map[string]bool{"log_level": true})

	requireStatus(t, apiPut(t, router, "/api/v1/settings", `{"alert_webhook_url":"https://evil.example.com"}`), http.StatusForbidden)
	requireStatus(t, apiPut(t, router, "/api/v1/settings", `{"reset":["prometheus_url"]}`), http.StatusForbidden)
	if mgr.Current().AlertWebhookURL != "" {
		t.Error("a forbidden update changed the webhook URL")
	}

	requireStatus(t, apiPut(t, router, "/api/v1/settings", `{"log_level":"warn"}`), http.StatusOK)

	for _, e := range decodeSettings(t, apiGet(t, router, "/api/v1/settings")).Settings {
		if e.Editable != (e.Key == "log_level") {
			t.Errorf("%s editable = %v", e.Key, e.Editable)
		}
	}
}

func TestSettings_TestWebhookRequiresConfiguredURL(t *testing.T) {
	t.Parallel()
	_, router := newSettingsRouter(t, false, nil)

	requireStatus(t, apiPost(t, router, "/api/v1/settings/test-webhook", `{"channel":"webhook"}`), http.StatusBadRequest)
	requireStatus(t, apiPost(t, router, "/api/v1/settings/test-webhook", `{"channel":"pager"}`), http.StatusBadRequest)
}
