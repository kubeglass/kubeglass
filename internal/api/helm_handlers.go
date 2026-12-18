// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//
// Helm release management using the Helm Go SDK
// (helm.sh/helm/v4/pkg/action). All operations run in-process against
// the Kubernetes API server - no external `helm` binary required.
//
// All endpoints follow the same pattern:
//  1. Extract path variables and query parameters.
//  2. Build an action.Configuration for the target namespace.
//  3. Execute the SDK action and return via the Response envelope.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/k8s"

	"helm.sh/helm/v4/pkg/action"
	"helm.sh/helm/v4/pkg/release"
	rv1 "helm.sh/helm/v4/pkg/release/v1"
	"helm.sh/helm/v4/pkg/storage/driver"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/discovery/cached/memory"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/restmapper"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

const (
	// helmHookTimeout is how long a rollback or uninstall waits for the
	// chart's hooks, as helm's default --timeout.
	helmHookTimeout = 5 * time.Minute

	// maxHelmBodySize is the maximum request body size for Helm POST endpoints
	// (1 MiB). Helm control payloads (e.g., rollback requests) are tiny JSON
	// objects, so a 1 MiB limit is generous.
	maxHelmBodySize = 1 << 20
)

// helmReleaseNameRegex validates Helm release names per Helm naming rules:
// lowercase alphanumeric, hyphens, dots, max 53 characters.
var helmReleaseNameRegex = regexp.MustCompile(`^[a-z0-9]([a-z0-9\-\.]*[a-z0-9])?$`)

// validateHelmReleaseName checks that a release name matches Helm naming rules.
// Returns an error if the name is invalid.
func validateHelmReleaseName(name string) error {
	if name == "" {
		return fmt.Errorf("release name must not be empty")
	}
	if len(name) > 53 {
		return fmt.Errorf("release name must be at most 53 characters, got %d", len(name))
	}
	if !helmReleaseNameRegex.MatchString(name) {
		return fmt.Errorf("release name %q is invalid: must consist of lowercase alphanumeric characters, hyphens, or dots", name)
	}
	return nil
}

// HelmRelease represents a Helm release as returned by `helm list -o json`.
type HelmRelease struct {
	Name       string `json:"name"`
	Namespace  string `json:"namespace"`
	Revision   string `json:"revision"`
	Updated    string `json:"updated"`
	Status     string `json:"status"`
	Chart      string `json:"chart"`
	AppVersion string `json:"app_version"`
	// Description is Helm's note on the revision, such as "Upgrade complete".
	Description string `json:"description,omitempty"`
}

// HelmRollbackRequest is the JSON body for the rollback operation.
type HelmRollbackRequest struct {
	// Revision is the revision number to rollback to. Required.
	Revision int `json:"revision"`

	// OperationID names the rollback, for following it at
	// GET /api/v1/helm/operations/{id}. Optional: without one the answer
	// names a new one.
	OperationID string `json:"operationId"`
}

// HelmHandler implements the Helm release management API.
type HelmHandler struct {
	logger      zerolog.Logger
	kubeManager *k8s.KubeManager
	charts      *helmChartCache
	ops         *helmOperations
}

// NewHelmHandler prepares a HelmHandler.
func NewHelmHandler(km *k8s.KubeManager) *HelmHandler {
	return &HelmHandler{
		logger:      log.With().Str("component", "helm").Logger(),
		kubeManager: km,
		charts:      &helmChartCache{},
		ops:         newHelmOperations(),
	}
}

