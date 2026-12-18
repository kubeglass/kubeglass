// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Handlers for the GitOps provider interface. They show whatever GitOps
// controllers the cluster runs (Argo CD, Flux CD or both) through one API.
//
// Multi-instance and multi-cluster support:
//   - Every Argo CD and Flux installation (one per namespace) is found and
//     reported with an instanceId.
//   - Applications can be filtered by instance, destCluster and repoOrg.
//   - /clusters and /topology show managed clusters and which controller
//     manages which.
//
// Nothing needs configuring: the cluster's API groups are probed on the
// first request and the result is cached. The routes are in RegisterRoutes.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/kubeglass/kubeglass/internal/gitops"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/util"
)

// GitOpsProviderHandler

// GitOpsProviderHandler handles requests for querying GitOps providers
// installed on the cluster.
type GitOpsProviderHandler struct {
	km       *k8s.KubeManager
	managers *util.TTLCache[*gitops.Manager]
	logger   zerolog.Logger
}

// NewGitOpsProviderHandler wires up GitOps endpoints backed by the given KubeManager.
func NewGitOpsProviderHandler(km *k8s.KubeManager) *GitOpsProviderHandler {
	return &GitOpsProviderHandler{
		km:       km,
		managers: util.NewTTLCache[*gitops.Manager](10*time.Minute, 500),
		logger:   log.With().Str("component", "gitops-providers").Logger(),
	}
}

// managerFor returns the GitOps manager for the request's cluster and user.
// Managers cache provider discovery, so one is kept per set of clients.
func (h *GitOpsProviderHandler) managerFor(r *http.Request) *gitops.Manager {
	kc := h.km.Request(r.Context())
	key := fmt.Sprintf("%p", kc.Clientset)
	if m, ok := h.managers.Get(key); ok {
		return m
	}
	m := gitops.NewManager(kc.Dynamic, kc.Clientset)
	h.managers.Set(key, m)
	return m
}

// RegisterRoutes mounts all GitOps provider routes onto the given router.
func (h *GitOpsProviderHandler) RegisterRoutes(r *http.ServeMux) {
	h.logger.Info().Msg("Registering GitOps provider discovery routes")

	r.HandleFunc("GET /api/v1/gitops/providers", h.handleListProviders)
	r.HandleFunc("GET /api/v1/gitops/providers/apps", h.handleListApplications)
	r.HandleFunc("GET /api/v1/gitops/providers/apps/{namespace}/{name}/tree", h.handleApplicationTree)
	r.HandleFunc("GET /api/v1/gitops/providers/apps/{namespace}/{name}/events", h.handleApplicationEvents)
	r.HandleFunc("GET /api/v1/gitops/providers/sources", h.handleListSources)
	r.HandleFunc("GET /api/v1/gitops/providers/ownership", h.handleResourceOwnership)
	r.HandleFunc("GET /api/v1/gitops/providers/clusters", h.handleManagedClusters)
	r.HandleFunc("GET /api/v1/gitops/providers/topology", h.handleTopology)
	r.HandleFunc("POST /api/v1/gitops/providers/refresh", h.handleRefresh)

	// Write operations
	r.HandleFunc("POST /api/v1/gitops/providers/apps/{namespace}/{name}/sync", h.handleSyncApplication)
	r.HandleFunc("POST /api/v1/gitops/providers/apps/{namespace}/{name}/refresh", h.handleRefreshApplication)
	r.HandleFunc("POST /api/v1/gitops/providers/apps/{namespace}/{name}/terminate", h.handleTerminateSync)
	r.HandleFunc("POST /api/v1/gitops/providers/apps/{namespace}/{name}/rollback", h.handleRollbackApplication)
	r.HandleFunc("GET /api/v1/gitops/providers/apps/{namespace}/{name}/history", h.handleSyncHistory)

	h.logger.Info().Msg("GitOps provider routes registered")
}

// GET /gitops/providers - discover installed GitOps controllers.

func (h *GitOpsProviderHandler) handleListProviders(w http.ResponseWriter, r *http.Request) {
	m := h.managerFor(r)
	providers, err := m.Discover(r.Context())
	if err != nil {
		h.logger.Error().Err(err).Str("action", "discover_providers").Msg("failed to discover GitOps providers")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Failed to discover GitOps providers", err.Error())
		return
	}

	if providers == nil {
		providers = []gitops.ProviderInfo{}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"data": providers,
	})
}

