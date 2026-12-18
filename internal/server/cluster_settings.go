// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"net/http"

	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/api"
	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/metrics"
	"github.com/kubeglass/kubeglass/internal/store"
)

// clusterSettings loads KubeGlass's per-cluster settings and makes the
// Prometheus clients they name as they are asked for.
func (s *Server) clusterSettings() (*config.ClusterSettingsStore, *metrics.ClusterPrometheus) {
	settings := config.NewClusterSettingsStore(s.config.DataDir)
	prom := metrics.NewClusterPrometheus(s.ctx, func(cluster string) string {
		return settings.Get(cluster).PrometheusURL
	}, log.With().Str("component", "prometheus").Logger())
	return settings, prom
}

// userSettingsStore is where the server keeps each user's cluster settings,
// or nil when their browsers do.
func (s *Server) userSettingsStore() *store.Store {
	if s.config.AuthMode != "local" && s.store != nil {
		return s.store
	}
	return nil
}

// localNamespacesStore is where the server keeps the namespaces the
// browser says its one user works in, in local mode; nil in other modes.
func (s *Server) localNamespacesStore() *store.Store {
	if s.config.AuthMode == "local" && s.store != nil {
		return s.store
	}
	return nil
}

// changeNamespaces are the namespaces the change recorder looks at first
// in cluster, for the kinds KubeGlass may not list there in every
// namespace: those the users named in their settings for the cluster
// (allowed namespaces, default namespace), when the server keeps them, or
// in local mode those the browser said the user works in; then the
// context's (the kubeconfig context's, or in a cluster KubeGlass's own).
func (s *Server) changeNamespaces(cluster string) []string {
	var out []string
	if users := s.userSettingsStore(); users != nil {
		named, err := users.SettingsNamespaces(cluster)
		if err != nil {
			log.Debug().Err(err).Str("context", cluster).Msg("Some users' cluster settings couldn't be read")
		}
		out = named
	}
	if local := s.localNamespacesStore(); local != nil {
		named, err := local.ClusterLocalNamespaces(cluster)
		if err != nil {
			log.Debug().Err(err).Str("context", cluster).Msg("The namespaces kept for this cluster couldn't be read")
		}
		out = append(out, named...)
	}
	if ns := s.kubeManager.ContextNamespace(cluster); ns != "" {
		out = append(out, ns)
	}
	return out
}

// registerClusterSettings mounts the per-cluster settings API. When several
// people sign in (every auth mode but local) and there is a data store, the
// server keeps each user's settings, keyed by the user name the auth
// middleware resolves; otherwise their browser does, and in local mode
// tells the server the namespaces the user works in, for the change
// recorder, whose recorders namespacesChanged tells.
func (s *Server) registerClusterSettings(r *http.ServeMux, settings *config.ClusterSettingsStore, prom *metrics.ClusterPrometheus, configurableKeys map[string]bool, namespacesChanged func(cluster string)) {
	users := s.userSettingsStore()
	// As for the server-wide prometheus_url: in a cluster the operator decides.
	canEdit := func() bool { return !s.kubeManager.IsInCluster() || configurableKeys["prometheus_url"] }
	h := api.NewClusterSettingsHandler(settings, users, prom, canEdit, s.config.IsAdmin)
	if local := s.localNamespacesStore(); local != nil {
		h.WithLocalNamespaces(local, namespacesChanged)
	}
	h.RegisterRoutes(r)
}