// RegisterRoutes mounts all Helm management routes onto the given router.
//
// Route hierarchy (all under /api/v1, which the caller prefixes):
//
//	/helm/releases                                -> list all releases
//	/helm/releases/{namespace}/{name}             -> get release details
//	/helm/releases/{namespace}/{name}/history     -> get release history
//	/helm/releases/{namespace}/{name}/values      -> get release values
//	/helm/releases/{namespace}/{name}/rollback    -> rollback release
//	/helm/releases/{namespace}/{name}             -> uninstall release (DELETE)
//	/helm/operations/{id}                         -> an install, upgrade, rollback or uninstall, and how it ended
func (h *HelmHandler) RegisterRoutes(r *http.ServeMux) {
	h.logger.Info().Msg("Registering Helm management routes")

	r.HandleFunc("GET /api/v1/helm/releases", h.handleListReleases)
	r.HandleFunc("GET /api/v1/helm/releases/{namespace}/{name}", h.handleGetRelease)
	r.HandleFunc("GET /api/v1/helm/releases/{namespace}/{name}/history", h.handleGetReleaseHistory)
	r.HandleFunc("GET /api/v1/helm/releases/{namespace}/{name}/values", h.handleGetReleaseValues)
	r.HandleFunc("POST /api/v1/helm/releases/{namespace}/{name}/rollback", h.handleRollbackRelease)
	r.HandleFunc("DELETE /api/v1/helm/releases/{namespace}/{name}", h.handleUninstallRelease)
	r.HandleFunc("GET /api/v1/helm/operations/{id}", h.handleGetOperation)

	h.logger.Info().Msg("Helm management routes registered")
}

// newActionConfig returns a Helm action.Configuration for the given
// namespace on the request's cluster, acting as the request's user.
func (h *HelmHandler) newActionConfig(r *http.Request, namespace string) (*action.Configuration, error) {
	return h.newTrackedActionConfig(r, namespace, nil)
}

// newTrackedActionConfig is newActionConfig, recording Helm's steps in op.
func (h *HelmHandler) newTrackedActionConfig(r *http.Request, namespace string, op *helmOp) (*action.Configuration, error) {
	cfg := rest.CopyConfig(h.kubeManager.Request(r.Context()).Config)

	getter := &helmRESTClientGetter{
		restConfig: cfg,
		namespace:  namespace,
	}

	ac := action.NewConfiguration(action.ConfigurationSetLogger(op.handler(zerolog.NewSlogHandler(h.logger))))
	if err := ac.Init(getter, namespace, "secret"); err != nil {
		return nil, fmt.Errorf("helm action config init: %w", err)
	}
	// Needed to install and upgrade charts from oci:// registries, through
	// the chart transport. Its context isn't the request's: an install or
	// upgrade goes on after the request that started it has been answered.
	rc, err := newRegistryClient(context.Background(), maxChartArchiveSize)
	if err != nil {
		return nil, err
	}
	ac.RegistryClient = rc

	return ac, nil
}

// helmPathVars extracts namespace and name from mux path variables and
// validates them against Kubernetes naming rules.
func helmPathVars(r *http.Request) (string, string, error) {
	namespace := r.PathValue("namespace")
	name := r.PathValue("name")

	if err := validateK8sNamespace(namespace); err != nil {
		return "", "", err
	}
	if err := validateHelmReleaseName(name); err != nil {
		return "", "", err
	}

	return namespace, name, nil
}

// asRelease converts what Helm actions return to the concrete v1 release
// type, the one Helm's storage produces for all current charts.
func asRelease(r release.Releaser, err error) (*rv1.Release, error) {
	if err != nil {
		return nil, err
	}
	rel, ok := r.(*rv1.Release)
	if !ok || rel == nil {
		return nil, fmt.Errorf("unsupported Helm release type %T", r)
	}
	return rel, nil
}

// asReleases is asRelease for a list, skipping entries of other types.
func asReleases(rs []release.Releaser, err error) ([]*rv1.Release, error) {
	if err != nil {
		return nil, err
	}
	out := make([]*rv1.Release, 0, len(rs))
	for _, r := range rs {
		if rel, err := asRelease(r, nil); err == nil {
			out = append(out, rel)
		}
	}
	return out, nil
}