// GET /gitops/providers/apps - list all applications across providers.

func (h *GitOpsProviderHandler) handleListApplications(w http.ResponseWriter, r *http.Request) {
	m := h.managerFor(r)
	if _, err := m.Discover(r.Context()); err != nil {
		h.logger.Error().Err(err).Str("action", "discover_providers").Msg("provider discovery failed")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Provider discovery failed", err.Error())
		return
	}

	// Optional filters.
	providerFilter := r.URL.Query().Get("provider")
	instanceFilter := r.URL.Query().Get("instance")
	nsFilter := r.URL.Query().Get("namespace")
	syncFilter := r.URL.Query().Get("syncStatus")
	healthFilter := r.URL.Query().Get("healthStatus")
	clusterFilter := r.URL.Query().Get("destCluster")
	repoOrgFilter := r.URL.Query().Get("repoOrg")

	apps, failed := m.ListAllApplications(r.Context())
	if noneListed(m, failed, len(apps)) {
		writeGitOpsListError(w, r, failed, "applications")
		return
	}

	// Apply filters.
	if providerFilter != "" {
		filtered := make([]gitops.Application, 0, len(apps))
		for _, a := range apps {
			if string(a.Provider) == providerFilter {
				filtered = append(filtered, a)
			}
		}
		apps = filtered
	}

	if instanceFilter != "" {
		filtered := make([]gitops.Application, 0, len(apps))
		for _, a := range apps {
			if a.InstanceID == instanceFilter {
				filtered = append(filtered, a)
			}
		}
		apps = filtered
	}

	if nsFilter != "" {
		filtered := make([]gitops.Application, 0, len(apps))
		for _, a := range apps {
			if a.Namespace == nsFilter {
				filtered = append(filtered, a)
			}
		}
		apps = filtered
	}

	if syncFilter != "" {
		filtered := make([]gitops.Application, 0, len(apps))
		for _, a := range apps {
			if string(a.SyncStatus) == syncFilter {
				filtered = append(filtered, a)
			}
		}
		apps = filtered
	}

	if healthFilter != "" {
		filtered := make([]gitops.Application, 0, len(apps))
		for _, a := range apps {
			if string(a.HealthStatus) == healthFilter {
				filtered = append(filtered, a)
			}
		}
		apps = filtered
	}

	if clusterFilter != "" {
		filtered := make([]gitops.Application, 0, len(apps))
		for _, a := range apps {
			cluster := a.DestCluster
			if cluster == "" {
				cluster = gitops.ClusterNameFromServer(a.DestServer)
			}
			if cluster == "" {
				cluster = "in-cluster"
			}
			if cluster == clusterFilter {
				filtered = append(filtered, a)
			}
		}
		apps = filtered
	}

	if repoOrgFilter != "" {
		filtered := make([]gitops.Application, 0, len(apps))
		for _, a := range apps {
			if a.RepoOrg == repoOrgFilter {
				filtered = append(filtered, a)
			}
		}
		apps = filtered
	}

	if apps == nil {
		apps = []gitops.Application{}
	}

	writeJSON(w, http.StatusOK, withFailed(map[string]any{
		"data":  apps,
		"total": len(apps),
	}, failed))
}

// GET /gitops/providers/apps/{namespace}/{name}/tree - resource tree.

func (h *GitOpsProviderHandler) handleApplicationTree(w http.ResponseWriter, r *http.Request) {
	m := h.managerFor(r)
	namespace := r.PathValue("namespace")
	name := r.PathValue("name")

	if _, err := m.Discover(r.Context()); err != nil {
		h.logger.Error().Err(err).Str("action", "discover_providers").Msg("provider discovery failed")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Provider discovery failed", err.Error())
		return
	}

	p := h.resolveProvider(r, namespace, name)
	if p == nil {
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound,
			"GitOps application not found: "+namespace+"/"+name)
		return
	}
	tree, err := p.GetApplicationTree(r.Context(), namespace, name, appKind(r))
	if err != nil {
		h.logger.Error().Err(err).Str("namespace", namespace).Str("name", name).Msg("failed to get application tree")
		writeGitOpsError(w, r, err, name, "Failed to get the application's resources")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"data": tree,
	})
}

