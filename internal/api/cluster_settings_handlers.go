// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/metrics"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/store"
)

// Each cluster has settings of two kinds. What a person says about it (the
// name to show, the namespace to open, the production and read-only marks,
// its color, the namespaces to use) is theirs: in local mode the browser
// keeps it, and when several people sign in to one KubeGlass the server
// keeps it per user, keyed by the user name the auth middleware resolves,
// so it follows them to any browser. In local mode the browser also tells
// the server the namespaces the user works in, which the change recorder
// looks at first where KubeGlass's credentials may not list a kind in
// every namespace; the other modes have them in each user's settings. The
// Prometheus to read the cluster's metrics from is KubeGlass's, set by an
// admin, and applies at once.

const (
	// storageServer and storageBrowser say where a user's cluster settings live.
	storageServer  = "server"
	storageBrowser = "browser"

	maxClusterSettingsBody = 16 << 10
	maxAllowedNamespaces   = 100
	maxClusterDisplayName  = 100
)

// clusterColorRegex matches a color name from the UI's palette (lib/cluster-colors.ts).
var clusterColorRegex = regexp.MustCompile(`^[a-z]{1,20}$`)

// MyClusterSettings is the body of GET /api/v1/me/clusters.
type MyClusterSettings struct {
	// Storage is "server" when the server keeps the user's settings and
	// "browser" when the UI keeps them (local mode, or no data store).
	Storage string `json:"storage"`
	// User is whose settings Clusters are, with storage "server".
	User string `json:"user,omitempty"`
	// Clusters are the user's settings by kubeconfig context, with storage "server".
	Clusters map[string]store.UserClusterSettings `json:"clusters"`
	// Namespaces, in local mode only, are the namespaces the browser said
	// the user works in, by kubeconfig context (PUT
	// /api/v1/me/clusters/{cluster}/namespaces). Absent in other modes,
	// where the server doesn't take them.
	Namespaces map[string][]string `json:"namespaces,omitzero"`
}

// MyNamespaces is the body of PUT /api/v1/me/clusters/{cluster}/namespaces,
// and its answer.
type MyNamespaces struct {
	// Namespaces are the ones the user works in, the most wanted first.
	Namespaces []string `json:"namespaces"`
}

// LocalNamespaceStore keeps, in local mode, the namespaces the browser
// says the user works in, by cluster (store.Store).
type LocalNamespaceStore interface {
	LocalNamespaces() (map[string][]string, error)
	SetLocalNamespaces(cluster string, namespaces []string) (bool, error)
}

// ServerClusterSettings is the body of GET /api/v1/settings/clusters.
type ServerClusterSettings struct {
	// Clusters are KubeGlass's own settings by kubeconfig context.
	Clusters map[string]config.ClusterServerSettings `json:"clusters"`
	// Editable is whether the user may change them.
	Editable bool `json:"editable"`
}

// ClusterSettingsHandler serves the per-cluster settings.
type ClusterSettingsHandler struct {
	server *config.ClusterSettingsStore
	// users keeps each user's settings; nil when the browser keeps them.
	users interface {
		UserClusterSettings(user string) (map[string]store.UserClusterSettings, error)
		SetUserClusterSettings(user, cluster string, v store.UserClusterSettings) error
	}
	// local keeps the namespaces the browser says the user works in, in
	// local mode; nil in other modes. localChanged is told the cluster
	// whose namespaces changed.
	local        LocalNamespaceStore
	localChanged func(cluster string)
	clusterProm  *metrics.ClusterPrometheus
	// canEditServer reports whether server settings may be changed from
	// the UI at all (in a cluster, only keys in KUBEGLASS_UI_CONFIGURABLE).
	canEditServer func() bool
	isAdmin       func(user string, groups []string) bool
	logger        zerolog.Logger
}

// NewClusterSettingsHandler returns the per-cluster settings API. users is
// nil when the browser keeps each user's settings (local mode); isAdmin nil
// treats everyone as an admin.
func NewClusterSettingsHandler(server *config.ClusterSettingsStore, users *store.Store, clusterProm *metrics.ClusterPrometheus,
	canEditServer func() bool, isAdmin func(user string, groups []string) bool,
) *ClusterSettingsHandler {
	h := &ClusterSettingsHandler{
		server:        server,
		clusterProm:   clusterProm,
		canEditServer: canEditServer,
		isAdmin:       isAdmin,
		logger:        log.With().Str("component", "cluster-settings-api").Logger(),
	}
	if users != nil {
		h.users = users
	}
	if h.isAdmin == nil {
		h.isAdmin = func(string, []string) bool { return true }
	}
	if h.canEditServer == nil {
		h.canEditServer = func() bool { return true }
	}
	return h
}