// helmReleaseToResponse converts a Helm release to the API response format.
func helmReleaseToResponse(rel *rv1.Release) HelmRelease {
	updated := ""
	if rel.Info != nil && !rel.Info.LastDeployed.IsZero() {
		updated = rel.Info.LastDeployed.UTC().Format(time.RFC3339)
	}
	status := ""
	if rel.Info != nil {
		status = string(rel.Info.Status)
	}
	chart := ""
	appVersion := ""
	if rel.Chart != nil && rel.Chart.Metadata != nil {
		chart = rel.Chart.Metadata.Name + "-" + rel.Chart.Metadata.Version
		appVersion = rel.Chart.Metadata.AppVersion
	}
	description := ""
	if rel.Info != nil {
		description = rel.Info.Description
	}
	return HelmRelease{
		Name:        rel.Name,
		Namespace:   rel.Namespace,
		Revision:    strconv.Itoa(rel.Version),
		Updated:     updated,
		Status:      status,
		Chart:       chart,
		AppVersion:  appVersion,
		Description: description,
	}
}

// handleListReleases lists the Helm releases in every namespace, or in
// one.
//
// GET /api/v1/helm/releases[?namespace=]
//
// Response: list of HelmRelease objects. Helm keeps a release in Secrets
// of its namespace, so a user who may list Secrets in some namespaces
// only lists them there.
func (h *HelmHandler) handleListReleases(w http.ResponseWriter, r *http.Request) {
	namespace := queryParam(r, "namespace", "")
	if namespace != "" {
		if err := validateK8sNamespace(namespace); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
			return
		}
	}
	ac, err := h.newActionConfig(r, namespace)
	if err != nil {
		h.logger.Error().Err(err).Msg("Failed to create Helm action configuration")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError,
			"failed to initialize Helm", err.Error())
		return
	}

	listAction := action.NewList(ac)
	listAction.AllNamespaces = namespace == ""
	listAction.SetStateMask()

	results, err := asReleases(listAction.Run())
	switch {
	case err == nil:
	case apierrors.IsForbidden(err) || strings.Contains(strings.ToLower(err.Error()), "forbidden"):
		where := "in all namespaces"
		if namespace != "" {
			where = "in " + namespace
		}
		writeDetailedError(w, r, http.StatusForbidden, ErrCodeForbidden,
			"your Kubernetes permissions do not allow listing Helm releases "+where, err.Error())
		return
	case helmGotNoAnswer(err):
		writeNoAnswer(w, r, err)
		return
	default:
		h.logger.Warn().Err(err).Msg("Helm list failed")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError,
			"failed to list Helm releases", err.Error())
		return
	}

	releases := make([]HelmRelease, 0, len(results))
	for _, rel := range results {
		releases = append(releases, helmReleaseToResponse(rel))
	}

	writeJSON(w, http.StatusOK, Response{
		Data: releases,
		Meta: &ResponseMeta{Total: len(releases)},
	})
}

// helmGotNoAnswer reports a Helm action that couldn't reach the cluster:
// Helm asks for its version first, and says "kubernetes cluster
// unreachable" for an answer (a 401) as well as for none.
func helmGotNoAnswer(err error) bool {
	if _, ok := credentialsFailed(err); ok {
		return true
	}
	var status apierrors.APIStatus
	return !errors.As(err, &status) && (isNetworkError(err) || strings.HasPrefix(err.Error(), "kubernetes cluster unreachable"))
}