// GET /gitops/providers/apps/{namespace}/{name}/events - app events.

func (h *GitOpsProviderHandler) handleApplicationEvents(w http.ResponseWriter, r *http.Request) {
	m := h.managerFor(r)
	namespace := r.PathValue("namespace")
	name := r.PathValue("name")

	if _, err := m.Discover(r.Context()); err != nil {
		h.logger.Error().Err(err).Str("action", "discover_providers").Msg("provider discovery failed")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Provider discovery failed", err.Error())
		return
	}

	p := h.resolveProvider(r, namespace, name)
	if p == nil {
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound,
			"GitOps application not found: "+namespace+"/"+name)
		return
	}
	events, err := p.GetApplicationEvents(r.Context(), namespace, name, appKind(r))
	if err != nil {
		h.logger.Error().Err(err).Str("namespace", namespace).Str("name", name).Msg("failed to list application events")
		writeGitOpsError(w, r, err, name, "Failed to list the application's events")
		return
	}
	if events == nil {
		events = []gitops.AppEvent{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"data": events,
	})
}

// GET /gitops/providers/sources - list all source repositories.

func (h *GitOpsProviderHandler) handleListSources(w http.ResponseWriter, r *http.Request) {
	m := h.managerFor(r)
	if _, err := m.Discover(r.Context()); err != nil {
		h.logger.Error().Err(err).Str("action", "discover_providers").Msg("provider discovery failed")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Provider discovery failed", err.Error())
		return
	}

	sources, failed := m.ListAllSources(r.Context())
	if noneListed(m, failed, len(sources)) {
		writeGitOpsListError(w, r, failed, "sources")
		return
	}

	if sources == nil {
		sources = []gitops.Source{}
	}

	writeJSON(w, http.StatusOK, withFailed(map[string]any{
		"data": sources,
	}, failed))
}

// GET /gitops/providers/ownership - resource-to-GitOps-app reverse index.

func (h *GitOpsProviderHandler) handleResourceOwnership(w http.ResponseWriter, r *http.Request) {
	m := h.managerFor(r)
	if _, err := m.Discover(r.Context()); err != nil {
		h.logger.Error().Err(err).Str("action", "discover_providers").Msg("provider discovery failed")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Provider discovery failed", err.Error())
		return
	}

	refs, err := m.GetResourceOwnership(r.Context())
	if err != nil {
		h.logger.Error().Err(err).Str("action", "resource_ownership").Msg("failed to build ownership map")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Failed to build ownership map", err.Error())
		return
	}

	if refs == nil {
		refs = []gitops.ResourceOwnerRef{}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"data":  refs,
		"total": len(refs),
	})
}

// GET /gitops/providers/clusters - managed destination clusters.

func (h *GitOpsProviderHandler) handleManagedClusters(w http.ResponseWriter, r *http.Request) {
	m := h.managerFor(r)
	if _, err := m.Discover(r.Context()); err != nil {
		h.logger.Error().Err(err).Str("action", "discover_providers").Msg("provider discovery failed")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Provider discovery failed", err.Error())
		return
	}

	clusters, failed := m.GetManagedClusters(r.Context())
	if noneListed(m, failed, len(clusters)) {
		writeGitOpsListError(w, r, failed, "applications")
		return
	}

	if clusters == nil {
		clusters = []gitops.ManagedCluster{}
	}

	writeJSON(w, http.StatusOK, withFailed(map[string]any{
		"data":  clusters,
		"total": len(clusters),
	}, failed))
}

// GET /gitops/providers/topology - management hierarchy graph.

func (h *GitOpsProviderHandler) handleTopology(w http.ResponseWriter, r *http.Request) {
	m := h.managerFor(r)
	if _, err := m.Discover(r.Context()); err != nil {
		h.logger.Error().Err(err).Str("action", "discover_providers").Msg("provider discovery failed")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Provider discovery failed", err.Error())
		return
	}

	// The controllers are nodes whatever their lists answered, so the
	// topology answers them, and failed, when every list failed too.
	nodes, failed := m.GetTopology(r.Context())
	if nodes == nil {
		nodes = []gitops.TopologyNode{}
	}

	writeJSON(w, http.StatusOK, withFailed(map[string]any{
		"data":  nodes,
		"total": len(nodes),
	}, failed))
}

