// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package config

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/rs/zerolog"
)

func baseConfig(t *testing.T) *AppConfig {
	t.Helper()
	return &AppConfig{DataDir: t.TempDir(), LogLevel: "info"}
}

func writeSaved(t *testing.T, cfg *AppConfig, content string) {
	t.Helper()
	dir := filepath.Join(cfg.DataDir, settingsDir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, settingsFile), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func raw(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

func TestNewSettingsManager_NoSavedFile(t *testing.T) {
	t.Parallel()
	cfg := baseConfig(t)
	m := NewSettingsManager(cfg)

	if got := m.Current(); got.LogLevel != "info" || got.AlertSlackEnabled {
		t.Errorf("Current() = %+v, want the base config", got)
	}
}

func TestNewSettingsManager_AppliesSavedOverridesToConfig(t *testing.T) {
	t.Parallel()
	cfg := baseConfig(t)
	writeSaved(t, cfg, `{"log_level":"debug","prometheus_url":"http://prom:9090"}`)

	m := NewSettingsManager(cfg)

	// Startup-only readers use cfg, so the overrides must land there too.
	if cfg.LogLevel != "debug" || cfg.PrometheusURL != "http://prom:9090" {
		t.Errorf("cfg = %q, %q; want saved overrides applied", cfg.LogLevel, cfg.PrometheusURL)
	}
	if m.Current().LogLevel != "debug" {
		t.Errorf("Current().LogLevel = %q, want debug", m.Current().LogLevel)
	}
}

func TestNewSettingsManager_SkipsUnknownAndInvalidSavedValues(t *testing.T) {
	t.Parallel()
	cfg := baseConfig(t)
	// rate_limit was a setting in older versions; log_level is invalid.
	writeSaved(t, cfg, `{"rate_limit":5,"log_level":"loud","alert_slack_enabled":true}`)

	m := NewSettingsManager(cfg)

	got := m.Current()
	if got.LogLevel != "info" {
		t.Errorf("LogLevel = %q, want invalid saved value ignored", got.LogLevel)
	}
	if !got.AlertSlackEnabled {
		t.Error("valid saved value alert_slack_enabled was not applied")
	}
}

func TestNewSettingsManager_CorruptFileUsesDefaults(t *testing.T) {
	t.Parallel()
	cfg := baseConfig(t)
	writeSaved(t, cfg, `{not json`)

	if got := NewSettingsManager(cfg).Current().LogLevel; got != "info" {
		t.Errorf("LogLevel = %q, want info", got)
	}
}

func TestSettingsManager_UpdatePersistsAndReloads(t *testing.T) {
	t.Parallel()
	cfg := baseConfig(t)
	m := NewSettingsManager(cfg)

	err := m.Update(map[string]json.RawMessage{
		"log_level":           raw("warn"),
		"alert_slack_enabled": raw(true),
		"alert_webhook_url":   raw(" https://hooks.example.com/x "),
	}, nil)
	if err != nil {
		t.Fatalf("Update: %v", err)
	}

	got := m.Current()
	if got.LogLevel != "warn" || !got.AlertSlackEnabled || got.AlertWebhookURL != "https://hooks.example.com/x" {
		t.Errorf("Current() = %+v, want updated values with the URL trimmed", got)
	}

	reloaded := NewSettingsManager(&AppConfig{DataDir: cfg.DataDir, LogLevel: "info"})
	if reloaded.Current().LogLevel != "warn" || !reloaded.Current().AlertSlackEnabled {
		t.Errorf("reloaded = %+v, want saved values", reloaded.Current())
	}

	info, err := os.Stat(filepath.Join(cfg.DataDir, settingsDir, settingsFile))
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Errorf("settings file mode = %o, want 600 (it can contain webhook URLs)", perm)
	}
}

func TestSettingsManager_UpdateRejectsInvalidValuesAtomically(t *testing.T) {
	t.Parallel()

	tests := map[string]map[string]json.RawMessage{
		"unknown key":        {"rate_limit": raw(5)},
		"retired key":        {"default_page_limit": raw(100)},
		"bad log level":      {"log_level": raw("loud")},
		"wrong type":         {"alert_slack_enabled": raw("yes")},
		"number for string":  {"alertmanager_url": raw(9093)},
		"not a URL":          {"prometheus_url": raw("prometheus:9090")},
		"one bad among good": {"log_level": raw("debug"), "alert_webhook_url": raw("ftp://x")},
	}
	for name, values := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			cfg := baseConfig(t)
			m := NewSettingsManager(cfg)

			err := m.Update(values, nil)
			var settingErr *SettingError
			if !errors.As(err, &settingErr) {
				t.Fatalf("Update error = %v, want *SettingError", err)
			}
			if got := m.Current().LogLevel; got != "info" {
				t.Errorf("LogLevel = %q after a rejected update, want unchanged", got)
			}
			if _, err := os.Stat(filepath.Join(cfg.DataDir, settingsDir, settingsFile)); !errors.Is(err, os.ErrNotExist) {
				t.Error("a rejected update wrote the settings file")
			}
		})
	}
}