// handleGetRelease gets detailed information about a specific release.
//
// GET /api/v1/helm/releases/{namespace}/{name}?revision=2[&showValues=true]
//
// Response: release details including manifest and notes, of the current
// revision or the one asked for. The manifest's Secrets show a short hash
// of each value (digestManifestSecrets) unless showValues=true and the
// user may read Secrets in the Secret's namespace.
func (h *HelmHandler) handleGetRelease(w http.ResponseWriter, r *http.Request) {
	namespace, name, err := helmPathVars(r)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}
	revision, err := revisionParam(r)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRevision, err.Error())
		return
	}

	ac, err := h.newActionConfig(r, namespace)
	if err != nil {
		h.logger.Error().Err(err).Msg("Failed to create Helm action configuration")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError,
			"failed to initialize Helm", err.Error())
		return
	}

	getAction := action.NewGet(ac)
	getAction.Version = revision
	rel, err := asRelease(getAction.Run(name))
	if err != nil {
		h.writeReleaseReadError(w, r, err, fmt.Sprintf("Helm release %q", name), namespace, name)
		return
	}

	showValues := r.URL.Query().Get("showValues") == "true"
	manifest := digestManifestSecrets(rel.Manifest, func(secret map[string]any) bool {
		if !showValues {
			return false
		}
		ns := rel.Namespace
		if md, _ := secret["metadata"].(map[string]any); md != nil {
			if s, _ := md["namespace"].(string); s != "" {
				ns = s
			}
		}
		return canI(r.Context(), "get", "", "secrets", ns)
	})
	if showValues {
		// Values asked for stay out of every cache, as object reads keep them.
		w.Header().Set("Cache-Control", "no-store")
	}
	notes := ""
	if rel.Info != nil {
		notes = rel.Info.Notes
	}

	writeJSON(w, http.StatusOK, Response{
		Data: map[string]interface{}{
			"name":      rel.Name,
			"namespace": rel.Namespace,
			"manifest":  manifest,
			"notes":     notes,
			"release":   helmReleaseToResponse(rel),
		},
	})
}

// digestManifestSecrets replaces each value of the Secrets in a release's
// manifest with a short hash of it (k8s.DigestSecret), as the release, its
// revisions and dry runs are answered, except where reveal says the user
// may see it. Equal values hash alike, so two revisions, or a release and
// an upgrade's dry run, still compare: a changed value shows as a changed
// hash.
func digestManifestSecrets(manifest string, reveal func(secret map[string]any) bool) string {
	return k8s.MapManifestSecrets(manifest, func(secret map[string]any) bool {
		if reveal != nil && reveal(secret) {
			return false
		}
		k8s.DigestSecret(secret)
		return true
	})
}

// handleGetReleaseHistory gets the revision history of a release.
//
// GET /api/v1/helm/releases/{namespace}/{name}/history
//
// Response: list of revision objects.
func (h *HelmHandler) handleGetReleaseHistory(w http.ResponseWriter, r *http.Request) {
	namespace, name, err := helmPathVars(r)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}

	ac, err := h.newActionConfig(r, namespace)
	if err != nil {
		h.logger.Error().Err(err).Msg("Failed to create Helm action configuration")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError,
			"failed to initialize Helm", err.Error())
		return
	}

	histAction := action.NewHistory(ac)
	histAction.Max = 256
	releases, err := asReleases(histAction.Run(name))
	if err != nil {
		h.writeReleaseReadError(w, r, err, fmt.Sprintf("the history of Helm release %q", name), namespace, name)
		return
	}

	history := make([]HelmRelease, 0, len(releases))
	for _, rel := range releases {
		history = append(history, helmReleaseToResponse(rel))
	}

	writeJSON(w, http.StatusOK, Response{
		Data: history,
		Meta: &ResponseMeta{Total: len(history)},
	})
}

// handleGetReleaseValues gets the user-supplied values of a release, as
// helm get values does: with all=true the computed values (the chart's
// defaults with the user's on top), with revision those of that revision.
//
// GET /api/v1/helm/releases/{namespace}/{name}/values?all=true&revision=2
//
// Response: the values object.
func (h *HelmHandler) handleGetReleaseValues(w http.ResponseWriter, r *http.Request) {
	namespace, name, err := helmPathVars(r)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}
	revision, err := revisionParam(r)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRevision, err.Error())
		return
	}

	ac, err := h.newActionConfig(r, namespace)
	if err != nil {
		h.logger.Error().Err(err).Msg("Failed to create Helm action configuration")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError,
			"failed to initialize Helm", err.Error())
		return
	}

	getValues := action.NewGetValues(ac)
	getValues.AllValues = r.URL.Query().Get("all") == "true"
	getValues.Version = revision
	vals, err := getValues.Run(name)
	if err != nil {
		h.writeReleaseReadError(w, r, err, fmt.Sprintf("the values of Helm release %q", name), namespace, name)
		return
	}

	if vals == nil {
		vals = map[string]any{}
	}
	writeJSON(w, http.StatusOK, Response{Data: vals})
}