// POST /gitops/providers/refresh - invalidate discovery cache.

func (h *GitOpsProviderHandler) handleRefresh(w http.ResponseWriter, r *http.Request) {
	m := h.managerFor(r)
	m.InvalidateCache()

	providers, err := m.Discover(r.Context())
	if err != nil {
		h.logger.Error().Err(err).Str("action", "refresh_providers").Msg("failed to refresh GitOps providers")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Failed to refresh GitOps providers", err.Error())
		return
	}

	if providers == nil {
		providers = []gitops.ProviderInfo{}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"data":    providers,
		"message": "GitOps provider discovery refreshed",
	})
}

// --- Write operation handlers ---

// POST /gitops/providers/apps/{namespace}/{name}/sync - trigger sync.

func (h *GitOpsProviderHandler) handleSyncApplication(w http.ResponseWriter, r *http.Request) {
	m := h.managerFor(r)
	namespace := r.PathValue("namespace")
	name := r.PathValue("name")

	if err := util.ValidateK8sName(namespace, "namespace"); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, err.Error())
		return
	}
	if err := util.ValidateK8sName(name, "name"); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, err.Error())
		return
	}

	var opts gitops.SyncOptions
	if r.Body != nil {
		if err := json.NewDecoder(r.Body).Decode(&opts); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "invalid sync options: "+err.Error())
			return
		}
	}

	if _, err := m.Discover(r.Context()); err != nil {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Provider discovery failed", err.Error())
		return
	}

	p := h.resolveProvider(r, namespace, name)
	if p == nil {
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound,
			"GitOps application not found: "+namespace+"/"+name)
		return
	}

	opts.InitiatedBy = actorName(r)
	result, err := p.SyncApplication(r.Context(), namespace, name, appKind(r), opts)
	if err != nil {
		h.logger.Error().Err(err).Str("namespace", namespace).Str("name", name).Msg("sync failed")
		writeGitOpsError(w, r, err, name, "Failed to sync application")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{"data": result})
}

// POST /gitops/providers/apps/{namespace}/{name}/refresh - refresh app.

func (h *GitOpsProviderHandler) handleRefreshApplication(w http.ResponseWriter, r *http.Request) {
	m := h.managerFor(r)
	namespace := r.PathValue("namespace")
	name := r.PathValue("name")

	if err := util.ValidateK8sName(namespace, "namespace"); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, err.Error())
		return
	}
	if err := util.ValidateK8sName(name, "name"); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, err.Error())
		return
	}

	hard := r.URL.Query().Get("hard") == "true"

	if _, err := m.Discover(r.Context()); err != nil {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Provider discovery failed", err.Error())
		return
	}

	p := h.resolveProvider(r, namespace, name)
	if p == nil {
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound,
			"GitOps application not found: "+namespace+"/"+name)
		return
	}

	if err := p.RefreshApplication(r.Context(), namespace, name, appKind(r), hard); err != nil {
		h.logger.Error().Err(err).Str("namespace", namespace).Str("name", name).Msg("refresh failed")
		writeGitOpsError(w, r, err, name, "Failed to refresh application")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"message": "Application refresh triggered",
	})
}

// POST /gitops/providers/apps/{namespace}/{name}/terminate - cancel sync.

func (h *GitOpsProviderHandler) handleTerminateSync(w http.ResponseWriter, r *http.Request) {
	m := h.managerFor(r)
	namespace := r.PathValue("namespace")
	name := r.PathValue("name")

	if err := util.ValidateK8sName(namespace, "namespace"); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, err.Error())
		return
	}
	if err := util.ValidateK8sName(name, "name"); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, err.Error())
		return
	}

	if _, err := m.Discover(r.Context()); err != nil {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Provider discovery failed", err.Error())
		return
	}

	p := h.resolveProvider(r, namespace, name)
	if p == nil {
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound,
			"GitOps application not found: "+namespace+"/"+name)
		return
	}

	if err := p.TerminateSync(r.Context(), namespace, name, appKind(r)); err != nil {
		h.logger.Error().Err(err).Str("namespace", namespace).Str("name", name).Msg("terminate sync failed")
		writeGitOpsError(w, r, err, name, "Failed to stop the sync")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"message": "Stopping the sync",
	})
}

