// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
)

// Runtime settings are the few options that can be changed on the Settings
// page while the server runs. Everything else comes from KUBEGLASS_*
// environment variables or the config file. Overrides are stored as JSON in
// <data dir>/config/settings.json.

const (
	settingsDir      = "config"
	settingsFile     = "settings.json"
	settingsDirMode  = 0o750
	settingsFileMode = 0o600
)

// setting describes one runtime setting. It is the only place a setting is
// defined; loading, validation, the API response and env detection all use it.
type setting struct {
	key         string
	label       string
	description string
	category    string
	kind        string // "string", "bool" or "number"
	// restart is true when the value is only read at startup.
	restart bool
	get     func(*AppConfig) any
	// set decodes a JSON value, validates it and stores it in cfg.
	set func(cfg *AppConfig, raw json.RawMessage) error
}

// secretSettings hold a secret in their value: a webhook's URL is what
// lets anyone post to it.
var secretSettings = map[string]bool{"alert_webhook_url": true, "alert_slack_webhook_url": true}

// SecretSetting reports whether the value of the setting key is a secret,
// which only admins see.
func SecretSetting(key string) bool { return secretSettings[key] }

var settings = []setting{
	stringSetting("log_level", "Log level", "Minimum severity written to the server log", "Diagnostics", false,
		func(c *AppConfig) *string { return &c.LogLevel },
		func(v string) error { _, err := ParseLogLevel(v); return err }),
	stringSetting("prometheus_url", "Prometheus URL", "Prometheus for the cluster KubeGlass starts on, unless that cluster has a URL of its own in its settings. Leave empty to find it in the cluster, or use metrics-server.", "Integrations", true,
		func(c *AppConfig) *string { return &c.PrometheusURL },
		optionalHTTPURL),
	stringSetting("alertmanager_url", "Alertmanager URL", "Alertmanager used for firing alerts and silences. Leave empty to find it in the cluster.", "Integrations", false,
		func(c *AppConfig) *string { return &c.AlertmanagerURL },
		optionalHTTPURL),
	boolSetting("alert_webhook_enabled", "Webhook alerts", "Send drift alerts to the webhook URL", "Alerting",
		func(c *AppConfig) *bool { return &c.AlertWebhookEnabled }),
	stringSetting("alert_webhook_url", "Webhook URL", "URL that receives alert payloads as JSON POST requests", "Alerting", false,
		func(c *AppConfig) *string { return &c.AlertWebhookURL },
		optionalHTTPURL),
	boolSetting("alert_slack_enabled", "Slack alerts", "Send drift alerts to Slack", "Alerting",
		func(c *AppConfig) *bool { return &c.AlertSlackEnabled }),
	stringSetting("alert_slack_webhook_url", "Slack webhook URL", "Slack incoming webhook URL", "Alerting", false,
		func(c *AppConfig) *string { return &c.AlertSlackWebhookURL },
		optionalHTTPURL),
	boolSetting("update_check", "Check for updates", "Once a day, ask GitHub whether a newer KubeGlass is out, and show admins how to update. Nothing about your clusters is sent.", "Updates",
		func(c *AppConfig) *bool { return &c.UpdateCheck }),
}

func stringSetting(key, label, description, category string, restart bool, field func(*AppConfig) *string, validate func(string) error) setting {
	return setting{
		key: key, label: label, description: description, category: category, kind: "string", restart: restart,
		get: func(c *AppConfig) any { return *field(c) },
		set: func(c *AppConfig, raw json.RawMessage) error {
			var v string
			if err := json.Unmarshal(raw, &v); err != nil {
				return errors.New("must be a string")
			}
			v = strings.TrimSpace(v)
			if err := validate(v); err != nil {
				return err
			}
			*field(c) = v
			return nil
		},
	}
}

func boolSetting(key, label, description, category string, field func(*AppConfig) *bool) setting {
	return setting{
		key: key, label: label, description: description, category: category, kind: "bool",
		get: func(c *AppConfig) any { return *field(c) },
		set: func(c *AppConfig, raw json.RawMessage) error {
			var v bool
			if err := json.Unmarshal(raw, &v); err != nil {
				return errors.New("must be true or false")
			}
			*field(c) = v
			return nil
		},
	}
}

