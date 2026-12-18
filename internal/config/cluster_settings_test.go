// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package config

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestClusterSettingsStore_SetSavesAndReloads(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	s := NewClusterSettingsStore(dir)
	var changed []string
	s.OnChange(func(cluster string) { changed = append(changed, cluster) })

	if err := s.Set("prod", ClusterServerSettings{PrometheusURL: " http://prom.prod:9090/ "}); err != nil {
		t.Fatal(err)
	}
	if got := s.Get("prod").PrometheusURL; got != "http://prom.prod:9090" {
		t.Errorf("Get = %q, want the trimmed URL", got)
	}
	// Saving the same value again is no change.
	if err := s.Set("prod", ClusterServerSettings{PrometheusURL: "http://prom.prod:9090"}); err != nil {
		t.Fatal(err)
	}
	if len(changed) != 1 || changed[0] != "prod" {
		t.Errorf("OnChange ran for %v, want [prod]", changed)
	}

	again := NewClusterSettingsStore(dir)
	if got := again.Get("prod").PrometheusURL; got != "http://prom.prod:9090" {
		t.Errorf("after a reload Get = %q", got)
	}
	if all := again.All(); len(all) != 1 {
		t.Errorf("All = %v", all)
	}
}

func TestClusterSettingsStore_ZeroRemoves(t *testing.T) {
	t.Parallel()
	s := NewClusterSettingsStore(t.TempDir())
	if err := s.Set("dev", ClusterServerSettings{PrometheusURL: "https://prom.dev"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Set("dev", ClusterServerSettings{}); err != nil {
		t.Fatal(err)
	}
	if _, ok := s.All()["dev"]; ok {
		t.Error("an empty value should remove the cluster's entry")
	}
}

func TestClusterSettingsStore_RejectsBadURL(t *testing.T) {
	t.Parallel()
	s := NewClusterSettingsStore(t.TempDir())
	err := s.Set("dev", ClusterServerSettings{PrometheusURL: "ftp://prom"})
	var settingErr *SettingError
	if !errors.As(err, &settingErr) || settingErr.Key != "prometheus_url" {
		t.Fatalf("Set = %v, want a prometheus_url SettingError", err)
	}
	if s.Get("dev").PrometheusURL != "" {
		t.Error("an invalid URL must not be kept")
	}
	if err := s.Set("", ClusterServerSettings{PrometheusURL: "http://p"}); err == nil {
		t.Error("a cluster name is required")
	}
}

func TestClusterSettingsStore_SkipsInvalidSaved(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, settingsDir), 0o700); err != nil {
		t.Fatal(err)
	}
	saved := `{"ok":{"prometheus_url":"http://prom:9090"},"bad":{"prometheus_url":"not a url"}}`
	if err := os.WriteFile(filepath.Join(dir, settingsDir, clusterSettingsFile), []byte(saved), 0o600); err != nil {
		t.Fatal(err)
	}
	s := NewClusterSettingsStore(dir)
	if s.Get("ok").PrometheusURL != "http://prom:9090" {
		t.Error("the valid entry should load")
	}
	if _, ok := s.All()["bad"]; ok {
		t.Error("the invalid entry should be left out")
	}
}