// writeReleaseReadError answers a release, its history or its values that
// couldn't be read (what says which): 404 only when Helm has no record of
// the release, a refusal and a cluster that didn't answer as the release
// list says them, and anything else with Helm's message.
func (h *HelmHandler) writeReleaseReadError(w http.ResponseWriter, r *http.Request, err error, what, namespace, name string) {
	h.logger.Warn().Err(err).Str("release", name).Str("namespace", namespace).Msg("Reading a Helm release failed")
	switch {
	case errors.Is(err, driver.ErrReleaseNotFound):
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound,
			fmt.Sprintf("Helm release %q not found in namespace %q", name, namespace))
	case apierrors.IsForbidden(err) || strings.Contains(strings.ToLower(err.Error()), "forbidden"):
		writeDetailedError(w, r, http.StatusForbidden, ErrCodeForbidden,
			fmt.Sprintf("your Kubernetes permissions do not allow reading %s in %s", what, namespace), err.Error())
	case helmGotNoAnswer(err):
		writeNoAnswer(w, r, err)
	default:
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError,
			"failed to read "+what, err.Error())
	}
}

// revisionParam is the revision query parameter, 0 (the current one) when absent.
func revisionParam(r *http.Request) (int, error) {
	raw := r.URL.Query().Get("revision")
	if raw == "" {
		return 0, nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 1 {
		return 0, fmt.Errorf("revision must be a positive number, got %q", raw)
	}
	return n, nil
}

// handleRollbackRelease rolls back a Helm release to a specific revision.
//
// POST /api/v1/helm/releases/{namespace}/{name}/rollback
//
// Request body: {"revision": 1}. Revision 0 rolls back to the previous
// revision, like `helm rollback <release>`.
//
// Response: 200 when it ends within the route's deadline, or 202 with the
// operation, which runs in the background as an upgrade does.
func (h *HelmHandler) handleRollbackRelease(w http.ResponseWriter, r *http.Request) {
	namespace, name, err := helmPathVars(r)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}

	var req HelmRollbackRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, maxHelmBodySize)).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidBody,
			"request body must be JSON with a 'revision' field")
		return
	}

	if req.Revision < 0 {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRevision,
			"revision must be 0 (previous) or a revision number")
		return
	}

	h.logger.Info().
		Str("release", name).
		Str("namespace", namespace).
		Int("revision", req.Revision).
		Msg("Rolling back Helm release")

	op, ok := h.startOperation(w, r, req.OperationID, "rollback", namespace, name)
	if !ok {
		return
	}
	ac, err := h.newTrackedActionConfig(r, namespace, op)
	if err != nil {
		op.finish(err)
		h.logger.Error().Err(err).Msg("Failed to create Helm action configuration")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError,
			"failed to initialize Helm", err.Error())
		return
	}

	// Rollback takes no context: it runs to its own timeout.
	h.startInBackground(r, op, helmHookTimeout+helmRunGrace, func(context.Context) (any, error) {
		if err := newRollback(ac, req.Revision).Run(name); err != nil {
			return nil, err
		}
		return map[string]any{
			"status":    "rolled_back",
			"name":      name,
			"namespace": namespace,
			"revision":  req.Revision,
			"message":   rollbackMessage(name, req.Revision),
		}, nil
	}, func(err error) (string, int, string) {
		// As the route answered before it ran in the background.
		return ErrCodeHelmError, http.StatusInternalServerError, "failed to roll back Helm release: " + err.Error()
	})
	h.answerOperation(w, r, op, http.StatusOK)
}