func optionalHTTPURL(v string) error {
	if v == "" {
		return nil
	}
	u, err := url.Parse(v)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return errors.New("must be an http or https URL")
	}
	return nil
}

func findSetting(key string) (setting, bool) {
	i := slices.IndexFunc(settings, func(s setting) bool { return s.key == key })
	if i < 0 {
		return setting{}, false
	}
	return settings[i], true
}

// SettingError reports an invalid or unknown setting in an update.
type SettingError struct {
	Key string
	Err error
}

func (e *SettingError) Error() string { return e.Key + ": " + e.Err.Error() }

func (e *SettingError) Unwrap() error { return e.Err }

// SettingsManager owns the runtime settings. It publishes the effective
// configuration as an immutable snapshot, so request handlers can read it
// without locks while an update is in progress.
type SettingsManager struct {
	path   string
	logger zerolog.Logger

	mu        sync.Mutex // serializes updates
	base      AppConfig  // configuration before overrides
	overrides map[string]json.RawMessage
	onChange  []func(*AppConfig)

	current atomic.Pointer[AppConfig]
}

// NewSettingsManager loads saved overrides and applies them to cfg. It must be
// called at startup, before anything else reads cfg, so that startup-only
// settings such as the Prometheus URL see the saved values. Overrides that no
// longer validate are ignored with a warning.
func NewSettingsManager(cfg *AppConfig) *SettingsManager {
	m := &SettingsManager{
		path:      filepath.Join(cfg.DataDir, settingsDir, settingsFile),
		logger:    log.With().Str("component", "settings").Logger(),
		base:      *cfg,
		overrides: map[string]json.RawMessage{},
	}
	for key, raw := range m.load() {
		s, ok := findSetting(key)
		if !ok {
			m.logger.Warn().Str("key", key).Msg("Ignoring saved setting that no longer exists")
			continue
		}
		probe := m.base
		if err := s.set(&probe, raw); err != nil {
			m.logger.Warn().Err(err).Str("key", key).Msg("Ignoring invalid saved setting")
			continue
		}
		m.overrides[key] = raw
	}

	effective, _ := m.build(m.overrides) // every override was validated above
	*cfg = *effective
	m.current.Store(effective)
	return m
}

// Current returns the effective configuration. Callers must not modify it.
func (m *SettingsManager) Current() *AppConfig {
	return m.current.Load()
}

// OnChange registers fn to run after every successful update.
func (m *SettingsManager) OnChange(fn func(*AppConfig)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.onChange = append(m.onChange, fn)
}

// IsSetting reports whether key names a runtime setting.
func IsSetting(key string) bool {
	_, ok := findSetting(key)
	return ok
}

// Update sets the given values and clears the overrides listed in reset,
// then saves and publishes the result. Nothing changes if any value is
// invalid; the error is then a *SettingError.
func (m *SettingsManager) Update(values map[string]json.RawMessage, reset []string) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	next := maps.Clone(m.overrides)
	for _, key := range reset {
		if !IsSetting(key) {
			return &SettingError{Key: key, Err: errors.New("unknown setting")}
		}
		delete(next, key)
	}
	for key, raw := range values {
		if !IsSetting(key) {
			return &SettingError{Key: key, Err: errors.New("unknown setting")}
		}
		next[key] = raw
	}

	effective, err := m.build(next)
	if err != nil {
		return err
	}
	if err := m.save(next); err != nil {
		return err
	}
	m.overrides = next
	m.current.Store(effective)
	for _, fn := range m.onChange {
		fn(effective)
	}
	return nil
}

// build returns a copy of the base configuration with overrides applied.
func (m *SettingsManager) build(overrides map[string]json.RawMessage) (*AppConfig, error) {
	cfg := m.base
	for _, s := range settings {
		raw, ok := overrides[s.key]
		if !ok {
			continue
		}
		if err := s.set(&cfg, raw); err != nil {
			return nil, &SettingError{Key: s.key, Err: err}
		}
	}
	return &cfg, nil
}