// WithLocalNamespaces has the handler keep, in local, the namespaces the
// browser says the user works in, and tell changed (which may be nil) the
// cluster whose namespaces changed. Only for local mode, which has one
// user.
func (h *ClusterSettingsHandler) WithLocalNamespaces(local LocalNamespaceStore, changed func(cluster string)) *ClusterSettingsHandler {
	h.local, h.localChanged = local, changed
	return h
}

// RegisterRoutes mounts the per-cluster settings endpoints. The cluster is
// a kubeconfig context name, path-escaped. RequireAdmin guards the PUT
// under /api/v1/settings; /api/v1/me is everyone's own.
func (h *ClusterSettingsHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/me/clusters", h.handleGetMine)
	r.HandleFunc("PUT /api/v1/me/clusters/{cluster}", h.handlePutMine)
	r.HandleFunc("PUT /api/v1/me/clusters/{cluster}/namespaces", h.handlePutMyNamespaces)
	r.HandleFunc("GET /api/v1/settings/clusters", h.handleGetServer)
	r.HandleFunc("PUT /api/v1/settings/clusters/{cluster}", h.handlePutServer)
}

func (h *ClusterSettingsHandler) mine(r *http.Request) (MyClusterSettings, error) {
	resp := MyClusterSettings{Storage: storageBrowser, Clusters: map[string]store.UserClusterSettings{}}
	if h.local != nil {
		named, err := h.local.LocalNamespaces()
		if err != nil {
			// The browser sends those it has again.
			h.logger.Warn().Err(err).Msg("Some of the namespaces kept for the change recorder couldn't be read")
		}
		resp.Namespaces = named
	}
	if h.users == nil {
		return resp, nil
	}
	user, _ := getUserFromContext(r)
	clusters, err := h.users.UserClusterSettings(user)
	if err != nil {
		return resp, err
	}
	resp.Storage, resp.User, resp.Clusters = storageServer, user, clusters
	return resp, nil
}

func (h *ClusterSettingsHandler) serverSettings(r *http.Request) ServerClusterSettings {
	user, groups := getUserFromContext(r)
	admin := h.isAdmin(user, groups)
	clusters := h.server.All()
	if !admin {
		// A user and password in a Prometheus URL are for admins, who set it.
		for name, s := range clusters {
			s.PrometheusURL = withoutUserinfo(s.PrometheusURL)
			clusters[name] = s
		}
	}
	return ServerClusterSettings{Clusters: clusters, Editable: h.canEditServer() && admin}
}

// GET /api/v1/me/clusters
func (h *ClusterSettingsHandler) handleGetMine(w http.ResponseWriter, r *http.Request) {
	resp, err := h.mine(r)
	if err != nil {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError, "Failed to read your cluster settings", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, Response{Data: resp})
}

// PUT /api/v1/me/clusters/{cluster}
//
// The body replaces the signed-in user's settings for the cluster; an empty
// object removes them. With storage "browser" there is nothing to save
// here, and the answer is 409.
func (h *ClusterSettingsHandler) handlePutMine(w http.ResponseWriter, r *http.Request) {
	cluster, ok := clusterParam(w, r)
	if !ok {
		return
	}
	if h.users == nil {
		writeError(w, r, http.StatusConflict, "stored_in_browser", "Cluster settings are kept in your browser on this KubeGlass.")
		return
	}
	var v store.UserClusterSettings
	if err := json.NewDecoder(io.LimitReader(r.Body, maxClusterSettingsBody)).Decode(&v); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidJSON, "Invalid JSON")
		return
	}
	if err := cleanUserClusterSettings(&v); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, err.Error())
		return
	}
	user, _ := getUserFromContext(r)
	if err := h.users.SetUserClusterSettings(user, cluster, v); err != nil {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError, "Failed to save your cluster settings", err.Error())
		return
	}
	h.handleGetMine(w, r)
}

// PUT /api/v1/me/clusters/{cluster}/namespaces
//
// In local mode the browser says which namespaces the user works in, in
// the cluster, the most wanted first: those the change recorder looks at
// first where KubeGlass's credentials may not list a kind in every
// namespace. The body replaces what the server kept for the cluster, and
// an empty list removes it; the last write wins. Each must be a namespace
// name, and there may be at most store.MaxLocalNamespaces. In other modes
// the answer is 409: the server reads them from each user's settings.
func (h *ClusterSettingsHandler) handlePutMyNamespaces(w http.ResponseWriter, r *http.Request) {
	cluster, ok := clusterParam(w, r)
	if !ok {
		return
	}
	if h.local == nil {
		writeError(w, r, http.StatusConflict, "not_local", "Only KubeGlass in local mode takes the namespaces you work in from your browser.")
		return
	}
	var v MyNamespaces
	if err := json.NewDecoder(io.LimitReader(r.Body, maxClusterSettingsBody)).Decode(&v); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidJSON, "Invalid JSON")
		return
	}
	if len(v.Namespaces) > store.MaxLocalNamespaces {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, fmt.Sprintf("namespaces holds at most %d namespaces", store.MaxLocalNamespaces))
		return
	}
	seen := make(map[string]bool, len(v.Namespaces))
	list := make([]string, 0, len(v.Namespaces))
	for _, ns := range v.Namespaces {
		if err := validateK8sNamespace(ns); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "namespaces: "+err.Error())
			return
		}
		if !seen[ns] {
			seen[ns] = true
			list = append(list, ns)
		}
	}
	changed, err := h.local.SetLocalNamespaces(cluster, list)
	if err != nil {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError, "Failed to keep the namespaces you work in", err.Error())
		return
	}
	if changed && h.localChanged != nil {
		h.localChanged(cluster)
	}
	writeJSON(w, http.StatusOK, Response{Data: MyNamespaces{Namespaces: list}})
}

