// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package config

import (
	"errors"
	"fmt"
	"maps"
	"path/filepath"
	"strings"
	"sync"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
)

// Some settings belong to one cluster and to KubeGlass rather than to a
// user: the Prometheus it reads that cluster's metrics from. They are kept
// by kubeconfig context name in <data dir>/config/clusters.json, and a
// change applies at once.

const clusterSettingsFile = "clusters.json"

// maxClusterSettings bounds how many clusters the file keeps settings for.
const maxClusterSettings = 1000

// ClusterServerSettings are KubeGlass's own settings for one cluster.
type ClusterServerSettings struct {
	// PrometheusURL is the Prometheus to read the cluster's metrics from.
	// For the cluster KubeGlass starts on it comes before the server-wide
	// prometheus_url and the Prometheus found in the cluster.
	PrometheusURL string `json:"prometheus_url,omitempty"`
}

// IsZero reports whether s holds no setting.
func (s ClusterServerSettings) IsZero() bool { return s == ClusterServerSettings{} }

// Validate trims s and checks every value.
func (s *ClusterServerSettings) Validate() error {
	s.PrometheusURL = strings.TrimRight(strings.TrimSpace(s.PrometheusURL), "/")
	if err := optionalHTTPURL(s.PrometheusURL); err != nil {
		return &SettingError{Key: "prometheus_url", Err: err}
	}
	return nil
}

// ClusterSettingsStore keeps the per-cluster server settings.
type ClusterSettingsStore struct {
	path   string
	logger zerolog.Logger

	mu       sync.RWMutex
	values   map[string]ClusterServerSettings
	onChange []func(cluster string)
}

// NewClusterSettingsStore loads the per-cluster settings saved in dataDir.
// Entries that no longer validate are left out with a warning.
func NewClusterSettingsStore(dataDir string) *ClusterSettingsStore {
	s := &ClusterSettingsStore{
		path:   filepath.Join(dataDir, settingsDir, clusterSettingsFile),
		logger: log.With().Str("component", "cluster-settings").Logger(),
		values: map[string]ClusterServerSettings{},
	}
	for cluster, v := range s.load() {
		if err := v.Validate(); err != nil {
			s.logger.Warn().Err(err).Str("cluster", cluster).Msg("Ignoring invalid saved cluster setting")
			continue
		}
		if !v.IsZero() {
			s.values[cluster] = v
		}
	}
	return s
}

// Get returns the settings for cluster; the zero value when it has none.
func (s *ClusterSettingsStore) Get(cluster string) ClusterServerSettings {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.values[cluster]
}

// All returns every cluster's settings.
func (s *ClusterSettingsStore) All() map[string]ClusterServerSettings {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return maps.Clone(s.values)
}

// OnChange registers fn to run, with the cluster's name, after its
// settings change.
func (s *ClusterSettingsStore) OnChange(fn func(cluster string)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.onChange = append(s.onChange, fn)
}

// Set saves the settings for cluster; zero settings remove its entry.
// Nothing changes when a value is invalid (a *SettingError) or the file
// can't be written.
func (s *ClusterSettingsStore) Set(cluster string, v ClusterServerSettings) error {
	if cluster == "" {
		return errors.New("a cluster name is required")
	}
	if err := v.Validate(); err != nil {
		return err
	}
	s.mu.Lock()
	if s.values[cluster] == v {
		s.mu.Unlock()
		return nil
	}
	next := maps.Clone(s.values)
	if v.IsZero() {
		delete(next, cluster)
	} else {
		if _, ok := next[cluster]; !ok && len(next) >= maxClusterSettings {
			s.mu.Unlock()
			return fmt.Errorf("settings are kept for at most %d clusters", maxClusterSettings)
		}
		next[cluster] = v
	}
	if err := s.save(next); err != nil {
		s.mu.Unlock()
		return err
	}
	s.values = next
	listeners := append([]func(string){}, s.onChange...)
	s.mu.Unlock()
	for _, fn := range listeners {
		fn(cluster)
	}
	return nil
}

func (s *ClusterSettingsStore) load() map[string]ClusterServerSettings {
	return readJSONFile[map[string]ClusterServerSettings](s.path, "cluster settings", s.logger)
}

func (s *ClusterSettingsStore) save(values map[string]ClusterServerSettings) error {
	return writeJSONFile(s.path, "cluster settings", values)
}