// handleUninstallRelease uninstalls a Helm release.
//
// DELETE /api/v1/helm/releases/{namespace}/{name}?operation=<id>
//
// Response: 200 when it ends within the route's deadline, or 202 with the
// operation, named operation when that is a valid ID, which runs in the
// background as an upgrade does.
func (h *HelmHandler) handleUninstallRelease(w http.ResponseWriter, r *http.Request) {
	namespace, name, err := helmPathVars(r)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}

	h.logger.Info().
		Str("release", name).
		Str("namespace", namespace).
		Msg("Uninstalling Helm release")

	op, ok := h.startOperation(w, r, r.URL.Query().Get("operation"), "uninstall", namespace, name)
	if !ok {
		return
	}
	ac, err := h.newTrackedActionConfig(r, namespace, op)
	if err != nil {
		op.finish(err)
		h.logger.Error().Err(err).Msg("Failed to create Helm action configuration")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError,
			"failed to initialize Helm", err.Error())
		return
	}

	h.startInBackground(r, op, helmHookTimeout+helmRunGrace, func(context.Context) (any, error) {
		if _, err := newUninstall(ac).Run(name); err != nil {
			return nil, err
		}
		return map[string]string{
			"status":    "uninstalled",
			"name":      name,
			"namespace": namespace,
			"message":   fmt.Sprintf("Helm release %q uninstalled from namespace %q", name, namespace),
		}, nil
	}, func(err error) (string, int, string) {
		return ErrCodeHelmError, http.StatusInternalServerError, "failed to uninstall Helm release: " + err.Error()
	})
	h.answerOperation(w, r, op, http.StatusOK)
}

// helmRESTClientGetter - bridges KubeManager's REST config to Helm's SDK.

// helmRESTClientGetter implements genericclioptions.RESTClientGetter using
// an existing *rest.Config, avoiding the need for kubeconfig files on disk.
type helmRESTClientGetter struct {
	restConfig *rest.Config
	namespace  string
}

func (g *helmRESTClientGetter) ToRESTConfig() (*rest.Config, error) {
	return g.restConfig, nil
}

func (g *helmRESTClientGetter) ToDiscoveryClient() (discovery.CachedDiscoveryInterface, error) {
	cfg, err := g.ToRESTConfig()
	if err != nil {
		return nil, err
	}
	dc, err := discovery.NewDiscoveryClientForConfig(cfg)
	if err != nil {
		return nil, err
	}
	return memory.NewMemCacheClient(dc), nil
}

func (g *helmRESTClientGetter) ToRESTMapper() (meta.RESTMapper, error) {
	dc, err := g.ToDiscoveryClient()
	if err != nil {
		return nil, err
	}
	return restmapper.NewDeferredDiscoveryRESTMapper(dc), nil
}

func (g *helmRESTClientGetter) ToRawKubeConfigLoader() clientcmd.ClientConfig {
	return clientcmd.NewDefaultClientConfig(clientcmdapi.Config{}, &clientcmd.ConfigOverrides{
		Context: clientcmdapi.Context{
			Namespace: g.namespace,
		},
	})
}

func rollbackMessage(name string, revision int) string {
	if revision == 0 {
		return fmt.Sprintf("Helm release %q rolled back to its previous revision", name)
	}
	return fmt.Sprintf("Helm release %q rolled back to revision %d", name, revision)
}

// Helm 4 has no default wait strategy: without one, rollback applies the
// old manifests and then fails, leaving the release pending-rollback, and
// uninstall fails outright. Both wait only for hooks, as helm does without
// --wait.

func newRollback(ac *action.Configuration, revision int) *action.Rollback {
	a := action.NewRollback(ac)
	a.Version = revision
	a.Timeout = helmHookTimeout
	a.WaitStrategy = waitStrategy(false)
	return a
}

func newUninstall(ac *action.Configuration) *action.Uninstall {
	a := action.NewUninstall(ac)
	a.Timeout = helmHookTimeout
	a.WaitStrategy = waitStrategy(false)
	return a
}