func TestSettingsManager_ResetRestoresBaseValue(t *testing.T) {
	t.Parallel()
	cfg := baseConfig(t)
	cfg.LogLevel = "error" // as if set by KUBEGLASS_LOG_LEVEL
	m := NewSettingsManager(cfg)

	if err := m.Update(map[string]json.RawMessage{"log_level": raw("debug")}, nil); err != nil {
		t.Fatal(err)
	}
	if err := m.Update(nil, []string{"log_level"}); err != nil {
		t.Fatal(err)
	}
	if got := m.Current().LogLevel; got != "error" {
		t.Errorf("LogLevel after reset = %q, want the env value error", got)
	}
	if err := m.Update(nil, []string{"nope"}); err == nil {
		t.Error("resetting an unknown key should fail")
	}
}

func TestSettingsManager_SnapshotsAreImmutable(t *testing.T) {
	t.Parallel()
	m := NewSettingsManager(baseConfig(t))
	before := m.Current()

	if err := m.Update(map[string]json.RawMessage{"log_level": raw("debug")}, nil); err != nil {
		t.Fatal(err)
	}
	if before.LogLevel != "info" {
		t.Errorf("earlier snapshot changed to %q; snapshots must not be modified", before.LogLevel)
	}
}

func TestSettingsManager_OnChange(t *testing.T) {
	t.Parallel()
	m := NewSettingsManager(baseConfig(t))
	var got string
	m.OnChange(func(c *AppConfig) { got = c.LogLevel })

	if err := m.Update(map[string]json.RawMessage{"log_level": raw("trace")}, nil); err != nil {
		t.Fatal(err)
	}
	if got != "trace" {
		t.Errorf("OnChange saw %q, want trace", got)
	}
}

// TestSettingsManager_ConcurrentReadsAndUpdates is meaningful under -race.
func TestSettingsManager_ConcurrentReadsAndUpdates(t *testing.T) {
	t.Parallel()
	m := NewSettingsManager(baseConfig(t))

	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			for range 200 {
				_ = m.Current().LogLevel
			}
		})
	}
	for i := range 20 {
		if err := m.Update(map[string]json.RawMessage{"log_level": raw([]string{"debug", "info"}[i%2])}, nil); err != nil {
			t.Error(err)
		}
	}
	wg.Wait()
}

func TestSettingsManager_Response(t *testing.T) {
	t.Parallel()
	m := NewSettingsManager(baseConfig(t))
	if err := m.Update(map[string]json.RawMessage{"alert_slack_enabled": raw(true)}, nil); err != nil {
		t.Fatal(err)
	}

	resp := m.Response(false,
		func(key string) bool { return key == "log_level" },
		map[string]bool{"log_level": true})

	if !resp.Editable {
		t.Error("Editable = false, want true when any key is editable")
	}
	entries := map[string]SettingEntry{}
	for _, e := range resp.Settings {
		entries[e.Key] = e
	}
	if len(entries) != len(settings) {
		t.Errorf("got %d entries, want %d", len(entries), len(settings))
	}

	checks := []struct {
		key      string
		source   string
		editable bool
	}{
		{"alert_slack_enabled", "override", false},
		{"log_level", "env", true},
		{"prometheus_url", "default", false},
	}
	for _, c := range checks {
		e := entries[c.key]
		if e.Source != c.source || e.Editable != c.editable {
			t.Errorf("%s: source=%q editable=%v, want %q %v", c.key, e.Source, e.Editable, c.source, c.editable)
		}
	}
	if e := entries["alert_slack_enabled"]; e.Value != true || e.Default != false {
		t.Errorf("alert_slack_enabled value/default = %v/%v, want true/false", e.Value, e.Default)
	}
	if !entries["prometheus_url"].RequiresRestart || entries["log_level"].RequiresRestart {
		t.Error("prometheus_url should need a restart and log_level should not")
	}
}

// Both settings files are read and written the same way: a missing or
// unreadable file gives the defaults, and a write leaves no temporary file.
func TestJSONFileReadAndWrite(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "nested", "settings.json")
	if got := readJSONFile[map[string]int](path, "settings", zerolog.Nop()); got != nil {
		t.Fatalf("missing file: %v", got)
	}
	if err := writeJSONFile(path, "settings", map[string]int{"a": 1}); err != nil {
		t.Fatal(err)
	}
	if got := readJSONFile[map[string]int](path, "settings", zerolog.Nop()); got["a"] != 1 {
		t.Fatalf("read back %v", got)
	}
	if _, err := os.Stat(path + ".tmp"); !os.IsNotExist(err) {
		t.Errorf("the temporary file is left: %v", err)
	}
	if err := os.WriteFile(path, []byte(`{"a":`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := readJSONFile[map[string]int](path, "settings", zerolog.Nop()); got != nil {
		t.Fatalf("a file that doesn't parse: %v", got)
	}
}

// Update checks are on unless turned off, and Settings can turn them off
// and on again; the choice survives a restart.
func TestUpdateCheckSetting(t *testing.T) {
	t.Parallel()
	cfg := baseConfig(t)
	cfg.UpdateCheck = true
	m := NewSettingsManager(cfg)
	if err := m.Update(map[string]json.RawMessage{"update_check": raw(false)}, nil); err != nil {
		t.Fatalf("Update: %v", err)
	}
	if m.Current().UpdateCheck {
		t.Error("still on after turning it off")
	}
	reloaded := NewSettingsManager(&AppConfig{DataDir: cfg.DataDir, LogLevel: "info", UpdateCheck: true})
	if reloaded.Current().UpdateCheck {
		t.Error("on again after a restart")
	}
	if err := m.Update(map[string]json.RawMessage{"update_check": raw("yes")}, nil); err == nil {
		t.Error("accepted a value that isn't true or false")
	}
}