// POST /gitops/providers/apps/{namespace}/{name}/rollback - rollback app.

func (h *GitOpsProviderHandler) handleRollbackApplication(w http.ResponseWriter, r *http.Request) {
	m := h.managerFor(r)
	namespace := r.PathValue("namespace")
	name := r.PathValue("name")

	if err := util.ValidateK8sName(namespace, "namespace"); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, err.Error())
		return
	}
	if err := util.ValidateK8sName(name, "name"); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, err.Error())
		return
	}

	revisionStr := r.URL.Query().Get("revision")
	if revisionStr == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingQueryParam, "revision query parameter is required")
		return
	}
	revision, err := strconv.ParseInt(revisionStr, 10, 64)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, "revision must be a valid integer")
		return
	}

	if _, err := m.Discover(r.Context()); err != nil {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Provider discovery failed", err.Error())
		return
	}

	p := h.resolveProvider(r, namespace, name)
	if p == nil {
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound,
			"GitOps application not found: "+namespace+"/"+name)
		return
	}

	result, err := p.RollbackApplication(r.Context(), namespace, name, appKind(r), gitops.RollbackOptions{
		ID:          revision,
		Prune:       r.URL.Query().Get("prune") == "true",
		InitiatedBy: actorName(r),
	})
	if err != nil {
		h.logger.Error().Err(err).Str("namespace", namespace).Str("name", name).Int64("revision", revision).Msg("rollback failed")
		writeGitOpsError(w, r, err, name, "Failed to roll back application")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{"data": result})
}

// GET /gitops/providers/apps/{namespace}/{name}/history - sync history.

func (h *GitOpsProviderHandler) handleSyncHistory(w http.ResponseWriter, r *http.Request) {
	m := h.managerFor(r)
	namespace := r.PathValue("namespace")
	name := r.PathValue("name")

	if _, err := m.Discover(r.Context()); err != nil {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Provider discovery failed", err.Error())
		return
	}

	p := h.resolveProvider(r, namespace, name)
	if p == nil {
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound,
			"GitOps application not found: "+namespace+"/"+name)
		return
	}

	history, err := p.GetSyncHistory(r.Context(), namespace, name, appKind(r))
	if err != nil {
		h.logger.Error().Err(err).Str("namespace", namespace).Str("name", name).Msg("failed to get sync history")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			"Failed to get sync history", err.Error())
		return
	}

	if history == nil {
		history = []gitops.SyncHistoryEntry{}
	}

	writeJSON(w, http.StatusOK, map[string]any{"data": history, "total": len(history)})
}

// --- Helper ---

// gitopsListFailure is an installation whose list failed, in a list's
// answer: Status is the API server's (403 when the user may not list the
// kind), 504 when it didn't answer in time, 502 when it couldn't be
// reached; Message is the API server's words, or what happened. Partial
// is a list that failed for some of the installation's kinds and listed
// the others, such as Flux's HelmReleases refused and its Kustomizations
// listed.
type gitopsListFailure struct {
	InstanceID string              `json:"instanceId"`
	Provider   gitops.ProviderKind `json:"provider"`
	Status     int                 `json:"status"`
	Message    string              `json:"message"`
	Partial    bool                `json:"partial,omitempty"`
}

func listFailures(failed []gitops.InstanceError) []gitopsListFailure {
	out := make([]gitopsListFailure, 0, len(failed))
	for _, f := range failed {
		status, message := failureOf(f.Err)
		out = append(out, gitopsListFailure{InstanceID: f.InstanceID, Provider: f.Provider, Status: status, Message: message, Partial: f.Partial})
	}
	return out
}

// failureOf is the status and words of a list's err, which may join the
// errors of several kinds (a Flux installation's Kustomizations and
// HelmReleases): the first's status, and every one's words.
func failureOf(err error) (int, string) {
	parts := []error{err}
	if joined, ok := err.(interface{ Unwrap() []error }); ok {
		parts = joined.Unwrap()
	}
	status := 0
	messages := make([]string, 0, len(parts))
	for _, part := range parts {
		code, message := http.StatusInternalServerError, "the list failed"
		var apiStatus apierrors.APIStatus
		switch {
		case errors.As(part, &apiStatus) && apiStatus.Status().Code >= 400:
			code, message = int(apiStatus.Status().Code), apiStatus.Status().Message
		case errors.Is(part, context.DeadlineExceeded):
			code, message = http.StatusGatewayTimeout, "the Kubernetes API server didn't answer in time"
		case isNetworkError(part):
			code, message = http.StatusBadGateway, "the Kubernetes API server can't be reached"
		}
		if status == 0 {
			status = code
		}
		messages = append(messages, message)
	}
	return status, strings.Join(messages, "; ")
}

