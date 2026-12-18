// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Install, upgrade and repository handlers, using the Helm Go SDK in-process.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/gofrs/flock"
	"helm.sh/helm/v4/pkg/action"
	"helm.sh/helm/v4/pkg/chart"
	"helm.sh/helm/v4/pkg/chart/loader"
	"helm.sh/helm/v4/pkg/cli"
	"helm.sh/helm/v4/pkg/helmpath"
	"helm.sh/helm/v4/pkg/kube"
	rv1 "helm.sh/helm/v4/pkg/release/v1"
	repo "helm.sh/helm/v4/pkg/repo/v1"
	"sigs.k8s.io/yaml"

	"github.com/kubeglass/kubeglass/internal/audit"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Configuration

const (
	// maxValuesSize is the maximum size for user-supplied Helm values YAML (1 MiB).
	maxValuesSize = 1 << 20

	// defaultInstallTimeout is the default timeout in seconds for install/upgrade
	// operations if the caller does not specify one.
	defaultInstallTimeout = 300
)

// helmChartNameRegex validates Helm chart names.
var helmChartNameRegex = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9\-]*[a-zA-Z0-9])?(/[a-zA-Z0-9]([a-zA-Z0-9\-]*[a-zA-Z0-9])?)?$`)

// helmRepoNameRegex validates Helm repository names: lowercase alphanumeric
// characters and hyphens, max 63 characters.
var helmRepoNameRegex = regexp.MustCompile(`^[a-z0-9]([a-z0-9\-]*[a-z0-9])?$`)

// validateChartName checks that a chart name matches accepted formats.
func validateChartName(name string) error {
	if name == "" {
		return fmt.Errorf("chart name must not be empty")
	}
	if len(name) > 128 {
		return fmt.Errorf("chart name must be at most 128 characters, got %d", len(name))
	}
	if !helmChartNameRegex.MatchString(name) {
		return fmt.Errorf("chart name %q is invalid: must consist of alphanumeric characters, hyphens, or a single slash for org/chart format", name)
	}
	return nil
}

// validateRepoURL checks that a Helm repository URL uses an accepted scheme
// and does not point at cloud metadata endpoints or private network addresses.
func validateRepoURL(ctx context.Context, rawURL string) error {
	if rawURL == "" {
		return fmt.Errorf("repository URL must not be empty")
	}
	if !strings.HasPrefix(rawURL, "https://") && !strings.HasPrefix(rawURL, "http://") && !strings.HasPrefix(rawURL, "oci://") {
		return fmt.Errorf("repository URL must start with https://, http://, or oci://")
	}
	// Parse and resolve the hostname to block SSRF against internal services.
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return fmt.Errorf("invalid repository URL: %w", err)
	}
	hostname := parsed.Hostname()
	// Block well-known cloud metadata endpoints.
	if hostname == "169.254.169.254" || hostname == "metadata.google.internal" {
		return fmt.Errorf("repository URL must not point at cloud metadata endpoints")
	}
	// Resolve hostname and reject non-public addresses. Helm's getter builds
	// its own transport (per-repo TLS settings), so this check runs before
	// connecting rather than at dial time.
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", hostname)
	if err != nil {
		// DNS resolution failure - allow the URL; Helm will fail with a
		// descriptive error if the host is truly unreachable.
		return nil //nolint:nilerr // see comment above
	}
	for _, ip := range ips {
		if !util.IsPublicAddr(ip) {
			return fmt.Errorf("repository URL must not resolve to a private or internal address (%s)", ip)
		}
	}
	return nil
}

// validateRepoName checks that a Helm repository name is valid.
func validateRepoName(name string) error {
	if name == "" {
		return fmt.Errorf("repository name must not be empty")
	}
	if len(name) > 63 {
		return fmt.Errorf("repository name must be at most 63 characters, got %d", len(name))
	}
	if !helmRepoNameRegex.MatchString(name) {
		return fmt.Errorf("repository name %q is invalid: must consist of lowercase alphanumeric characters or hyphens", name)
	}
	return nil
}

// HelmInstallRequest is the JSON body for installing a new Helm release.
type HelmInstallRequest struct {
	ReleaseName string `json:"releaseName"`

	// Namespace is the target Kubernetes namespace. Required.
	Namespace string `json:"namespace"`

	// ChartName is the chart to install (e.g., "nginx"). Required.
	ChartName string `json:"chartName"`

	// RepoURL is the chart repository URL. Required.
	RepoURL string `json:"repoURL"`

	// Version is the chart version constraint. Empty string means latest.
	Version string `json:"version"`

	// Values is a YAML string of user-supplied values to override chart defaults.
	Values string `json:"values"`

	// CreateNamespace creates the target namespace if it does not exist.
	CreateNamespace bool `json:"createNamespace"`

	// DryRun simulates the install without making changes.
	DryRun bool `json:"dryRun"`

	// Wait blocks until all resources are ready.
	Wait bool `json:"wait"`

	// Timeout is the maximum seconds Helm waits for the objects (and
	// hooks). Defaults to 300 if zero or negative; at most 1800.
	Timeout int `json:"timeout"`

	// OperationID names the install, for following it at
	// GET /api/v1/helm/operations/{id}. Optional: without one the answer
	// names a new one.
	OperationID string `json:"operationId"`
}

// HelmUpgradeRequest is the JSON body for upgrading an existing Helm release.
type HelmUpgradeRequest struct {
	// ChartName is the chart to upgrade to. Required.
	ChartName string `json:"chartName"`

	// RepoURL is the chart repository URL. Required.
	RepoURL string `json:"repoURL"`

	// Version is the chart version constraint. Empty string means latest.
	Version string `json:"version"`

	// Values is a YAML string of user-supplied values.
	Values string `json:"values"`

	// DryRun simulates the upgrade without making changes.
	DryRun bool `json:"dryRun"`

	// Wait blocks until all resources are ready.
	Wait bool `json:"wait"`

	// Timeout is the maximum seconds Helm waits for the objects (and
	// hooks). Defaults to 300 if zero or negative; at most 1800.
	Timeout int `json:"timeout"`

	// ReuseValues reuses the values from the previous release when upgrading.
	ReuseValues bool `json:"reuseValues"`

	// ResetValues resets all values to the chart defaults.
	ResetValues bool `json:"resetValues"`

	// ResetThenReuseValues starts from the new chart's defaults and applies
	// the previous release's values, then Values, on top. Unlike
	// ReuseValues, defaults the new chart version adds take effect.
	ResetThenReuseValues bool `json:"resetThenReuseValues"`

	// ForceConflicts takes over the fields the chart sets that other field
	// managers own, such as replicas kubectl scale set, as helm upgrade
	// --force-conflicts does; without it such an upgrade fails, and its dry
	// run says which fields. It applies to releases Helm applies with
	// server-side apply; one Helm 3 installed is upgraded with a three-way
	// merge, which overwrites them anyway.
	ForceConflicts bool `json:"forceConflicts"`

	// OperationID names the upgrade, for following it at
	// GET /api/v1/helm/operations/{id}. Optional: without one the answer
	// names a new one.
	OperationID string `json:"operationId"`
}

// HelmAddRepoRequest is the JSON body for adding a Helm chart repository.
type HelmAddRepoRequest struct {
	// Name is the local name for the repository. Required.
	Name string `json:"name"`

	// URL is the repository URL. Required.
	URL string `json:"url"`
}

// RegisterSDKRoutes mounts the Helm SDK-style routes onto the given router.
// These routes are separate from the existing CLI-based routes registered by
// RegisterRoutes and provide install, upgrade, repo add, and chart search.
//
// Route hierarchy (all under the caller-provided prefix, e.g. /api/v1):
//
//	POST   /helm/releases                      -> install a new release
//	PUT    /helm/releases/{namespace}/{name}    -> upgrade an existing release
//	GET    /helm/repos                         -> list chart repositories
//	POST   /helm/repos                         -> add a chart repository
//	DELETE /helm/repos/{name}                  -> remove a chart repository
//	POST   /helm/repos/update                  -> refresh the repositories' indexes
//	GET    /helm/repos/{name}/charts            -> search charts in a repository
//	GET    /helm/charts/versions               -> a chart's versions
//	GET    /helm/charts/values                 -> a chart version's default values
//	GET    /helm/charts/readme                 -> a chart version's README
//	GET    /helm/charts/latest                 -> the newest versions of charts in the repositories
func (h *HelmHandler) RegisterSDKRoutes(r *http.ServeMux) {
	h.logger.Info().Msg("Registering Helm SDK-style routes")

	r.HandleFunc("POST /api/v1/helm/releases", h.handleInstallRelease)
	r.HandleFunc("PUT /api/v1/helm/releases/{namespace}/{name}", h.handleUpgradeRelease)
	r.HandleFunc("GET /api/v1/helm/repos", h.handleListRepos)
	r.HandleFunc("POST /api/v1/helm/repos", h.handleAddRepo)
	r.HandleFunc("DELETE /api/v1/helm/repos/{name}", h.handleRemoveRepo)
	r.HandleFunc("POST /api/v1/helm/repos/update", h.handleUpdateRepos)
	r.HandleFunc("GET /api/v1/helm/repos/{name}/charts", h.handleSearchCharts)
	r.HandleFunc("GET /api/v1/helm/charts/versions", h.handleChartVersions)
	r.HandleFunc("GET /api/v1/helm/charts/values", h.handleChartValues)
	r.HandleFunc("GET /api/v1/helm/charts/readme", h.handleChartReadme)
	r.HandleFunc("GET /api/v1/helm/charts/latest", h.handleChartLatest)

	h.logger.Info().Msg("Helm SDK-style routes registered")
}

// handleInstallRelease installs a new Helm release using the Helm SDK.
//
// POST /api/v1/helm/releases
//
// Request body: HelmInstallRequest (JSON). A dry run answers 201 with what
// the release would be. An install is checked, then runs in the
// background (answerOperation): with Prefer: respond-async the answer is
// 202 with the operation (HelmOperation), which
// GET /api/v1/helm/operations/{id} follows to its end; without it, 201 or
// the error as before when it ends within the route's deadline, and 202
// with a Location header when it doesn't.
func (h *HelmHandler) handleInstallRelease(w http.ResponseWriter, r *http.Request) {
	var req HelmInstallRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, maxHelmBodySize)).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidBody,
			"request body must be valid JSON conforming to HelmInstallRequest")
		return
	}
	// The path doesn't name the release; a dry run changes nothing and isn't audited.
	audit.Target(r.Context(), req.Namespace, req.ReleaseName)
	if req.DryRun {
		audit.DryRun(r.Context())
	}

	if err := validateHelmReleaseName(req.ReleaseName); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}
	if err := validateK8sNamespace(req.Namespace); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}
	if err := validateChartName(req.ChartName); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}
	if err := validateRepoURL(r.Context(), req.RepoURL); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}
	if len(req.Values) > maxValuesSize {
		writeError(w, r, http.StatusBadRequest, ErrCodeBodyTooLarge,
			fmt.Sprintf("values YAML exceeds maximum size of %d bytes", maxValuesSize))
		return
	}
	vals, err := parseHelmValues(req.Values)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidBody, "invalid values YAML: "+err.Error())
		return
	}
	timeout := helmTimeout(req.Timeout)

	h.logger.Info().
		Str("release", req.ReleaseName).
		Str("namespace", req.Namespace).
		Str("chart", req.ChartName).
		Str("repo", req.RepoURL).
		Bool("dryRun", req.DryRun).
		Msg("Installing Helm release")

	install := func(ctx context.Context, ac *action.Configuration, op *helmOp) (*rv1.Release, error) {
		a := action.NewInstall(ac)
		a.ReleaseName = req.ReleaseName
		a.Namespace = req.Namespace
		a.CreateNamespace = req.CreateNamespace
		a.DryRunStrategy = dryRunStrategy(req.DryRun)
		a.WaitStrategy = waitStrategy(req.Wait)
		a.Timeout = timeout
		a.Version = req.Version
		chartObj, err := h.loadChart(ctx, op, req.RepoURL, req.ChartName, req.Version)
		if err != nil {
			return nil, err
		}
		return asRelease(a.RunWithContext(ctx, chartObj, vals))
	}
	classify := func(err error) (string, int, string) {
		return classifyRunError(err, "install", req.ReleaseName, req.Namespace)
	}

	if req.DryRun {
		ac, err := h.newActionConfig(r, req.Namespace)
		if err != nil {
			h.logger.Error().Err(err).Msg("Failed to create Helm action configuration")
			writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError, "failed to initialize Helm", err.Error())
			return
		}
		ctx, cancel := answerBy(r)
		defer cancel()
		rel, err := install(ctx, ac, nil)
		if err != nil {
			h.logger.Warn().Err(noCredentials(err)).Msg("Helm install dry run failed")
			code, status, msg := classify(err)
			writeError(w, r, status, code, msg)
			return
		}
		result := helmRunResult("installed", rel, true)
		result["check"] = h.checkRendered(ctx, ac, req.Namespace, rel.Manifest, conflictsForced(rel.ApplyMethod, false))
		writeJSON(w, http.StatusCreated, Response{Data: result})
		return
	}

	op, ok := h.startOperation(w, r, req.OperationID, "install", req.Namespace, req.ReleaseName)
	if !ok {
		return
	}
	ac, err := h.newTrackedActionConfig(r, req.Namespace, op)
	if err != nil {
		op.finish(err)
		h.logger.Error().Err(err).Msg("Failed to create Helm action configuration")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError, "failed to initialize Helm", err.Error())
		return
	}
	h.startInBackground(r, op, chartFetchTimeout+timeout+helmRunGrace, func(ctx context.Context) (any, error) {
		rel, err := install(ctx, ac, op)
		if err != nil {
			return nil, err
		}
		return helmRunResult("installed", rel, false), nil
	}, classify)
	h.answerOperation(w, r, op, http.StatusCreated)
}

// handleUpgradeRelease upgrades an existing Helm release using the Helm SDK.
//
// PUT /api/v1/helm/releases/{namespace}/{name}
//
// Request body: HelmUpgradeRequest (JSON). A dry run answers 200 with what
// the release would be; an upgrade answers 200 when it ends within the
// route's deadline, or 202 with its operation, as an install does.
func (h *HelmHandler) handleUpgradeRelease(w http.ResponseWriter, r *http.Request) {
	namespace, name, err := helmPathVars(r)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}

	var req HelmUpgradeRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, maxHelmBodySize)).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidBody,
			"request body must be valid JSON conforming to HelmUpgradeRequest")
		return
	}
	// A dry run changes nothing and isn't audited.
	if req.DryRun {
		audit.DryRun(r.Context())
	}

	if err := validateChartName(req.ChartName); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}
	if err := validateRepoURL(r.Context(), req.RepoURL); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}
	if len(req.Values) > maxValuesSize {
		writeError(w, r, http.StatusBadRequest, ErrCodeBodyTooLarge,
			fmt.Sprintf("values YAML exceeds maximum size of %d bytes", maxValuesSize))
		return
	}
	vals, err := parseHelmValues(req.Values)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidBody, "invalid values YAML: "+err.Error())
		return
	}
	timeout := helmTimeout(req.Timeout)

	h.logger.Info().
		Str("release", name).
		Str("namespace", namespace).
		Str("chart", req.ChartName).
		Str("repo", req.RepoURL).
		Bool("dryRun", req.DryRun).
		Bool("reuseValues", req.ReuseValues).
		Bool("resetThenReuseValues", req.ResetThenReuseValues).
		Msg("Upgrading Helm release")

	upgrade := func(ctx context.Context, ac *action.Configuration, op *helmOp) (*rv1.Release, error) {
		a := action.NewUpgrade(ac)
		a.Namespace = namespace
		a.DryRunStrategy = dryRunStrategy(req.DryRun)
		a.WaitStrategy = waitStrategy(req.Wait)
		a.ReuseValues = req.ReuseValues
		a.ResetValues = req.ResetValues
		a.ResetThenReuseValues = req.ResetThenReuseValues
		a.ForceConflicts = upgradeForcesConflicts(ac, name, req.ForceConflicts)
		a.Timeout = timeout
		a.Version = req.Version
		chartObj, err := h.loadChart(ctx, op, req.RepoURL, req.ChartName, req.Version)
		if err != nil {
			return nil, err
		}
		return asRelease(a.RunWithContext(ctx, name, chartObj, vals))
	}
	classify := func(err error) (string, int, string) {
		return classifyRunError(err, "upgrade", name, namespace)
	}

	if req.DryRun {
		ac, err := h.newActionConfig(r, namespace)
		if err != nil {
			h.logger.Error().Err(err).Msg("Failed to create Helm action configuration")
			writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError, "failed to initialize Helm", err.Error())
			return
		}
		ctx, cancel := answerBy(r)
		defer cancel()
		rel, err := upgrade(ctx, ac, nil)
		if err != nil {
			h.logger.Warn().Err(noCredentials(err)).Msg("Helm upgrade dry run failed")
			code, status, msg := classify(err)
			writeError(w, r, status, code, msg)
			return
		}
		result := helmRunResult("upgraded", rel, true)
		result["check"] = h.checkRendered(ctx, ac, namespace, rel.Manifest, conflictsForced(rel.ApplyMethod, req.ForceConflicts))
		writeJSON(w, http.StatusOK, Response{Data: result})
		return
	}

	op, ok := h.startOperation(w, r, req.OperationID, "upgrade", namespace, name)
	if !ok {
		return
	}
	ac, err := h.newTrackedActionConfig(r, namespace, op)
	if err != nil {
		op.finish(err)
		h.logger.Error().Err(err).Msg("Failed to create Helm action configuration")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError, "failed to initialize Helm", err.Error())
		return
	}
	h.startInBackground(r, op, chartFetchTimeout+timeout+helmRunGrace, func(ctx context.Context) (any, error) {
		rel, err := upgrade(ctx, ac, op)
		if err != nil {
			return nil, err
		}
		return helmRunResult("upgraded", rel, false), nil
	}, classify)
	h.answerOperation(w, r, op, http.StatusOK)
}

const (
	// maxHelmTimeout is the longest Helm may wait for an install or
	// upgrade's objects, whatever the request asks.
	maxHelmTimeout = 30 * time.Minute

	// helmRunGrace is how long an operation may take beyond getting the
	// chart and Helm's wait timeout: for applying it and running hooks.
	helmRunGrace = 2 * time.Minute
)

// chartFetchTimeout bounds getting an install's or upgrade's chart: the
// repository's index and the archive, or an OCI pull. Tests shorten it.
var chartFetchTimeout = 4 * time.Minute

// helmTimeout is Helm's wait timeout for a request's timeout in seconds:
// the default without one, at most maxHelmTimeout.
func helmTimeout(seconds int) time.Duration {
	if seconds <= 0 {
		seconds = defaultInstallTimeout
	}
	return min(time.Duration(seconds)*time.Second, maxHelmTimeout)
}

// startOperation records a new operation for the request, or answers why
// it can't: 409 for an ID in use, 429 while the user runs too many, 503
// while everyone does.
func (h *HelmHandler) startOperation(w http.ResponseWriter, r *http.Request, id, action, namespace, name string) (*helmOp, bool) {
	op, err := h.ops.start(r, id, action, namespace, name)
	switch {
	case errors.Is(err, errHelmOperationExists):
		writeError(w, r, http.StatusConflict, ErrCodeConflict, "a Helm operation with this ID exists; start it with a new one")
		return nil, false
	case errors.Is(err, errTooManyUserHelmOperations):
		writeError(w, r, http.StatusTooManyRequests, ErrCodeTooManyHelmOperations, err.Error())
		return nil, false
	case err != nil:
		writeError(w, r, http.StatusServiceUnavailable, ErrCodeTooManyHelmOperations, err.Error())
		return nil, false
	}
	return op, true
}

// chartError is a chart that couldn't be fetched or loaded.
type chartError struct {
	err    error
	loaded bool
}

func (e *chartError) Error() string { return e.err.Error() }
func (e *chartError) Unwrap() error { return e.err }

// loadChart fetches a chart version from repoURL, within chartFetchTimeout
// and before ctx ends, and loads it.
func (h *HelmHandler) loadChart(ctx context.Context, op *helmOp, repoURL, name, version string) (chart.Charter, error) {
	op.step("chart")
	// The chart has a deadline of its own, apart from Helm's wait: a
	// registry that never answers can't hold the operation, and its slot.
	ctx, cancel := context.WithTimeout(ctx, chartFetchTimeout)
	defer cancel()
	path, err := h.fetchChart(ctx, cli.New(), repoURL, name, version)
	if err != nil {
		h.logger.Warn().Err(noCredentials(err)).Str("chart", name).Msg("Failed to locate chart")
		return nil, &chartError{err: err}
	}
	c, err := loader.Load(path)
	if err != nil {
		h.logger.Warn().Err(noCredentials(err)).Str("chart", name).Msg("Failed to load chart")
		return nil, &chartError{err: err, loaded: true}
	}
	return c, nil
}

// classifyRunError is classifySDKError for an install or upgrade, whose
// chart may not have been fetched or loaded.
func classifyRunError(err error, operation, releaseName, namespace string) (string, int, string) {
	var ce *chartError
	if errors.As(err, &ce) {
		if ce.loaded {
			return ErrCodeHelmError, http.StatusInternalServerError, "failed to load chart: " + ce.err.Error()
		}
		return ErrCodeNotFound, http.StatusNotFound, "could not get the chart: " + ce.err.Error()
	}
	return classifySDKError(err, operation, releaseName, namespace)
}

// HelmHook is a hook a dry run rendered, a Job run before or after an install, say.
type HelmHook struct {
	Path     string   `json:"path"`
	Events   []string `json:"events"`
	Manifest string   `json:"manifest"`
}

// helmRunResult is what an install or upgrade answers. A dry run also has
// what the release would be: its objects, hooks, notes and user-supplied
// values, with Secret values hashed as in the release's manifest.
func helmRunResult(status string, rel *rv1.Release, dryRun bool) map[string]any {
	out := map[string]any{
		"status":    status,
		"name":      rel.Name,
		"namespace": rel.Namespace,
		"release":   helmReleaseToResponse(rel),
	}
	if !dryRun {
		return out
	}
	hooks := make([]HelmHook, 0, len(rel.Hooks))
	for _, hk := range rel.Hooks {
		if hk == nil {
			continue
		}
		events := make([]string, 0, len(hk.Events))
		for _, e := range hk.Events {
			events = append(events, string(e))
		}
		hooks = append(hooks, HelmHook{Path: hk.Path, Events: events, Manifest: digestManifestSecrets(hk.Manifest, nil)})
	}
	notes := ""
	if rel.Info != nil {
		notes = rel.Info.Notes
	}
	config := rel.Config
	if config == nil {
		config = map[string]any{}
	}
	// Secrets as the release's manifest shows them, so they compare.
	out["manifest"] = digestManifestSecrets(rel.Manifest, nil)
	out["hooks"] = hooks
	out["notes"] = notes
	out["config"] = config
	return out
}

// handleAddRepo adds a chart repository to Helm's repositories file, as
// helm repo add does, once its index has downloaded. A name another URL
// has is refused (409, ErrCodeRepoNameTaken), not replaced, so a
// repository every user of a shared KubeGlass relies on stays as it is.
// The same name and URL again keep the entry, TLS settings included, and
// download its index again (status "exists"). With other credentials in
// the URL, which only an admin may send, the entry takes them once the
// index downloads with them (status "updated").
//
// POST /api/v1/helm/repos
//
// Request body: HelmAddRepoRequest (JSON).
func (h *HelmHandler) handleAddRepo(w http.ResponseWriter, r *http.Request) {
	var req HelmAddRepoRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, maxHelmBodySize)).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidBody,
			"request body must be valid JSON conforming to HelmAddRepoRequest")
		return
	}

	if err := validateRepoName(req.Name); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}
	if err := validateRepoURL(r.Context(), req.URL); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}

	h.logger.Info().
		Str("repoName", req.Name).
		Str("repoURL", withoutUserinfo(req.URL)).
		Msg("Adding Helm repository")

	settings := cli.New()
	ctx, cancel := answerBy(r)
	defer cancel()
	repoFile := settings.RepositoryConfig
	// The repository file can hold credentials, so keep it private to this user.
	if err := os.MkdirAll(filepath.Dir(repoFile), 0o700); err != nil {
		h.logger.Error().Err(err).Msg("Failed to create repo config directory")
		writeRepoFileError(w, r, repoFile, repoFileAdd, err, "failed to initialize repository configuration")
		return
	}
	// helm repo add takes the same lock, so neither loses the other's change.
	unlock, err := lockRepoFile(ctx, repoFile)
	switch {
	case errors.Is(err, errRepoFileLocked):
		writeDetailedError(w, r, http.StatusServiceUnavailable, ErrCodeHelmError,
			"another change to the chart repositories is in progress; try again", err.Error())
		return
	case err != nil:
		writeRepoFileError(w, r, repoFile, repoFileAdd, err, "the repositories file can't be locked")
		return
	}
	defer unlock()

	f, err := repo.LoadFile(repoFile)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		f = repo.NewFile()
	case err != nil:
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError,
			fmt.Sprintf("the repositories file %s can't be read, so KubeGlass leaves it as it is; fix it or move it away", repoFile), err.Error())
		return
	}

	if existing := f.Get(req.Name); existing != nil {
		if !sameRepoURL(withoutUserinfo(existing.URL), withoutUserinfo(req.URL)) {
			writeError(w, r, http.StatusConflict, ErrCodeRepoNameTaken,
				fmt.Sprintf("a repository named %q already exists, at %s; pick another name, or update %q instead", req.Name, withoutUserinfo(existing.URL), req.Name))
			return
		}
		if updated, ok := withNewCredentials(existing, req.URL); ok {
			h.updateRepoCredentials(ctx, w, r, settings, f, updated, repoFile)
			return
		}
		if up := h.updateRepo(ctx, settings, existing); up.Error != "" {
			writeError(w, r, http.StatusBadGateway, ErrCodeHelmError, up.Error)
			return
		}
		writeJSON(w, http.StatusOK, Response{Data: map[string]string{
			"status":  "exists",
			"name":    req.Name,
			"url":     withoutUserinfo(existing.URL),
			"message": fmt.Sprintf("Helm repository %q was already there; its index was updated", req.Name),
		}})
		return
	}

	// Download and verify the index into Helm's cache, through the chart
	// transport. Credentials in the URL are kept apart from it, as helm repo
	// add --username keeps them: Helm sends them to the repository's host
	// only, and names the URL in its errors without them.
	entry := &repo.Entry{Name: req.Name, URL: withoutUserinfo(req.URL)}
	entry.Username, entry.Password = urlCredentials(req.URL)
	if up := h.updateRepo(ctx, settings, entry); up.Error != "" {
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeHelmError,
			fmt.Sprintf("repository %q is not reachable or does not have a valid index", req.Name), up.Error)
		return
	}

	f.Update(entry)
	if err := writeRepoFile(f, repoFile); err != nil {
		h.logger.Error().Err(err).Msg("Failed to write repo file")
		writeRepoFileError(w, r, repoFile, repoFileAdd, err, "failed to save repository configuration")
		return
	}

	writeJSON(w, http.StatusCreated, Response{
		Data: map[string]string{
			"status":  "added",
			"name":    req.Name,
			"url":     withoutUserinfo(req.URL),
			"message": fmt.Sprintf("Helm repository %q has been added and updated", req.Name),
		},
	})
}

// handleRemoveRepo removes a chart repository from Helm's repositories
// file, and its index and chart list from Helm's cache, as helm repo
// remove does. Releases installed from it stay; their charts just can't be
// found there any more.
//
// DELETE /api/v1/helm/repos/{name}
func (h *HelmHandler) handleRemoveRepo(w http.ResponseWriter, r *http.Request) {
	// Any name the file may have, as helm repo add takes more than the app
	// does, that is one path segment, so its cache files are in the cache.
	name := r.PathValue("name")
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\\x00") || len(name) > 253 {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, fmt.Sprintf("%q can't be the name of a Helm repository", name))
		return
	}
	settings := cli.New()
	ctx, cancel := answerBy(r)
	defer cancel()
	repoFile := settings.RepositoryConfig
	// helm repo remove takes the same lock as add.
	unlock, err := lockRepoFile(ctx, repoFile)
	switch {
	case errors.Is(err, fs.ErrNotExist), errors.Is(err, syscall.ENOENT):
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound, fmt.Sprintf("there is no Helm repository named %q", name))
		return
	case errors.Is(err, errRepoFileLocked):
		writeDetailedError(w, r, http.StatusServiceUnavailable, ErrCodeHelmError,
			"another change to the chart repositories is in progress; try again", err.Error())
		return
	case err != nil:
		writeRepoFileError(w, r, repoFile, repoFileRemove, err, "the repositories file can't be locked")
		return
	}
	defer unlock()

	f, err := repo.LoadFile(repoFile)
	switch {
	case errors.Is(err, fs.ErrNotExist) || (err == nil && !f.Has(name)):
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound, fmt.Sprintf("there is no Helm repository named %q", name))
		return
	case err != nil:
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError,
			fmt.Sprintf("the repositories file %s can't be read, so KubeGlass leaves it as it is; fix it or move it away", repoFile), err.Error())
		return
	}
	f.Remove(name)
	if err := writeRepoFile(f, repoFile); err != nil {
		h.logger.Error().Err(err).Msg("Failed to write repo file")
		writeRepoFileError(w, r, repoFile, repoFileRemove, err, "failed to save repository configuration")
		return
	}
	// The name is one path segment, so these are files in the cache.
	for _, cached := range []string{helmpath.CacheIndexFile(name), helmpath.CacheChartsFile(name)} {
		if err := os.Remove(filepath.Join(settings.RepositoryCache, cached)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			h.logger.Warn().Err(err).Str("repoName", name).Msg("Couldn't remove a removed Helm repository's cached index")
		}
	}
	h.logger.Info().Str("repoName", name).Msg("Removed Helm repository")
	writeJSON(w, http.StatusOK, Response{Data: map[string]string{
		"status":  "removed",
		"name":    name,
		"message": fmt.Sprintf("Helm repository %q has been removed", name),
	}})
}

// updateRepoCredentials saves updated, an entry in f with new
// credentials, once its index downloads with them; until then the entry
// keeps its old ones.
func (h *HelmHandler) updateRepoCredentials(ctx context.Context, w http.ResponseWriter, r *http.Request, settings *cli.EnvSettings, f *repo.File, updated *repo.Entry, repoFile string) {
	if up := h.updateRepo(ctx, settings, updated); up.Error != "" {
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeHelmError,
			fmt.Sprintf("repository %q didn't give its index for the new credentials, so it keeps the old ones", updated.Name), up.Error)
		return
	}
	f.Update(updated)
	if err := writeRepoFile(f, repoFile); err != nil {
		h.logger.Error().Err(err).Msg("Failed to write repo file")
		writeRepoFileError(w, r, repoFile, repoFileAdd, err, "failed to save repository configuration")
		return
	}
	h.logger.Info().Str("repoName", updated.Name).Msg("Updated the credentials of a Helm repository")
	writeJSON(w, http.StatusOK, Response{Data: map[string]string{
		"status":  "updated",
		"name":    updated.Name,
		"url":     withoutUserinfo(updated.URL),
		"message": fmt.Sprintf("Updated the credentials of Helm repository %q and downloaded its index with them", updated.Name),
	}})
}

// withNewCredentials is e with the user and password in rawURL, in its
// username and password, as helm repo add --username keeps them, and its
// URL without any: an entry that had them in its URL moves them over. ok
// is false when rawURL has none, or the ones e has.
func withNewCredentials(e *repo.Entry, rawURL string) (*repo.Entry, bool) {
	user, pass := urlCredentials(rawURL)
	if user == "" && pass == "" {
		return nil, false
	}
	if oldUser, oldPass := repoCredentials(e); user == oldUser && pass == oldPass {
		return nil, false
	}
	updated := *e
	updated.URL, updated.Username, updated.Password = withoutUserinfo(e.URL), user, pass
	return &updated, true
}

// urlCredentials is the user and password in raw's userinfo, if any.
func urlCredentials(raw string) (user, pass string) {
	u, err := url.Parse(raw)
	if err != nil || u.User == nil {
		return "", ""
	}
	pass, _ = u.User.Password()
	return u.User.Username(), pass
}

// repoCredentials is the user and password e sends: its own, or else its URL's.
func repoCredentials(e *repo.Entry) (user, pass string) {
	if e.Username != "" || e.Password != "" {
		return e.Username, e.Password
	}
	return urlCredentials(e.URL)
}

// errRepoFileLocked is lockRepoFile's error for a lock held elsewhere
// until its context ended.
var errRepoFileLocked = errors.New("the repositories file is locked")

// lockRepoFile takes the lock helm repo add takes on Helm's repositories
// file (repositories.lock next to it), trying until ctx ends, and returns
// its release. A lock held elsewhere all that time is errRepoFileLocked;
// a lock file that can't be opened, as in a read-only folder, is another
// error, at once.
func lockRepoFile(ctx context.Context, repoFile string) (func(), error) {
	lockPath := repoFile + ".lock"
	if ext := filepath.Ext(repoFile); ext != "" && len(ext) < len(repoFile) {
		lockPath = strings.TrimSuffix(repoFile, ext) + ".lock"
	}
	lock := flock.New(lockPath)
	locked, err := lock.TryLockContext(ctx, 100*time.Millisecond)
	switch {
	case err != nil && ctx.Err() != nil, err == nil && !locked:
		return nil, fmt.Errorf("%w: %s is held by another change", errRepoFileLocked, lockPath)
	case err != nil:
		return nil, fmt.Errorf("locking %s: %w", lockPath, err)
	}
	return func() { _ = lock.Unlock() }, nil
}

// What a change to the repositories file couldn't do, for writeRepoFileError.
const (
	repoFileAdd    = "add repositories to it"
	repoFileRemove = "remove repositories from it"
)

// writeRepoFileError answers err, from locking or writing the repositories
// file at repoFile for a change (repoFileAdd, repoFileRemove): a file or
// folder that can't be written, as a file mounted from a ConfigMap, says
// so, else failed with err as its detail.
func writeRepoFileError(w http.ResponseWriter, r *http.Request, repoFile, change string, err error, failed string) {
	if errors.Is(err, fs.ErrPermission) || errors.Is(err, syscall.EROFS) {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError,
			fmt.Sprintf("the repositories file %s is read-only, so KubeGlass can't %s; change the file where it comes from, or set HELM_REPOSITORY_CONFIG to a file KubeGlass can write", repoFile, change), err.Error())
		return
	}
	writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError, failed, err.Error())
}

// writeRepoFile replaces Helm's repositories file with f: a new file,
// private to this user, renamed over it, so helm and KubeGlass never read
// half of one.
func writeRepoFile(f *repo.File, path string) error {
	data, err := yaml.Marshal(f)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	_, err = tmp.Write(data)
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Chmod(name, 0o600)
	}
	if err == nil {
		err = os.Rename(name, path)
	}
	if err != nil {
		_ = os.Remove(name)
	}
	return err
}

// HelmRepo is a configured chart repository. Its credentials stay on the server.
type HelmRepo struct {
	Name string `json:"name"`
	URL  string `json:"url"`
}

// handleListRepos lists the chart repositories in Helm's repositories file,
// so those added with helm repo add as well as from KubeGlass.
//
// GET /api/v1/helm/repos?chart=podinfo
//
// With chart, only the repositories whose cached index has that chart.
func (h *HelmHandler) handleListRepos(w http.ResponseWriter, r *http.Request) {
	chart := r.URL.Query().Get("chart")
	settings := cli.New()

	repos := []HelmRepo{}
	f, err := repo.LoadFile(settings.RepositoryConfig)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		h.logger.Warn().Err(err).Msg("Failed to load repo file")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError,
			"failed to read the repository configuration", err.Error())
		return
	}
	for _, e := range f.Repositories {
		if chart != "" && !repoHasChart(settings.RepositoryCache, e.Name, chart) {
			continue
		}
		repos = append(repos, HelmRepo{Name: e.Name, URL: withoutUserinfo(e.URL)})
	}
	slices.SortFunc(repos, func(a, b HelmRepo) int { return strings.Compare(a.Name, b.Name) })

	writeJSON(w, http.StatusOK, Response{Data: repos, Meta: &ResponseMeta{Total: len(repos)}})
}

// repoHasChart reports whether a repository's cached chart list, which
// Helm writes next to the index, names the chart. Reading it is much
// cheaper than parsing the index.
func repoHasChart(cache, repoName, chart string) bool {
	// The name comes from the repositories file, which helm repo add also
	// writes with looser names; it must stay a file name inside the cache.
	if repoName == "" || repoName == ".." || filepath.Base(repoName) != repoName {
		return false
	}
	f, err := os.Open(filepath.Join(cache, repoName+"-charts.txt")) //nolint:gosec // G304: a file name in the cache, checked above
	if err != nil {
		return false
	}
	defer func() { _ = f.Close() }()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if sc.Text() == chart {
			return true
		}
	}
	return false
}

// withoutUserinfo drops a user and password written into a repository URL.
func withoutUserinfo(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.User == nil {
		return raw
	}
	u.User = nil
	return u.String()
}

// handleSearchCharts searches for charts in a named repository using the local index.
//
// GET /api/v1/helm/repos/{name}/charts?keyword=nginx
func (h *HelmHandler) handleSearchCharts(w http.ResponseWriter, r *http.Request) {
	repoName := r.PathValue("name")
	if err := validateRepoName(repoName); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}

	keyword := r.URL.Query().Get("keyword")

	settings := cli.New()

	// Load the repository file and find the matching repo.
	repoFile, err := repo.LoadFile(settings.RepositoryConfig)
	if err != nil {
		h.logger.Warn().Err(err).Msg("Failed to load repo file for search")
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound,
			fmt.Sprintf("repository %q not found - add it first", repoName))
		return
	}

	var repoEntry *repo.Entry
	for _, e := range repoFile.Repositories {
		if e.Name == repoName {
			repoEntry = e
			break
		}
	}
	if repoEntry == nil {
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound,
			fmt.Sprintf("repository %q not found in configuration", repoName))
		return
	}

	// Load the cached index file.
	indexPath := filepath.Join(settings.RepositoryCache, repoName+"-index.yaml")
	idx, err := repo.LoadIndexFile(indexPath)
	if err != nil {
		h.logger.Warn().Err(err).Str("repo", repoName).Msg("Failed to load repo index")
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound,
			fmt.Sprintf("index for repository %q not found - try adding the repo again", repoName))
		return
	}

	// Sanitize keyword.
	sanitized := ""
	if keyword != "" {
		sanitized = regexp.MustCompile(`[^a-zA-Z0-9\-\._]`).ReplaceAllString(keyword, "")
	}

	h.logger.Debug().
		Str("repo", repoName).
		Str("keyword", sanitized).
		Msg("Searching Helm charts in local index")

	type chartResult struct {
		Name        string `json:"name"`
		Version     string `json:"version"`
		AppVersion  string `json:"app_version"`
		Description string `json:"description"`
	}

	var charts []chartResult
	for name, versions := range idx.Entries {
		if sanitized != "" && !strings.Contains(strings.ToLower(name), strings.ToLower(sanitized)) {
			continue
		}
		if len(versions) == 0 {
			continue
		}
		latest := versions[0]
		charts = append(charts, chartResult{
			Name:        repoName + "/" + name,
			Version:     latest.Version,
			AppVersion:  latest.AppVersion,
			Description: latest.Description,
		})
	}

	writeJSON(w, http.StatusOK, Response{
		Data: charts,
		Meta: &ResponseMeta{Total: len(charts)},
	})
}

// parseHelmValues parses a YAML string into a map suitable for Helm values.
func parseHelmValues(valuesYAML string) (map[string]interface{}, error) {
	if strings.TrimSpace(valuesYAML) == "" {
		return nil, nil
	}
	var vals map[string]interface{}
	if err := yaml.Unmarshal([]byte(valuesYAML), &vals); err != nil {
		return nil, err
	}
	return vals, nil
}

func dryRunStrategy(dryRun bool) action.DryRunStrategy {
	if dryRun {
		return action.DryRunServer
	}
	return action.DryRunNone
}

// Apply release resources under the field manager the helm CLI uses.
// Helm 4 applies server-side, and Helm otherwise names the manager after
// the binary, so rolling back or upgrading a release installed with helm
// would conflict on every field helm owns.
func init() { kube.ManagedFieldsManager = "helm" }

// waitStrategy maps the API's wait flag to Helm's: watch resources until
// ready, or only wait for hooks (Helm's default without --wait).
func waitStrategy(wait bool) kube.WaitStrategy {
	if wait {
		return kube.StatusWatcherStrategy
	}
	return kube.HookOnlyStrategy
}

// classifySDKError inspects a Helm SDK error and returns an appropriate
// error code, HTTP status, and user-friendly message.
func classifySDKError(err error, operation, releaseName, namespace string) (string, int, string) {
	msg := err.Error()
	lower := strings.ToLower(msg)

	switch {
	// Only the release itself: "not found" also turns up in template and
	// API errors (a missing CRD, say), which are the chart's to explain.
	case strings.Contains(lower, "release: not found") || strings.Contains(lower, "has no deployed releases"):
		return ErrCodeNotFound, http.StatusNotFound,
			fmt.Sprintf("Helm release %q not found in namespace %q", releaseName, namespace)

	case strings.Contains(lower, "already exists"):
		return ErrCodeAlreadyExists, http.StatusConflict,
			fmt.Sprintf("Helm release %q already exists in namespace %q", releaseName, namespace)

	// Helm's message says which object wasn't ready, or which permission is missing.
	case strings.Contains(lower, "timed out") || strings.Contains(lower, "timeout"):
		return ErrCodeHelmError, http.StatusGatewayTimeout,
			fmt.Sprintf("Helm %s operation timed out for release %q in namespace %q: %s", operation, releaseName, namespace, msg)

	case strings.Contains(lower, "unauthorized") || strings.Contains(lower, "forbidden"):
		return ErrCodeForbidden, http.StatusForbidden,
			fmt.Sprintf("insufficient permissions to %s Helm release %q in namespace %q: %s", operation, releaseName, namespace, msg)

	default:
		// Helm's message says what to fix: a value, an immutable field, a hook.
		return ErrCodeHelmError, http.StatusInternalServerError,
			fmt.Sprintf("failed to %s Helm release: %s", operation, msg)
	}
}