// SettingsResponse is the body of GET /api/v1/settings.
type SettingsResponse struct {
	Settings []SettingEntry `json:"settings"`
	IsLocal  bool           `json:"is_local"`
	Editable bool           `json:"editable"`
}

// SettingEntry describes one runtime setting and its current value.
type SettingEntry struct {
	Key         string `json:"key"`
	Label       string `json:"label"`
	Description string `json:"description"`
	Category    string `json:"category"`
	Value       any    `json:"value"`
	// Default is the value used when no override is saved.
	Default any `json:"default"`
	// Source is "override", "env" or "default".
	Source          string `json:"source"`
	Type            string `json:"type"`
	Editable        bool   `json:"editable"`
	RequiresRestart bool   `json:"requires_restart"`
}

// Response lists every runtime setting. editable reports whether a key can be
// changed by the caller; envKeys lists keys set through environment variables.
func (m *SettingsManager) Response(isLocal bool, editable func(key string) bool, envKeys map[string]bool) SettingsResponse {
	m.mu.Lock()
	overridden := maps.Clone(m.overrides)
	m.mu.Unlock()
	cfg := m.Current()

	resp := SettingsResponse{IsLocal: isLocal, Settings: make([]SettingEntry, 0, len(settings))}
	for _, s := range settings {
		source := "default"
		switch {
		case overridden[s.key] != nil:
			source = "override"
		case envKeys[s.key]:
			source = "env"
		}
		canEdit := editable(s.key)
		resp.Editable = resp.Editable || canEdit
		resp.Settings = append(resp.Settings, SettingEntry{
			Key: s.key, Label: s.label, Description: s.description, Category: s.category,
			Value: s.get(cfg), Default: s.get(&m.base), Source: source, Type: s.kind,
			Editable: canEdit, RequiresRestart: s.restart,
		})
	}
	return resp
}

// ParseUIConfigurable parses the comma-separated KUBEGLASS_UI_CONFIGURABLE
// list of setting keys that may be edited in cluster mode.
func ParseUIConfigurable(raw string) map[string]bool {
	result := make(map[string]bool)
	for key := range strings.SplitSeq(raw, ",") {
		if key = strings.TrimSpace(key); key != "" {
			result[key] = true
		}
	}
	return result
}

// DetectEnvKeys returns the runtime setting keys set through KUBEGLASS_*
// environment variables.
func DetectEnvKeys() map[string]bool {
	result := make(map[string]bool)
	for _, s := range settings {
		if _, ok := os.LookupEnv("KUBEGLASS_" + strings.ToUpper(s.key)); ok {
			result[s.key] = true
		}
	}
	return result
}

func (m *SettingsManager) load() map[string]json.RawMessage {
	return readJSONFile[map[string]json.RawMessage](m.path, "settings", m.logger)
}

func (m *SettingsManager) save(overrides map[string]json.RawMessage) error {
	return writeJSONFile(m.path, "settings", overrides)
}

// readJSONFile reads the JSON file at path into a T. A file that is
// missing or doesn't read gives the zero T, logged (but for a missing one)
// with what the file holds.
func readJSONFile[T any](path, what string, logger zerolog.Logger) T {
	var out T
	data, err := os.ReadFile(path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			logger.Warn().Err(err).Str("path", path).Msgf("Failed to read the saved %s; using defaults", what)
		}
		return out
	}
	if err := json.Unmarshal(data, &out); err != nil {
		logger.Warn().Err(err).Str("path", path).Msgf("Failed to parse the saved %s; using defaults", what)
		var zero T
		return zero
	}
	return out
}

// writeJSONFile replaces the file at path with v as indented JSON: it
// writes a temporary file next to it and renames that over it, so a
// reader never sees half a file. It creates the directory if need be.
func writeJSONFile(path, what string, v any) error {
	if err := os.MkdirAll(filepath.Dir(path), settingsDirMode); err != nil {
		return fmt.Errorf("creating the %s directory: %w", what, err)
	}
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return fmt.Errorf("encoding %s: %w", what, err)
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, settingsFileMode); err != nil {
		return fmt.Errorf("writing %s: %w", what, err)
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("saving %s: %w", what, err)
	}
	return nil
}