// noneListed reports whether every installation's list failed and gave
// nothing, so a list's answer is the error and not an empty list. One that
// listed any of its kinds, such as Flux's Kustomizations and not its
// HelmReleases, listed, even if it found none.
func noneListed(m *gitops.Manager, failed []gitops.InstanceError, listed int) bool {
	return len(failed) > 0 && len(failed) == len(m.Providers()) && listed == 0 &&
		!slices.ContainsFunc(failed, func(f gitops.InstanceError) bool { return f.Partial })
}

// withFailed adds the installations whose list failed to a list's answer,
// as failed, when there are any.
func withFailed(answer map[string]any, failed []gitops.InstanceError) map[string]any {
	if len(failed) > 0 {
		answer["failed"] = listFailures(failed)
	}
	return answer
}

// writeGitOpsListError answers a list of what (applications, sources) that
// no installation could read: 403 when every one was refused, else the
// status the first failed with, and each one's failure in failed.
func writeGitOpsListError(w http.ResponseWriter, r *http.Request, failed []gitops.InstanceError, what string) {
	failures := listFailures(failed)
	ids := make([]string, 0, len(failures))
	refused := true
	for _, f := range failures {
		ids = append(ids, f.InstanceID)
		refused = refused && f.Status == http.StatusForbidden
	}
	status, code := failures[0].Status, ErrCodeAPIUnavailable
	message := fmt.Sprintf("The Kubernetes API server didn't list the %s of any GitOps installation (%s).", what, strings.Join(ids, ", "))
	switch {
	case refused:
		status, code = http.StatusForbidden, ErrCodeForbidden
		message = fmt.Sprintf("You may not list the %s of any GitOps installation here (%s).", what, strings.Join(ids, ", "))
	case status == http.StatusGatewayTimeout:
		code = ErrCodeTimeout
	case status == http.StatusUnauthorized:
		code = ErrCodeUnauthorized
	case status < 500:
		status = http.StatusBadGateway
	}
	writeJSON(w, status, struct {
		ErrorResponse
		Failed []gitopsListFailure `json:"failed"`
	}{ErrorResponse{Error: code, Message: message, RequestID: middleware.GetRequestID(r.Context())}, failures})
}

// writeGitOpsError answers a failed action on application name: 409 with
// the reason when the controller's rules or the application's state rule
// it out, the API server's own status when it refused (403 when the
// user's RBAC doesn't allow the change), 500 otherwise.
func writeGitOpsError(w http.ResponseWriter, r *http.Request, err error, name, failed string) {
	var refused *gitops.RefusedError
	var status apierrors.APIStatus
	switch {
	case errors.As(err, &refused):
		writeError(w, r, http.StatusConflict, ErrCodeConflict, refused.Reason)
	case errors.As(err, &status):
		formatResourceError(w, r, err, "application", name)
	default:
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError, failed, err.Error())
	}
}

// resolveProvider finds the provider that manages the given application,
// of the kind ?kind= names if it does. It uses the ?instance= query param
// as a hint and falls back to trying all providers.
func (h *GitOpsProviderHandler) resolveProvider(r *http.Request, namespace, name string) gitops.Provider {
	m := h.managerFor(r)
	instanceHint := r.URL.Query().Get("instance")
	kind := appKind(r)

	if instanceHint != "" {
		if p := m.GetProviderByInstance(instanceHint); p != nil {
			if _, err := p.GetApplication(r.Context(), namespace, name, kind); err == nil {
				return p
			}
		}
	}

	for _, p := range m.Providers() {
		if _, err := p.GetApplication(r.Context(), namespace, name, kind); err == nil {
			return p
		}
	}

	return nil
}

// appKind is the kind of application the request names (?kind=, its
// rawKind): a Flux Kustomization and a HelmRelease can share a name.
// Empty is any kind.
func appKind(r *http.Request) string {
	return r.URL.Query().Get("kind")
}