// GET /api/v1/settings/clusters
func (h *ClusterSettingsHandler) handleGetServer(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, Response{Data: h.serverSettings(r)})
}

// PUT /api/v1/settings/clusters/{cluster}
//
// The body replaces KubeGlass's settings for the cluster. Only admins may
// change them, and in a cluster only when the operator lets the UI change
// prometheus_url. A new Prometheus URL is used from the next request.
func (h *ClusterSettingsHandler) handlePutServer(w http.ResponseWriter, r *http.Request) {
	cluster, ok := clusterParam(w, r)
	if !ok {
		return
	}
	user, groups := getUserFromContext(r)
	if !h.canEditServer() {
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden,
			"Cluster Prometheus URLs are managed by the operator. Add prometheus_url to KUBEGLASS_UI_CONFIGURABLE to allow changes from the UI.")
		return
	}
	if !h.isAdmin(user, groups) {
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden, "Only KubeGlass admins can change a cluster's Prometheus URL.")
		return
	}
	var v config.ClusterServerSettings
	if err := json.NewDecoder(io.LimitReader(r.Body, maxClusterSettingsBody)).Decode(&v); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidJSON, "Invalid JSON")
		return
	}
	if err := h.server.Set(cluster, v); err != nil {
		if settingErr, ok := errors.AsType[*config.SettingError](err); ok {
			writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "Invalid setting "+settingErr.Error())
			return
		}
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError, "Failed to save cluster settings", err.Error())
		return
	}
	h.clusterProm.Forget(cluster)
	h.logger.Info().
		Str("audit", "settings").
		Str("user", user).
		Strs("groups", groups).
		Str("cluster", cluster).
		Bool("prometheus_url_set", h.server.Get(cluster).PrometheusURL != "").
		Str("request_id", middleware.GetRequestID(r.Context())).
		Msg("Cluster settings updated")
	writeJSON(w, http.StatusOK, Response{Data: h.serverSettings(r)})
}

// clusterParam returns the {cluster} path value, or answers 400.
func clusterParam(w http.ResponseWriter, r *http.Request) (string, bool) {
	cluster := r.PathValue("cluster")
	if err := validateContextName(cluster); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, err.Error())
		return "", false
	}
	return cluster, true
}

// cleanUserClusterSettings trims v and checks every field.
func cleanUserClusterSettings(v *store.UserClusterSettings) error {
	v.DisplayName = strings.TrimSpace(v.DisplayName)
	if utf8.RuneCountInString(v.DisplayName) > maxClusterDisplayName {
		return fmt.Errorf("displayName must be at most %d characters", maxClusterDisplayName)
	}
	if slices.ContainsFunc([]rune(v.DisplayName), unicode.IsControl) {
		return errors.New("displayName must be one line of text")
	}
	if v.DefaultNamespace != "" {
		if err := validateK8sNamespace(v.DefaultNamespace); err != nil {
			return fmt.Errorf("defaultNamespace: %w", err)
		}
	}
	if v.Color != "" && !clusterColorRegex.MatchString(v.Color) {
		return errors.New("color must be a color name, such as blue")
	}
	if len(v.AllowedNamespaces) > maxAllowedNamespaces {
		return fmt.Errorf("allowedNamespaces holds at most %d namespaces", maxAllowedNamespaces)
	}
	for _, ns := range v.AllowedNamespaces {
		if err := validateK8sNamespace(ns); err != nil {
			return fmt.Errorf("allowedNamespaces: %w", err)
		}
	}
	slices.Sort(v.AllowedNamespaces)
	v.AllowedNamespaces = slices.Compact(v.AllowedNamespaces)
	return nil
}

// SetClusterPrometheus gives the handler the Prometheus of each cluster
// that has a URL of its own.
func (h *Handler) SetClusterPrometheus(cp *metrics.ClusterPrometheus) {
	h.clusterProm = cp
}
