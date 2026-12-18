// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Multi-cluster resource comparison: diff configs, RBAC, and versions across contexts.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/time/rate"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Constants - timeouts, limits, and concurrency bounds.

const (
	// crossClusterDiffTimeout is the maximum time allowed for fetching a single
	// resource from one cluster during a diff operation. Set to 15 seconds to
	// accommodate high-latency cross-region clusters while still failing fast
	// enough for a good user experience.
	crossClusterDiffTimeout = 15 * time.Second

	// crossClusterCompareTimeout is the per-cluster timeout for the compare
	// (fan-out) endpoint. Slightly shorter than the diff timeout because the
	// compare endpoint already returns partial results on timeout - we don't
	// want individual slow clusters to hold up the overall response.
	crossClusterCompareTimeout = 10 * time.Second

	// crossClusterDriftTimeout is the per-cluster timeout for the drift detection
	// endpoint. Drift detection may fetch multiple resource types per cluster, so
	// we allow a bit more time than the simple compare.
	crossClusterDriftTimeout = 15 * time.Second

	// crossClusterRBACTimeout is the timeout for RBAC diff operations. RBAC
	// queries can be heavier because they list roles, clusterroles, and bindings.
	crossClusterRBACTimeout = 15 * time.Second

	// maxCrossClusterConcurrency is the maximum number of concurrent cluster
	// API calls during fan-out operations (compare, drift). This prevents
	// overwhelming the host's network stack or the target API servers.
	maxCrossClusterConcurrency = 10

	// maxCrossClusterContexts is the maximum number of cluster contexts
	// allowed in a single cross-cluster request. This prevents abuse via
	// requests that fan out to hundreds of clusters, consuming goroutines
	// and memory even with the semaphore in place.
	maxCrossClusterContexts = 50

	// maxCrossClusterBodySize is the maximum request body size for cross-cluster
	// endpoints (1 MiB). These are JSON control payloads, not resource bodies,
	// so they should be small.
	maxCrossClusterBodySize = 1 << 20
)

// Per-user rate limiting for cross-cluster endpoints.

const (
	// crossClusterUserRateLimit is the sustained request rate per user per second
	// for cross-cluster operations. These endpoints fan out to multiple clusters
	// and are expensive, so per-user limiting prevents a single user from
	// monopolizing cluster API bandwidth.
	crossClusterUserRateLimit = 2

	// crossClusterUserBurst is the maximum burst of cross-cluster requests
	// allowed above the sustained rate.
	crossClusterUserBurst = 5

	// crossClusterLimiterMaxUsers is the maximum number of per-user limiters
	// to keep in memory. When exceeded, the oldest limiters are lazily evicted.
	crossClusterLimiterMaxUsers = 1000
)

// crossClusterUserLimiters manages per-user rate limiters for cross-cluster endpoints.
var crossClusterUserLimiters = &userRateLimiterMap{
	limiters: make(map[string]*userLimiterEntry),
}

// userLimiterEntry pairs a rate.Limiter with a last-used timestamp for eviction.
type userLimiterEntry struct {
	limiter  *rate.Limiter
	lastUsed time.Time
}

// userRateLimiterMap is a thread-safe map of per-user rate limiters with lazy eviction.
type userRateLimiterMap struct {
	mu       sync.Mutex
	limiters map[string]*userLimiterEntry
}

// allow checks whether the given user is within rate limits. Returns false if
// the request should be rejected.
func (m *userRateLimiterMap) allow(userID string) bool {
	if userID == "" || userID == "local-user" {
		return true // skip rate limiting for local dev
	}

	m.mu.Lock()
	entry, ok := m.limiters[userID]
	if !ok {
		entry = &userLimiterEntry{
			limiter: rate.NewLimiter(crossClusterUserRateLimit, crossClusterUserBurst),
		}
		m.limiters[userID] = entry
		// Lazy eviction: if we have too many users, remove the oldest entries.
		if len(m.limiters) > crossClusterLimiterMaxUsers {
			m.evictOldestLocked()
		}
	}
	entry.lastUsed = time.Now()
	m.mu.Unlock()

	return entry.limiter.Allow()
}

// evictOldestLocked removes the 10% oldest entries by lastUsed.
// MUST be called with mu held.
func (m *userRateLimiterMap) evictOldestLocked() {
	// Find the oldest 10% of entries and remove them.
	targetRemove := len(m.limiters) / 10
	if targetRemove < 1 {
		targetRemove = 1
	}
	for removed := 0; removed < targetRemove; {
		var oldestKey string
		var oldestTime time.Time
		for k, v := range m.limiters {
			if oldestKey == "" || v.lastUsed.Before(oldestTime) {
				oldestKey = k
				oldestTime = v.lastUsed
			}
		}
		if oldestKey == "" {
			break
		}
		delete(m.limiters, oldestKey)
		removed++
	}
}

// checkCrossClusterRateLimit checks the per-user rate limit and writes a 429
// response if exceeded. Returns true if the request should proceed.
func checkCrossClusterRateLimit(w http.ResponseWriter, r *http.Request) bool {
	userID, _ := getUserFromContext(r)
	if !crossClusterUserLimiters.allow(userID) {
		writeError(w, r, http.StatusTooManyRequests, "rate_limited",
			"cross-cluster request rate limit exceeded - please try again shortly")
		return false
	}
	return true
}

// Default metadata fields to skip during diff comparison.

// defaultSkipFields lists the metadata and status paths that are skipped by
// default during cross-cluster diff and drift comparisons. These fields are
// cluster-specific or volatile and almost always differ between clusters,
// making them noise rather than signal.
//
// Users can override this list per-request via the "skipFields" parameter.
var defaultSkipFields = map[string]bool{
	"metadata.resourceVersion":   true,
	"metadata.uid":               true,
	"metadata.creationTimestamp": true,
	"metadata.generation":        true,
	"metadata.managedFields":     true,
	"metadata.selfLink":          true,
	"metadata.annotations.kubectl.kubernetes.io/last-applied-configuration": true,
	"status": true,
}

// Request / Response types - Diff endpoint.

// CrossClusterDiffRequest is the JSON body for POST /api/v1/cross-cluster/diff.
// It specifies two cluster contexts and a single resource to compare.
type CrossClusterDiffRequest struct {
	// SourceContext is the kubeconfig context name for the "source" (left) cluster.
	SourceContext string `json:"sourceContext"`

	// TargetContext is the kubeconfig context name for the "target" (right) cluster.
	TargetContext string `json:"targetContext"`

	// Group is the API group of the resource (e.g., "apps", "" for core).
	Group string `json:"group"`

	Version string `json:"version"`

	// Resource is the plural resource name (e.g., "deployments", "configmaps").
	Resource string `json:"resource"`

	Namespace string `json:"namespace"`

	// Name is the specific resource name to compare.
	Name string `json:"name"`

	// SkipFields is an optional list of jsonPath-style fields to skip during
	// comparison. If empty, defaultSkipFields is used.
	SkipFields []string `json:"skipFields,omitempty"`
}

// CrossClusterDiffResponse is the response for the diff endpoint.
type CrossClusterDiffResponse struct {
	// SourceContext is the context name of the source cluster.
	SourceContext string `json:"sourceContext"`

	// TargetContext is the context name of the target cluster.
	TargetContext string `json:"targetContext"`

	// Resource identifies the resource that was compared.
	Resource string `json:"resource"`

	Namespace string `json:"namespace,omitempty"`

	Name string `json:"name"`

	// Differences is the list of field-level differences found.
	Differences []FieldDifference `json:"differences"`

	// SourceRaw is the full JSON representation of the source resource,
	// suitable for rendering in a Monaco diff editor.
	SourceRaw json.RawMessage `json:"sourceRaw"`

	// TargetRaw is the full JSON representation of the target resource,
	// suitable for rendering in a Monaco diff editor.
	TargetRaw json.RawMessage `json:"targetRaw"`

	// Summary holds a quick count of differences by type.
	Summary DiffSummary `json:"summary"`
}

// FieldDifference describes a single field-level difference between two
// versions of a resource.
type FieldDifference struct {
	// Path is the jsonPath-style path to the differing field
	// (e.g., "spec.replicas", "metadata.labels.app").
	Path string `json:"path"`

	// Type is the kind of difference: "added", "removed", or "changed".
	Type string `json:"type"`

	// SourceValue is the value in the source cluster (nil for "added" diffs).
	SourceValue any `json:"sourceValue,omitempty"`

	// TargetValue is the value in the target cluster (nil for "removed" diffs).
	TargetValue any `json:"targetValue,omitempty"`
}

// DiffSummary groups counts of differences by type.
type DiffSummary struct {
	// Added is the count of fields present in target but not in source.
	Added int `json:"added"`

	// Removed is the count of fields present in source but not in target.
	Removed int `json:"removed"`

	// Changed is the count of fields present in both but with different values.
	Changed int `json:"changed"`

	// Total is the total number of differences (Added + Removed + Changed).
	Total int `json:"total"`
}

// Request / Response types - Compare endpoint (N-cluster fan-out).

// CrossClusterCompareRequest is the JSON body for POST /api/v1/cross-cluster/compare.
// It specifies N cluster contexts and a resource type to list from each.
type CrossClusterCompareRequest struct {
	// Contexts is the list of kubeconfig context names to query.
	Contexts []string `json:"contexts"`

	// Group is the API group of the resource.
	Group string `json:"group"`

	Version string `json:"version"`

	// Resource is the plural resource name.
	Resource string `json:"resource"`

	// Namespace limits the listing to a specific namespace. Empty means all namespaces.
	Namespace string `json:"namespace"`

	// LabelSelector is an optional Kubernetes label selector to filter resources.
	LabelSelector string `json:"labelSelector,omitempty"`
}

// CrossClusterCompareResponse is the response for the compare endpoint.
type CrossClusterCompareResponse struct {
	// Results maps each cluster context name to its list result or error.
	Results map[string]*ClusterCompareResult `json:"results"`

	// Resource identifies the resource type that was compared.
	Resource string `json:"resource"`

	// CompletedClusters is the number of clusters that responded successfully.
	CompletedClusters int `json:"completedClusters"`

	// TotalClusters is the total number of clusters queried.
	TotalClusters int `json:"totalClusters"`
}

// ClusterCompareResult holds the result of listing a resource type from a
// single cluster during a cross-cluster compare operation.
type ClusterCompareResult struct {
	// Items contains the unstructured resource objects returned by the cluster.
	Items []unstructured.Unstructured `json:"items"`

	// Error is a human-readable error message if the cluster query failed.
	// Empty string indicates success.
	Error string `json:"error,omitempty"`

	// Reason says why the cluster gave nothing, with the codes DriftError
	// uses: forbidden, not_installed, no_answer, refused_credentials,
	// no_clients or failed.
	Reason string `json:"reason,omitempty"`

	// ItemCount is the number of items returned (for convenience).
	ItemCount int `json:"itemCount"`
}

// Request / Response types - Drift detection endpoint.

// CrossClusterDriftRequest is the JSON body for POST /api/v1/cross-cluster/drift.
type CrossClusterDriftRequest struct {
	// ReferenceContext is the kubeconfig context name of the "golden" reference
	// cluster that all other clusters are compared against.
	ReferenceContext string `json:"referenceContext"`

	// TargetContexts is the list of cluster contexts to check for drift.
	TargetContexts []string `json:"targetContexts"`

	// Resources is the list of resource types to check for drift.
	Resources []ResourceRef `json:"resources"`

	// Namespaces limits drift detection to these namespaces. If empty, all
	// namespaces are scanned.
	Namespaces []string `json:"namespaces,omitempty"`

	// SkipFields overrides the default list of metadata fields to skip during
	// comparison. If empty, defaultSkipFields is used.
	SkipFields []string `json:"skipFields,omitempty"`
}

// ResourceRef identifies a Kubernetes resource type by its GVR components.
type ResourceRef struct {
	// Group is the API group (e.g., "apps", "" for core).
	Group string `json:"group"`

	Version string `json:"version"`

	// Resource is the plural resource name (e.g., "deployments").
	Resource string `json:"resource"`
}

// CrossClusterDriftResponse is the response for the drift detection endpoint.
type CrossClusterDriftResponse struct {
	// ReferenceContext is the context name of the reference cluster.
	ReferenceContext string `json:"referenceContext"`

	// DriftItems is the list of detected drift items across all targets.
	DriftItems []DriftItem `json:"driftItems"`

	// Summary holds aggregate drift statistics.
	Summary DriftSummary `json:"summary"`

	// Errors lists the lists that got no answer, so what they would have
	// held wasn't compared.
	Errors []DriftError `json:"errors,omitempty"`
}

// DriftError is a list of a kind in a cluster that failed, so the
// comparison with the reference left it out.
type DriftError struct {
	// Cluster is the context name of the cluster.
	Cluster string `json:"cluster"`

	// Reference is true when Cluster is the reference cluster.
	Reference bool `json:"reference,omitempty"`

	// Resource is the GVR string, or empty when the cluster couldn't be
	// reached at all.
	Resource string `json:"resource,omitempty"`

	// Namespace is the namespace whose list failed, when namespaces were
	// asked for.
	Namespace string `json:"namespace,omitempty"`

	// Reason is driftForbidden, driftNotInstalled, driftNoAnswer,
	// driftRefusedCredentials, driftNoClients or driftFailed.
	Reason string `json:"reason"`

	// Message is what the API server or the client said.
	Message string `json:"message,omitempty"`
}

// The reasons a DriftError gives.
const (
	driftForbidden          = "forbidden"
	driftNotInstalled       = "not_installed"
	driftNoAnswer           = "no_answer"
	driftRefusedCredentials = "refused_credentials"
	driftNoClients          = "no_clients"
	driftFailed             = "failed"
)

// DriftItem represents a single configuration drift between the reference
// cluster and a target cluster for a specific resource.
type DriftItem struct {
	// Resource is the GVR string (e.g., "apps/v1/deployments").
	Resource string `json:"resource"`

	// Name is the resource instance name.
	Name string `json:"name"`

	// Namespace is the resource namespace (empty for cluster-scoped).
	Namespace string `json:"namespace,omitempty"`

	// Severity classifies the drift: "critical", "warning", or "info".
	//   - critical: spec-level differences (replicas, containers, env vars).
	//   - warning:  annotation/label differences.
	//   - info:     metadata-only differences.
	Severity string `json:"severity"`

	// SourceCluster is the reference cluster context name.
	SourceCluster string `json:"sourceCluster"`

	// TargetCluster is the target cluster context name where drift was detected.
	TargetCluster string `json:"targetCluster"`

	// Differences is the list of field-level differences for this resource.
	Differences []FieldDifference `json:"differences"`

	// MissingInTarget is true when the target cluster lacks the object;
	// Differences is then empty.
	MissingInTarget bool `json:"missingInTarget,omitempty"`
}

// DriftSummary groups counts of drift items by severity.
type DriftSummary struct {
	// Critical is the count of critical-severity drift items.
	Critical int `json:"critical"`

	// Warning is the count of warning-severity drift items.
	Warning int `json:"warning"`

	// Info is the count of info-severity drift items.
	Info int `json:"info"`

	// TotalResources is the total number of resources where drift was detected.
	TotalResources int `json:"totalResources"`

	// TotalClusters is the number of target clusters checked.
	TotalClusters int `json:"totalClusters"`
}

// Request / Response types - RBAC diff endpoint.

// CrossClusterRBACDiffRequest is the JSON body for POST /api/v1/cross-cluster/rbac-diff.
type CrossClusterRBACDiffRequest struct {
	// SourceContext is the kubeconfig context name for the source cluster.
	SourceContext string `json:"sourceContext"`

	// TargetContext is the kubeconfig context name for the target cluster.
	TargetContext string `json:"targetContext"`

	// SubjectKind is the RBAC subject kind: "User", "Group", or "ServiceAccount".
	SubjectKind string `json:"subjectKind"`

	SubjectName string `json:"subjectName"`

	// Namespace limits a user's or group's RoleBindings to one namespace;
	// empty compares them in every namespace. For a ServiceAccount it is
	// the account's namespace (unless its name carries one), and its
	// RoleBindings in every namespace count.
	Namespace string `json:"namespace,omitempty"`
}

// CrossClusterRBACDiffResponse is the response for the RBAC diff endpoint.
type CrossClusterRBACDiffResponse struct {
	// SourceContext is the context name of the source cluster.
	SourceContext string `json:"sourceContext"`

	// TargetContext is the context name of the target cluster.
	TargetContext string `json:"targetContext"`

	// SubjectKind is the RBAC subject kind that was analyzed.
	SubjectKind string `json:"subjectKind"`

	// SubjectName is the RBAC subject name that was analyzed.
	SubjectName string `json:"subjectName"`

	// SourcePermissions is the list of effective permissions on the source cluster.
	SourcePermissions []RBACPermission `json:"sourcePermissions"`

	// TargetPermissions is the list of effective permissions on the target cluster.
	TargetPermissions []RBACPermission `json:"targetPermissions"`

	// OnlyInSource lists permissions present on the source but missing from the target.
	OnlyInSource []RBACPermission `json:"onlyInSource"`

	// OnlyInTarget lists permissions present on the target but missing from the source.
	OnlyInTarget []RBACPermission `json:"onlyInTarget"`

	// Summary holds aggregate permission difference counts.
	Summary RBACDiffSummary `json:"summary"`
}

// RBACPermission represents a single effective RBAC permission rule.
type RBACPermission struct {
	RoleName string `json:"roleName"`

	// RoleKind is "Role" or "ClusterRole".
	RoleKind string `json:"roleKind"`

	Namespace string `json:"namespace,omitempty"`

	// APIGroups is the list of API groups the rule applies to.
	APIGroups []string `json:"apiGroups"`

	// Resources is the list of resource types the rule applies to.
	Resources []string `json:"resources"`

	// Verbs is the list of allowed verbs (get, list, watch, create, etc.).
	Verbs []string `json:"verbs"`

	// ResourceNames limits the rule to the objects of these names.
	ResourceNames []string `json:"resourceNames,omitempty"`

	// NonResourceURLs are the URLs, such as /metrics, a rule of a
	// ClusterRole allows.
	NonResourceURLs []string `json:"nonResourceURLs,omitempty"`
}

// RBACDiffSummary tallies the RBAC diff by category.
type RBACDiffSummary struct {
	// TotalSource is the total number of permission rules on the source cluster.
	TotalSource int `json:"totalSource"`

	// TotalTarget is the total number of permission rules on the target cluster.
	TotalTarget int `json:"totalTarget"`

	// OnlyInSourceCount is the number of rules present only in the source.
	OnlyInSourceCount int `json:"onlyInSourceCount"`

	// OnlyInTargetCount is the number of rules present only in the target.
	OnlyInTargetCount int `json:"onlyInTargetCount"`
}

// Handler: POST /api/v1/cross-cluster/diff

// handleCrossClusterDiff compares a single named resource between two clusters
// and returns a structured field-level diff along with raw JSON for monaco display.
//
// The handler:
//  1. Validates and decodes the JSON request body.
//  2. Resolves cluster clients for both source and target contexts.
//  3. Fetches the resource from both clusters in parallel with bounded timeout.
//  4. Strips volatile metadata fields to reduce noise.
//  5. Performs recursive field comparison to produce jsonPath-style differences.
//  6. Returns the diff result plus raw JSON of both versions.
func (h *Handler) handleCrossClusterDiff(w http.ResponseWriter, r *http.Request) {
	if !checkCrossClusterRateLimit(w, r) {
		return
	}
	requestID := middleware.GetRequestID(r.Context())
	userID, _ := getUserFromContext(r)

	h.logger.Info().
		Str("user", userID).
		Str("request_id", requestID).
		Msg("Cross-cluster diff requested")

	var req CrossClusterDiffRequest
	if err := decodeCrossClusterBody(r, &req); err != nil {
		h.logger.Error().Err(err).Msg("Failed to decode cross-cluster diff request body")
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid request body")
		return
	}

	// Validate required fields.
	if req.SourceContext == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "sourceContext is required")
		return
	}
	if req.TargetContext == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "targetContext is required")
		return
	}
	if req.Version == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "version is required")
		return
	}
	if req.Resource == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "resource is required")
		return
	}
	if req.Name == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "name is required")
		return
	}

	h.logger.Debug().
		Str("source", req.SourceContext).
		Str("target", req.TargetContext).
		Str("group", req.Group).
		Str("version", req.Version).
		Str("resource", req.Resource).
		Str("namespace", req.Namespace).
		Str("name", req.Name).
		Msg("Diff parameters validated")

	sourceClient, err := everyClusterClients(r.Context(), h.kubeManager, req.SourceContext)
	if err != nil {
		h.logger.Warn().Err(err).Str("context", req.SourceContext).Msg("Failed to get source cluster client")
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidContext,
			fmt.Sprintf("failed to connect to source cluster %q", req.SourceContext))
		return
	}

	targetClient, err := everyClusterClients(r.Context(), h.kubeManager, req.TargetContext)
	if err != nil {
		h.logger.Warn().Err(err).Str("context", req.TargetContext).Msg("Failed to get target cluster client")
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidContext,
			fmt.Sprintf("failed to connect to target cluster %q", req.TargetContext))
		return
	}

	gvr := schema.GroupVersionResource{
		Group:    req.Group,
		Version:  req.Version,
		Resource: req.Resource,
	}

	var (
		sourceObj *unstructured.Unstructured
		targetObj *unstructured.Unstructured
		sourceErr error
		targetErr error
		wg        sync.WaitGroup
	)

	// Fetch source cluster resource with timeout.
	wg.Add(1)
	util.SafeGoNamed("crosscluster-diff-source", func() {
		defer wg.Done()
		ctx, cancel := context.WithTimeout(r.Context(), crossClusterDiffTimeout)
		defer cancel()

		if req.Namespace != "" {
			sourceObj, sourceErr = sourceClient.Dynamic.Resource(gvr).
				Namespace(req.Namespace).Get(ctx, req.Name, metav1.GetOptions{})
		} else {
			sourceObj, sourceErr = sourceClient.Dynamic.Resource(gvr).
				Get(ctx, req.Name, metav1.GetOptions{})
		}
	})

	// Fetch target cluster resource with timeout.
	wg.Add(1)
	util.SafeGoNamed("crosscluster-diff-target", func() {
		defer wg.Done()
		ctx, cancel := context.WithTimeout(r.Context(), crossClusterDiffTimeout)
		defer cancel()

		if req.Namespace != "" {
			targetObj, targetErr = targetClient.Dynamic.Resource(gvr).
				Namespace(req.Namespace).Get(ctx, req.Name, metav1.GetOptions{})
		} else {
			targetObj, targetErr = targetClient.Dynamic.Resource(gvr).
				Get(ctx, req.Name, metav1.GetOptions{})
		}
	})

	wg.Wait()

	// An object one cluster lacks is an answer, which names the cluster;
	// a refusal names it too; only no answer is a gateway error.
	what := fmt.Sprintf("%s/%s", req.Resource, req.Name)
	switch {
	case apierrors.IsNotFound(sourceErr) && apierrors.IsNotFound(targetErr):
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound,
			fmt.Sprintf("%s is in neither %q nor %q", what, req.SourceContext, req.TargetContext))
		return
	case apierrors.IsNotFound(sourceErr) && targetErr == nil:
		writeError(w, r, http.StatusNotFound, "not_found_in_source",
			fmt.Sprintf("%s is only in %q: %q has none of that name", what, req.TargetContext, req.SourceContext))
		return
	case apierrors.IsNotFound(targetErr) && sourceErr == nil:
		writeError(w, r, http.StatusNotFound, "not_found_in_target",
			fmt.Sprintf("%s is only in %q: %q has none of that name", what, req.SourceContext, req.TargetContext))
		return
	}
	// One side lacks the object and the other couldn't be read: only the
	// first is known. The answer is the other side's refusal (403) or
	// failure (502), with a code saying which side lacks it.
	for _, side := range []struct {
		missing, other      error
		missingIn, unreadIn string
		code                string
	}{
		{sourceErr, targetErr, req.SourceContext, req.TargetContext, "source_missing_target_unread"},
		{targetErr, sourceErr, req.TargetContext, req.SourceContext, "target_missing_source_unread"},
	} {
		if !apierrors.IsNotFound(side.missing) || side.other == nil || apierrors.IsNotFound(side.other) {
			continue
		}
		e := driftListError(side.unreadIn, false, req.Resource, "", side.other)
		status := http.StatusBadGateway
		if e.Reason == driftForbidden {
			status = http.StatusForbidden
		}
		writeError(w, r, status, side.code,
			fmt.Sprintf("%q has no %s, and %q couldn't be read: %s", side.missingIn, what, side.unreadIn, e.Message))
		return
	}
	for _, side := range []struct {
		err            error
		cluster, code  string
		sourceOrTarget string
	}{
		{sourceErr, req.SourceContext, ErrCodeSourceFetchFailed, "source"},
		{targetErr, req.TargetContext, ErrCodeTargetFetchFailed, "target"},
	} {
		if side.err == nil {
			continue
		}
		h.logger.Warn().Err(side.err).Str("context", side.cluster).Str("resource", req.Name).
			Msgf("Failed to fetch resource from %s cluster", side.sourceOrTarget)
		e := driftListError(side.cluster, false, req.Resource, "", side.err)
		switch e.Reason {
		case driftForbidden:
			writeError(w, r, http.StatusForbidden, ErrCodeForbidden,
				fmt.Sprintf("%q doesn't let you read %s: %s", side.cluster, what, e.Message))
		case driftNotInstalled:
			writeError(w, r, http.StatusNotFound, "not_found_in_"+side.sourceOrTarget,
				fmt.Sprintf("%q has no %s", side.cluster, what))
		default:
			writeError(w, r, http.StatusBadGateway, side.code,
				fmt.Sprintf("failed to fetch %s from %s cluster %q: %s", what, side.sourceOrTarget, side.cluster, e.Message))
		}
		return
	}

	// Secrets are compared by a hash of each value, so the answer tells
	// which values differ without showing them.
	if isSecretResource(gvr.Group, gvr.Resource) {
		k8s.DigestSecret(sourceObj.Object)
		k8s.DigestSecret(targetObj.Object)
	}

	skipFields := buildSkipFieldsSet(req.SkipFields)

	sourceClean := runtime.DeepCopyJSON(sourceObj.Object)
	targetClean := runtime.DeepCopyJSON(targetObj.Object)
	stripSkippedFields(sourceClean, skipFields, "")
	stripSkippedFields(targetClean, skipFields, "")

	differences := compareObjects(sourceClean, targetClean, "")

	sourceRaw, err := json.Marshal(sourceObj.Object)
	if err != nil {
		h.logger.Error().Err(err).Msg("Failed to marshal source resource to JSON")
		writeError(w, r, http.StatusInternalServerError, "marshal_error",
			"failed to serialize source resource")
		return
	}
	targetRaw, err := json.Marshal(targetObj.Object)
	if err != nil {
		h.logger.Error().Err(err).Msg("Failed to marshal target resource to JSON")
		writeError(w, r, http.StatusInternalServerError, "marshal_error",
			"failed to serialize target resource")
		return
	}

	// Build the summary counts.
	summary := buildDiffSummary(differences)

	resp := CrossClusterDiffResponse{
		SourceContext: req.SourceContext,
		TargetContext: req.TargetContext,
		Resource:      req.Resource,
		Namespace:     req.Namespace,
		Name:          req.Name,
		Differences:   ensureSlice(differences),
		SourceRaw:     sourceRaw,
		TargetRaw:     targetRaw,
		Summary:       summary,
	}

	h.logger.Info().
		Str("source", req.SourceContext).
		Str("target", req.TargetContext).
		Str("resource", fmt.Sprintf("%s/%s", req.Resource, req.Name)).
		Int("differences", summary.Total).
		Msg("Cross-cluster diff completed")

	writeJSON(w, http.StatusOK, Response{Data: resp})
}

// Handler: POST /api/v1/cross-cluster/compare

// handleCrossClusterCompare fans out a resource listing to N clusters in parallel
// and returns a matrix of results. Partial results are returned if some clusters
// time out or fail.
//
// The handler:
//  1. Validates and decodes the JSON request body.
//  2. Creates a bounded semaphore to limit concurrent cluster API calls.
//  3. Spawns a goroutine per cluster, each with its own timeout context.
//  4. Collects results into a map, recording errors for failed clusters.
//  5. Returns the complete result matrix with per-cluster item counts.
func (h *Handler) handleCrossClusterCompare(w http.ResponseWriter, r *http.Request) {
	if !checkCrossClusterRateLimit(w, r) {
		return
	}
	requestID := middleware.GetRequestID(r.Context())
	userID, _ := getUserFromContext(r)

	h.logger.Info().
		Str("user", userID).
		Str("request_id", requestID).
		Msg("Cross-cluster compare requested")

	var req CrossClusterCompareRequest
	if err := decodeCrossClusterBody(r, &req); err != nil {
		h.logger.Error().Err(err).Msg("Failed to decode cross-cluster compare request body")
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid request body")
		return
	}

	if len(req.Contexts) == 0 {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "contexts is required and must not be empty")
		return
	}
	if len(req.Contexts) > maxCrossClusterContexts {
		writeError(w, r, http.StatusBadRequest, "too_many_contexts",
			fmt.Sprintf("contexts exceeds maximum of %d clusters per request", maxCrossClusterContexts))
		return
	}
	if req.Version == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "version is required")
		return
	}
	if req.Resource == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "resource is required")
		return
	}

	gvr := schema.GroupVersionResource{
		Group:    req.Group,
		Version:  req.Version,
		Resource: req.Resource,
	}

	h.logger.Debug().
		Strs("contexts", req.Contexts).
		Str("group", req.Group).
		Str("version", req.Version).
		Str("resource", req.Resource).
		Str("namespace", req.Namespace).
		Str("labelSelector", req.LabelSelector).
		Msg("Compare parameters validated")

	results := make(map[string]*ClusterCompareResult)
	var mu sync.Mutex
	var wg sync.WaitGroup

	// Semaphore channel to bound concurrency. We use a buffered channel of
	// empty structs - each goroutine acquires a slot by sending, and releases
	// by receiving.
	sem := make(chan struct{}, maxCrossClusterConcurrency)

	for _, ctxName := range req.Contexts {
		wg.Add(1)
		util.SafeGoNamed("crosscluster-compare", func() {
			defer wg.Done()

			// Acquire a semaphore slot. This blocks if all slots are in use,
			// ensuring we never exceed maxCrossClusterConcurrency parallel calls.
			sem <- struct{}{}
			defer func() { <-sem }()

			result := h.fetchClusterResources(r.Context(), ctxName, gvr, req.Namespace, req.LabelSelector)

			mu.Lock()
			results[ctxName] = result
			mu.Unlock()
		})
	}

	wg.Wait()

	completedCount := 0
	for _, result := range results {
		if result.Error == "" {
			completedCount++
		}
	}

	resp := CrossClusterCompareResponse{
		Results:           results,
		Resource:          req.Resource,
		CompletedClusters: completedCount,
		TotalClusters:     len(req.Contexts),
	}

	h.logger.Info().
		Int("total_clusters", len(req.Contexts)).
		Int("completed", completedCount).
		Str("resource", req.Resource).
		Msg("Cross-cluster compare completed")

	writeJSON(w, http.StatusOK, Response{Data: resp})
}

// fetchClusterResources lists resources from a single cluster with timeout.
// It returns a ClusterCompareResult that includes either the items or an error message.
// This is a helper for handleCrossClusterCompare.
func (h *Handler) fetchClusterResources(
	parentCtx context.Context,
	clusterCtx string,
	gvr schema.GroupVersionResource,
	namespace string,
	labelSelector string,
) *ClusterCompareResult {
	// Get the cluster client from the registry.
	cc, err := everyClusterClients(parentCtx, h.kubeManager, clusterCtx)
	if err != nil {
		h.logger.Warn().Err(err).
			Str("context", clusterCtx).
			Msg("Failed to get cluster client for compare")
		return &ClusterCompareResult{
			Items:  make([]unstructured.Unstructured, 0),
			Error:  noClientsText(err, "failed to connect to cluster"),
			Reason: driftNoClients,
		}
	}

	// Create a timeout context for this individual cluster call.
	ctx, cancel := context.WithTimeout(parentCtx, crossClusterCompareTimeout)
	defer cancel()

	listOpts := metav1.ListOptions{
		LabelSelector: labelSelector,
	}

	var result *unstructured.UnstructuredList

	if namespace != "" {
		result, err = cc.Dynamic.Resource(gvr).Namespace(namespace).List(ctx, listOpts)
	} else {
		result, err = cc.Dynamic.Resource(gvr).List(ctx, listOpts)
	}

	if err != nil {
		h.logger.Warn().Err(err).
			Str("context", clusterCtx).
			Str("resource", gvr.Resource).
			Msg("Failed to list resources from cluster")
		// Why, as cross-cluster search tells it: you may not list them,
		// the cluster doesn't have the kind, or it didn't answer.
		e := driftListError(clusterCtx, false, gvrString(gvr), namespace, err)
		return &ClusterCompareResult{
			Items:  make([]unstructured.Unstructured, 0),
			Error:  e.Message,
			Reason: e.Reason,
		}
	}

	if isSecretResource(gvr.Group, gvr.Resource) {
		for i := range result.Items {
			k8s.DigestSecret(result.Items[i].Object)
		}
	}
	return &ClusterCompareResult{
		Items:     ensureSlice(result.Items),
		ItemCount: len(result.Items),
	}
}

// Handler: POST /api/v1/cross-cluster/drift

// handleCrossClusterDrift compares resources from a reference cluster against
// one or more target clusters and returns a drift report with severity scoring.
//
// The handler:
//  1. Validates and decodes the JSON request body.
//  2. Fetches all requested resource types from the reference cluster.
//  3. Fans out to each target cluster in parallel with bounded concurrency.
//  4. For each target, compares every resource against the reference version.
//  5. Classifies each difference by severity (critical/warning/info).
//  6. Aggregates all drift items into a single report with summary stats.
func (h *Handler) handleCrossClusterDrift(w http.ResponseWriter, r *http.Request) {
	if !checkCrossClusterRateLimit(w, r) {
		return
	}
	requestID := middleware.GetRequestID(r.Context())
	userID, _ := getUserFromContext(r)

	h.logger.Info().
		Str("user", userID).
		Str("request_id", requestID).
		Msg("Cross-cluster drift detection requested")

	var req CrossClusterDriftRequest
	if err := decodeCrossClusterBody(r, &req); err != nil {
		h.logger.Error().Err(err).Msg("Failed to decode cross-cluster drift request body")
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid request body")
		return
	}

	if req.ReferenceContext == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "referenceContext is required")
		return
	}
	if len(req.TargetContexts) == 0 {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "targetContexts is required and must not be empty")
		return
	}
	if len(req.TargetContexts) > maxCrossClusterContexts {
		writeError(w, r, http.StatusBadRequest, "too_many_contexts",
			fmt.Sprintf("targetContexts exceeds maximum of %d clusters per request", maxCrossClusterContexts))
		return
	}
	if len(req.Resources) == 0 {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "resources is required and must not be empty")
		return
	}

	h.logger.Debug().
		Str("reference", req.ReferenceContext).
		Strs("targets", req.TargetContexts).
		Int("resource_types", len(req.Resources)).
		Strs("namespaces", req.Namespaces).
		Msg("Drift parameters validated")

	refClient, err := everyClusterClients(r.Context(), h.kubeManager, req.ReferenceContext)
	if err != nil {
		h.logger.Warn().Err(err).Str("context", req.ReferenceContext).Msg("Failed to get reference cluster client")
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidContext,
			fmt.Sprintf("failed to connect to reference cluster %q", req.ReferenceContext))
		return
	}

	// Build the skip-fields set.
	skipFields := buildSkipFieldsSet(req.SkipFields)

	// DEFERRED(perf): Support label/field selectors in drift detection
	// requests. Currently all resources of each type are loaded from every
	// cluster and compared in-memory. Adding optional selectors to
	// CrossClusterDriftRequest would let the API server filter, reducing
	// data transfer and memory usage for large fleets.
	//
	// refResources maps "namespace/name" -> unstructured object for each GVR.
	// This index allows O(1) lookups when comparing target resources.
	type refResourceMap map[string]map[string]*unstructured.Unstructured // GVR string -> "ns/name" -> obj

	refResources := make(refResourceMap)
	var driftErrors []DriftError

	for _, res := range req.Resources {
		gvr := schema.GroupVersionResource{
			Group:    res.Group,
			Version:  res.Version,
			Resource: res.Resource,
		}
		gvrKey := gvrString(gvr)

		ctx, cancel := context.WithTimeout(r.Context(), crossClusterDriftTimeout)
		items, failed, fetchErr := h.listResourcesForDrift(ctx, refClient, gvr, req.Namespaces)
		cancel()

		if fetchErr != nil {
			h.logger.Warn().Err(fetchErr).
				Str("context", req.ReferenceContext).
				Str("gvr", gvrKey).
				Msg("Failed to fetch reference resources for drift detection")
			// Continue with other resource types rather than failing the
			// entire request, and say which wasn't compared.
			e := driftListError(req.ReferenceContext, true, gvrKey, "", fetchErr)
			if e.Reason == driftNoAnswer || e.Reason == driftRefusedCredentials {
				// About the cluster: nothing can be compared with it.
				writeError(w, r, http.StatusBadGateway, "reference_unreadable",
					fmt.Sprintf("couldn't read the reference cluster %q: %s", req.ReferenceContext, e.Message))
				return
			}
			driftErrors = append(driftErrors, e)
			continue
		}
		// The objects of a namespace it couldn't list aren't in the index,
		// so they are neither compared nor looked for in the targets.
		for _, f := range failed {
			driftErrors = append(driftErrors, driftListError(req.ReferenceContext, true, gvrKey, f.namespace, f.err))
		}

		index := make(map[string]*unstructured.Unstructured, len(items))
		for i := range items {
			key := resourceKey(items[i].GetNamespace(), items[i].GetName())
			index[key] = &items[i]
		}
		refResources[gvrKey] = index
	}

	if len(refResources) == 0 {
		// Nothing to compare with: say why rather than that every target matches.
		first := driftErrors[0]
		status := http.StatusBadGateway
		if first.Reason == driftForbidden {
			status = http.StatusForbidden
		}
		writeError(w, r, status, "reference_unreadable",
			fmt.Sprintf("couldn't list any of the kinds in the reference cluster %q: %s", req.ReferenceContext, first.Message))
		return
	}

	var allDriftItems []DriftItem
	var driftMu sync.Mutex
	var wg sync.WaitGroup

	sem := make(chan struct{}, maxCrossClusterConcurrency)

	for _, targetCtx := range req.TargetContexts {
		wg.Add(1)
		util.SafeGoNamed("crosscluster-drift", func() {
			defer wg.Done()

			// Acquire semaphore slot.
			sem <- struct{}{}
			defer func() { <-sem }()

			items, errs := h.detectDriftForCluster(r.Context(), targetCtx, req.Resources, req.Namespaces, refResources, skipFields, req.ReferenceContext)

			driftMu.Lock()
			allDriftItems = append(allDriftItems, items...)
			driftErrors = append(driftErrors, errs...)
			driftMu.Unlock()
		})
	}

	wg.Wait()

	summary := buildDriftSummary(allDriftItems, len(req.TargetContexts))

	resp := CrossClusterDriftResponse{
		ReferenceContext: req.ReferenceContext,
		DriftItems:       ensureSlice(allDriftItems),
		Summary:          summary,
		Errors:           driftErrors,
	}

	h.logger.Info().
		Str("reference", req.ReferenceContext).
		Int("targets", len(req.TargetContexts)).
		Int("drift_items", len(allDriftItems)).
		Int("critical", summary.Critical).
		Int("warning", summary.Warning).
		Int("info", summary.Info).
		Msg("Cross-cluster drift detection completed")

	writeJSON(w, http.StatusOK, Response{Data: resp})
}

// detectDriftForCluster compares all requested resource types from a single
// target cluster against the reference resources. Returns a DriftItem for
// every resource where differences are found and every reference object the
// target lacks, and a DriftError for every list that failed.
func (h *Handler) detectDriftForCluster(
	parentCtx context.Context,
	targetCtx string,
	resources []ResourceRef,
	namespaces []string,
	refResources map[string]map[string]*unstructured.Unstructured,
	skipFields map[string]bool,
	referenceCtx string,
) ([]DriftItem, []DriftError) {
	// Get the target cluster client.
	targetClient, err := everyClusterClients(parentCtx, h.kubeManager, targetCtx)
	if err != nil {
		h.logger.Warn().Err(err).
			Str("context", targetCtx).
			Msg("Failed to get target cluster client for drift detection")
		return nil, []DriftError{{Cluster: targetCtx, Reason: driftNoClients, Message: noClientsText(err, "KubeGlass has no clients for this cluster")}}
	}

	var driftItems []DriftItem
	var driftErrors []DriftError

	for _, res := range resources {
		gvr := schema.GroupVersionResource{
			Group:    res.Group,
			Version:  res.Version,
			Resource: res.Resource,
		}
		gvrKey := gvrString(gvr)

		// Skip if no reference resources were fetched for this GVR (e.g., fetch failed).
		refIndex, ok := refResources[gvrKey]
		if !ok {
			continue
		}

		// Fetch the target cluster's resources for this GVR.
		ctx, cancel := context.WithTimeout(parentCtx, crossClusterDriftTimeout)
		targetItems, failed, fetchErr := h.listResourcesForDrift(ctx, targetClient, gvr, namespaces)
		cancel()

		if fetchErr != nil {
			h.logger.Warn().Err(fetchErr).
				Str("context", targetCtx).
				Str("gvr", gvrKey).
				Msg("Failed to fetch target resources for drift detection")
			e := driftListError(targetCtx, false, gvrKey, "", fetchErr)
			if e.Reason == driftNoAnswer || e.Reason == driftRefusedCredentials {
				// About the cluster, not the kind: the other kinds would
				// get the same, or wait as long for nothing.
				e.Resource = ""
				return driftItems, append(driftErrors, e)
			}
			driftErrors = append(driftErrors, e)
			continue
		}
		// What the target couldn't list isn't missing from it.
		unlisted := make(map[string]bool, len(failed))
		for _, f := range failed {
			driftErrors = append(driftErrors, driftListError(targetCtx, false, gvrKey, f.namespace, f.err))
			unlisted[f.namespace] = true
		}

		// Compare each target resource against the reference.
		seen := make(map[string]bool, len(targetItems))
		for i := range targetItems {
			key := resourceKey(targetItems[i].GetNamespace(), targetItems[i].GetName())
			seen[key] = true
			refObj, exists := refIndex[key]
			if !exists {
				// Resource exists in target but not in reference - this could be
				// drift (extra resource) or intentional. We skip it since the
				// reference is the "golden" source and we only report differences
				// for resources that exist in both.
				continue
			}

			// Deep-copy and strip volatile fields before comparison.
			// Uses runtime.DeepCopyJSON from k8s.io/apimachinery for efficiency
			// - avoids the json.Marshal/Unmarshal round-trip of the old
			// deepCopyUnstructured helper.
			sourceClean := runtime.DeepCopyJSON(refObj.Object)
			targetClean := runtime.DeepCopyJSON(targetItems[i].Object)
			stripSkippedFields(sourceClean, skipFields, "")
			stripSkippedFields(targetClean, skipFields, "")

			diffs := compareObjects(sourceClean, targetClean, "")
			if len(diffs) == 0 {
				continue
			}

			// Classify the severity based on the paths that differ.
			severity := classifyDriftSeverity(diffs)

			driftItems = append(driftItems, DriftItem{
				Resource:      gvrKey,
				Name:          targetItems[i].GetName(),
				Namespace:     targetItems[i].GetNamespace(),
				Severity:      severity,
				SourceCluster: referenceCtx,
				TargetCluster: targetCtx,
				Differences:   diffs,
			})
		}

		// The reference's objects the target lacks. Those a controller
		// owns, such as a Deployment's ReplicaSets, have names of their
		// own in each cluster; their owner is compared.
		for _, key := range slices.Sorted(maps.Keys(refIndex)) {
			refObj := refIndex[key]
			if seen[key] || unlisted[refObj.GetNamespace()] || metav1.GetControllerOf(refObj) != nil {
				continue
			}
			driftItems = append(driftItems, DriftItem{
				Resource:        gvrKey,
				Name:            refObj.GetName(),
				Namespace:       refObj.GetNamespace(),
				Severity:        "critical",
				SourceCluster:   referenceCtx,
				TargetCluster:   targetCtx,
				Differences:     []FieldDifference{},
				MissingInTarget: true,
			})
		}
	}

	return driftItems, driftErrors
}

// driftListError says why a list for the comparison with the reference
// failed.
func driftListError(cluster string, reference bool, resource, namespace string, err error) DriftError {
	e := DriftError{Cluster: cluster, Reference: reference, Resource: resource, Namespace: namespace, Message: err.Error()}
	var status apierrors.APIStatus
	answered := errors.As(err, &status)
	if answered {
		e.Message = status.Status().Message
	}
	switch {
	case apierrors.IsForbidden(err):
		e.Reason = driftForbidden
	case apierrors.IsUnauthorized(err):
		e.Reason = driftRefusedCredentials
	case apierrors.IsNotFound(err):
		e.Reason = driftNotInstalled
	case answered:
		e.Reason = driftFailed
	default:
		e.Reason = driftNoAnswer
	}
	return e
}

// listResourcesForDrift lists resources from a cluster client for drift detection.
// If namespaces is non-empty, it lists from each namespace individually and
// merges the results, and returns the namespaces it couldn't list in failed.
// Otherwise, it lists cluster-wide. err is set when it listed nothing.
func (h *Handler) listResourcesForDrift(
	ctx context.Context,
	cc *k8s.Clients,
	gvr schema.GroupVersionResource,
	namespaces []string,
) (items []unstructured.Unstructured, failed []namespaceFailure, err error) {
	items, failed, err = h.listForDrift(ctx, cc, gvr, namespaces)
	if err == nil && isSecretResource(gvr.Group, gvr.Resource) {
		for i := range items {
			k8s.DigestSecret(items[i].Object)
		}
	}
	return items, failed, err
}

// namespaceFailure is a namespace whose list failed.
type namespaceFailure struct {
	namespace string
	err       error
}

func (h *Handler) listForDrift(
	ctx context.Context,
	cc *k8s.Clients,
	gvr schema.GroupVersionResource,
	namespaces []string,
) ([]unstructured.Unstructured, []namespaceFailure, error) {
	if len(namespaces) == 0 {
		// List across all namespaces.
		result, err := cc.Dynamic.Resource(gvr).List(ctx, metav1.ListOptions{})
		if err != nil {
			return nil, nil, fmt.Errorf("list %s: %w", gvr.Resource, err)
		}
		return result.Items, nil, nil
	}

	// List from each specified namespace and merge.
	var allItems []unstructured.Unstructured
	var failed []namespaceFailure
	for _, ns := range namespaces {
		result, err := cc.Dynamic.Resource(gvr).Namespace(ns).List(ctx, metav1.ListOptions{})
		if err != nil {
			var status apierrors.APIStatus
			if !errors.As(err, &status) {
				// No answer: the other namespaces would wait as long.
				return nil, nil, fmt.Errorf("list %s in %s: %w", gvr.Resource, ns, err)
			}
			h.logger.Debug().Err(err).
				Str("namespace", ns).
				Str("resource", gvr.Resource).
				Msg("Failed to list resources in namespace during drift scan")
			failed = append(failed, namespaceFailure{namespace: ns, err: err})
			continue
		}
		allItems = append(allItems, result.Items...)
	}
	if len(failed) == len(namespaces) {
		return nil, nil, fmt.Errorf("list %s: %w", gvr.Resource, failed[0].err)
	}
	return allItems, failed, nil
}

// Handler: POST /api/v1/cross-cluster/rbac-diff

// handleCrossClusterRBACDiff compares effective RBAC permissions for a subject
// between two clusters. It lists roles, clusterroles, and bindings from both
// clusters, resolves the effective permissions for the given subject, and returns
// a structured diff.
//
// The handler:
//  1. Validates and decodes the JSON request body.
//  2. Resolves cluster clients for both contexts.
//  3. Fetches RBAC resources (roles, clusterroles, bindings) from both in parallel.
//  4. Resolves effective permissions for the given subject on each cluster.
//  5. Diffs the permission sets and returns only-in-source / only-in-target lists.
func (h *Handler) handleCrossClusterRBACDiff(w http.ResponseWriter, r *http.Request) {
	if !checkCrossClusterRateLimit(w, r) {
		return
	}
	requestID := middleware.GetRequestID(r.Context())
	userID, _ := getUserFromContext(r)

	h.logger.Info().
		Str("user", userID).
		Str("request_id", requestID).
		Msg("Cross-cluster RBAC diff requested")

	var req CrossClusterRBACDiffRequest
	if err := decodeCrossClusterBody(r, &req); err != nil {
		h.logger.Error().Err(err).Msg("Failed to decode cross-cluster RBAC diff request body")
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid request body")
		return
	}

	if req.SourceContext == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "sourceContext is required")
		return
	}
	if req.TargetContext == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "targetContext is required")
		return
	}
	if req.SubjectKind == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "subjectKind is required")
		return
	}
	if req.SubjectName == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingField, "subjectName is required")
		return
	}

	// Validate subjectKind is one of the allowed RBAC subject types.
	switch req.SubjectKind {
	case "User", "Group", "ServiceAccount":
		// Valid - proceed.
	default:
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidField,
			fmt.Sprintf("subjectKind must be one of User, Group, ServiceAccount; got %q", req.SubjectKind))
		return
	}
	subject, err := parseRBACSubject(req.SubjectKind, req.SubjectName, req.Namespace)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidField, err.Error())
		return
	}
	// For a ServiceAccount the namespace is the account's: its RoleBindings
	// in every namespace count. For a user or group it limits them to one.
	bindingsIn := req.Namespace
	if subject.Kind == "ServiceAccount" {
		bindingsIn = ""
	}

	h.logger.Debug().
		Str("source", req.SourceContext).
		Str("target", req.TargetContext).
		Str("subjectKind", req.SubjectKind).
		Str("subjectName", req.SubjectName).
		Str("namespace", req.Namespace).
		Msg("RBAC diff parameters validated")

	sourceClient, err := everyClusterClients(r.Context(), h.kubeManager, req.SourceContext)
	if err != nil {
		h.logger.Warn().Err(err).Str("context", req.SourceContext).Msg("Failed to get source cluster client for RBAC diff")
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidContext,
			fmt.Sprintf("failed to connect to source cluster %q", req.SourceContext))
		return
	}

	targetClient, err := everyClusterClients(r.Context(), h.kubeManager, req.TargetContext)
	if err != nil {
		h.logger.Warn().Err(err).Str("context", req.TargetContext).Msg("Failed to get target cluster client for RBAC diff")
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidContext,
			fmt.Sprintf("failed to connect to target cluster %q", req.TargetContext))
		return
	}

	var (
		sourcePerms   []RBACPermission
		targetPerms   []RBACPermission
		sourceRBACErr error
		targetRBACErr error
		rbacWg        sync.WaitGroup
	)

	rbacWg.Add(2)

	// Fetch source cluster RBAC permissions.
	util.SafeGoNamed("crosscluster-rbac-source", func() {
		defer rbacWg.Done()
		ctx, cancel := context.WithTimeout(r.Context(), crossClusterRBACTimeout)
		defer cancel()

		perms, fetchErr := h.resolveEffectivePermissions(ctx, sourceClient, subject, bindingsIn)
		if fetchErr != nil {
			sourceRBACErr = fetchErr
			return
		}
		sourcePerms = perms
	})

	// Fetch target cluster RBAC permissions.
	util.SafeGoNamed("crosscluster-rbac-target", func() {
		defer rbacWg.Done()
		ctx, cancel := context.WithTimeout(r.Context(), crossClusterRBACTimeout)
		defer cancel()

		perms, fetchErr := h.resolveEffectivePermissions(ctx, targetClient, subject, bindingsIn)
		if fetchErr != nil {
			targetRBACErr = fetchErr
			return
		}
		targetPerms = perms
	})

	rbacWg.Wait()

	// Check for RBAC fetch errors.
	if sourceRBACErr != nil {
		h.logger.Warn().Err(sourceRBACErr).Str("context", req.SourceContext).Msg("Failed to resolve source RBAC permissions")
		writeError(w, r, http.StatusBadGateway, "source_rbac_failed",
			fmt.Sprintf("failed to resolve RBAC permissions on source cluster %q", req.SourceContext))
		return
	}
	if targetRBACErr != nil {
		h.logger.Warn().Err(targetRBACErr).Str("context", req.TargetContext).Msg("Failed to resolve target RBAC permissions")
		writeError(w, r, http.StatusBadGateway, "target_rbac_failed",
			fmt.Sprintf("failed to resolve RBAC permissions on target cluster %q", req.TargetContext))
		return
	}

	onlyInSource, onlyInTarget := diffPermissions(sourcePerms, targetPerms)

	resp := CrossClusterRBACDiffResponse{
		SourceContext:     req.SourceContext,
		TargetContext:     req.TargetContext,
		SubjectKind:       req.SubjectKind,
		SubjectName:       req.SubjectName,
		SourcePermissions: ensureSlice(sourcePerms),
		TargetPermissions: ensureSlice(targetPerms),
		OnlyInSource:      ensureSlice(onlyInSource),
		OnlyInTarget:      ensureSlice(onlyInTarget),
		Summary: RBACDiffSummary{
			TotalSource:       len(sourcePerms),
			TotalTarget:       len(targetPerms),
			OnlyInSourceCount: len(onlyInSource),
			OnlyInTargetCount: len(onlyInTarget),
		},
	}

	h.logger.Info().
		Str("source", req.SourceContext).
		Str("target", req.TargetContext).
		Str("subject", fmt.Sprintf("%s/%s", req.SubjectKind, req.SubjectName)).
		Int("source_perms", len(sourcePerms)).
		Int("target_perms", len(targetPerms)).
		Int("only_in_source", len(onlyInSource)).
		Int("only_in_target", len(onlyInTarget)).
		Msg("Cross-cluster RBAC diff completed")

	writeJSON(w, http.StatusOK, Response{Data: resp})
}

// RBAC permission resolution helpers.

// resolveEffectivePermissions resolves the effective RBAC permissions for a
// given subject on a specific cluster. It fetches ClusterRoleBindings and
// (optionally namespaced) RoleBindings, finds the ones that match the subject,
// then resolves the associated Role/ClusterRole rules into a flat permission list.
func (h *Handler) resolveEffectivePermissions(
	ctx context.Context,
	cc *k8s.Clients,
	subject rbacSubject,
	namespace string,
) ([]RBACPermission, error) {
	var perms []RBACPermission

	crbList, err := cc.Clientset.RbacV1().ClusterRoleBindings().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, fmt.Errorf("list ClusterRoleBindings: %w", err)
	}

	for _, crb := range crbList.Items {
		if !subjectMatchesBinding(subject, "", crb.Subjects) {
			continue
		}

		// Resolve the ClusterRole that this binding references.
		if crb.RoleRef.Kind != "ClusterRole" {
			continue
		}

		cr, fetchErr := cc.Clientset.RbacV1().ClusterRoles().Get(ctx, crb.RoleRef.Name, metav1.GetOptions{})
		if fetchErr != nil {
			h.logger.Debug().Err(fetchErr).
				Str("clusterrole", crb.RoleRef.Name).
				Msg("Failed to resolve ClusterRole referenced by binding - skipping")
			continue
		}

		// Convert each policy rule into a flat RBACPermission.
		for _, rule := range cr.Rules {
			perms = append(perms, permissionOf(rule, cr.Name, "ClusterRole", ""))
		}
	}

	// If a namespace is specified, only look at RoleBindings in that namespace.
	// Otherwise, list across all namespaces.
	if namespace != "" {
		rbList, rbErr := cc.Clientset.RbacV1().RoleBindings(namespace).List(ctx, metav1.ListOptions{})
		if rbErr != nil {
			return nil, fmt.Errorf("list RoleBindings in namespace %q: %w", namespace, rbErr)
		}

		perms = append(perms, h.extractRoleBindingPermissions(ctx, cc, rbList.Items, subject)...)
	} else {
		rbList, rbErr := cc.Clientset.RbacV1().RoleBindings("").List(ctx, metav1.ListOptions{})
		if rbErr != nil {
			return nil, fmt.Errorf("list RoleBindings across all namespaces: %w", rbErr)
		}

		perms = append(perms, h.extractRoleBindingPermissions(ctx, cc, rbList.Items, subject)...)
	}

	return perms, nil
}

// extractRoleBindingPermissions processes a list of RoleBindings and returns
// the effective permissions for the matching subject.
func (h *Handler) extractRoleBindingPermissions(
	ctx context.Context,
	cc *k8s.Clients,
	bindings []rbacv1Binding,
	subject rbacSubject,
) []RBACPermission {
	var perms []RBACPermission

	for _, rb := range bindings {
		if !subjectMatchesBinding(subject, rb.Namespace, rb.Subjects) {
			continue
		}

		rbNamespace := rb.Namespace

		// Resolve the referenced Role or ClusterRole.
		switch rb.RoleRef.Kind {
		case "Role":
			role, fetchErr := cc.Clientset.RbacV1().Roles(rbNamespace).Get(ctx, rb.RoleRef.Name, metav1.GetOptions{})
			if fetchErr != nil {
				h.logger.Debug().Err(fetchErr).
					Str("role", rb.RoleRef.Name).
					Str("namespace", rbNamespace).
					Msg("Failed to resolve Role referenced by binding - skipping")
				continue
			}
			for _, rule := range role.Rules {
				perms = append(perms, permissionOf(rule, role.Name, "Role", rbNamespace))
			}

		case "ClusterRole":
			cr, fetchErr := cc.Clientset.RbacV1().ClusterRoles().Get(ctx, rb.RoleRef.Name, metav1.GetOptions{})
			if fetchErr != nil {
				h.logger.Debug().Err(fetchErr).
					Str("clusterrole", rb.RoleRef.Name).
					Msg("Failed to resolve ClusterRole referenced by RoleBinding - skipping")
				continue
			}
			for _, rule := range cr.Rules {
				perms = append(perms, permissionOf(rule, cr.Name, "ClusterRole", rbNamespace))
			}
		}
	}

	return perms
}

// permissionOf is a rule of a role as an RBACPermission.
func permissionOf(rule rbacv1.PolicyRule, roleName, roleKind, namespace string) RBACPermission {
	return RBACPermission{
		RoleName:        roleName,
		RoleKind:        roleKind,
		Namespace:       namespace,
		APIGroups:       ensureSlice(rule.APIGroups),
		Resources:       ensureSlice(rule.Resources),
		Verbs:           ensureSlice(rule.Verbs),
		ResourceNames:   rule.ResourceNames,
		NonResourceURLs: rule.NonResourceURLs,
	}
}

// rbacSubject is the subject an access diff is about: a user, a group, or
// a ServiceAccount, which has a namespace.
type rbacSubject struct {
	Kind, Name, Namespace string
}

// parseRBACSubject is the subject of kind called name. A ServiceAccount's
// name may carry its namespace, as namespace/name or as its user name,
// system:serviceaccount:namespace:name; else namespace is its namespace,
// and without one it is an error: a name alone would be every
// namespace's ServiceAccount of that name.
func parseRBACSubject(kind, name, namespace string) (rbacSubject, error) {
	s := rbacSubject{Kind: kind, Name: name}
	if kind != "ServiceAccount" {
		return s, nil
	}
	if rest, ok := strings.CutPrefix(name, "system:serviceaccount:"); ok {
		if ns, sa, ok := strings.Cut(rest, ":"); ok && ns != "" && sa != "" {
			return rbacSubject{Kind: kind, Name: sa, Namespace: ns}, nil
		}
	}
	if ns, sa, ok := strings.Cut(name, "/"); ok && ns != "" && sa != "" {
		return rbacSubject{Kind: kind, Name: sa, Namespace: ns}, nil
	}
	if namespace == "" {
		return s, fmt.Errorf("a ServiceAccount is named with its namespace: give namespace/name, or the namespace")
	}
	s.Namespace = namespace
	return s, nil
}

// asUser is who subject is to the RBAC authorizer: its user name and the
// groups it is in. A user is in system:authenticated, except
// system:anonymous, which is in system:unauthenticated; a ServiceAccount,
// or a user named as one (system:serviceaccount:<namespace>:<name>), is
// also in system:serviceaccounts and system:serviceaccounts:<namespace>.
// A group is asked about as the group alone, with no user.
func (s rbacSubject) asUser() (name string, groups []string) {
	serviceAccount := func(ns, sa string) (string, []string) {
		return "system:serviceaccount:" + ns + ":" + sa, []string{"system:serviceaccounts", "system:serviceaccounts:" + ns, "system:authenticated"}
	}
	switch s.Kind {
	case "Group":
		return "", []string{s.Name}
	case "ServiceAccount":
		return serviceAccount(s.Namespace, s.Name)
	}
	if rest, ok := strings.CutPrefix(s.Name, "system:serviceaccount:"); ok {
		if ns, sa, ok := strings.Cut(rest, ":"); ok && ns != "" && sa != "" {
			return serviceAccount(ns, sa)
		}
	}
	if s.Name == "system:anonymous" {
		return s.Name, []string{"system:unauthenticated"}
	}
	return s.Name, []string{"system:authenticated"}
}

// subjectMatchesBinding reports whether a binding in bindingNamespace (""
// for a ClusterRoleBinding) with subjects applies to subject, as the RBAC
// authorizer's appliesToUser decides: a User subject names its user, a
// Group one of its groups, and a ServiceAccount its user, in the
// binding's namespace when the subject names none.
func subjectMatchesBinding(subject rbacSubject, bindingNamespace string, subjects []rbacv1Subject) bool {
	name, groups := subject.asUser()
	for _, s := range subjects {
		switch s.Kind {
		case "User":
			if name != "" && s.Name == name {
				return true
			}
		case "Group":
			if slices.Contains(groups, s.Name) {
				return true
			}
		case "ServiceAccount":
			ns := s.Namespace
			if ns == "" {
				ns = bindingNamespace
			}
			if name != "" && ns != "" && name == "system:serviceaccount:"+ns+":"+s.Name {
				return true
			}
		}
	}
	return false
}

// diffPermissions computes the set difference between two slices of RBAC
// permissions. It returns permissions only in source and only in target.
// Comparison is based on a canonical string key derived from the permission fields.
func diffPermissions(source, target []RBACPermission) (onlyInSource, onlyInTarget []RBACPermission) {
	sourceSet := make(map[string]RBACPermission, len(source))
	targetSet := make(map[string]RBACPermission, len(target))

	for _, p := range source {
		sourceSet[permissionKey(p)] = p
	}
	for _, p := range target {
		targetSet[permissionKey(p)] = p
	}

	// Find permissions only in source.
	for key, p := range sourceSet {
		if _, exists := targetSet[key]; !exists {
			onlyInSource = append(onlyInSource, p)
		}
	}

	// Find permissions only in target.
	for key, p := range targetSet {
		if _, exists := sourceSet[key]; !exists {
			onlyInTarget = append(onlyInTarget, p)
		}
	}

	// Sort for deterministic output.
	sort.Slice(onlyInSource, func(i, j int) bool { return permissionKey(onlyInSource[i]) < permissionKey(onlyInSource[j]) })
	sort.Slice(onlyInTarget, func(i, j int) bool { return permissionKey(onlyInTarget[i]) < permissionKey(onlyInTarget[j]) })

	return onlyInSource, onlyInTarget
}

// permissionKey produces a canonical string key for an RBACPermission, used
// for set-based comparison. The key includes the role kind, role name, namespace,
// API groups, resources, and verbs - all sorted to ensure deterministic ordering.
func permissionKey(p RBACPermission) string {
	groups := make([]string, len(p.APIGroups))
	copy(groups, p.APIGroups)
	sort.Strings(groups)

	resources := make([]string, len(p.Resources))
	copy(resources, p.Resources)
	sort.Strings(resources)

	verbs := make([]string, len(p.Verbs))
	copy(verbs, p.Verbs)
	sort.Strings(verbs)

	return fmt.Sprintf("%s:%s:%s:%s:%s:%s:%s:%s",
		p.RoleKind, p.RoleName, p.Namespace,
		strings.Join(groups, ","),
		strings.Join(resources, ","),
		strings.Join(verbs, ","),
		strings.Join(slices.Sorted(slices.Values(p.ResourceNames)), ","),
		strings.Join(slices.Sorted(slices.Values(p.NonResourceURLs)), ","))
}

// Recursive diff engine - the core comparison logic.
//
// The diff engine compares two unstructured Kubernetes objects (represented as
// nested map[string]any) and produces a flat list of FieldDifference entries
// with jsonPath-style paths describing each difference.

// compareObjects recursively compares two maps (representing unstructured
// Kubernetes objects) and produces a list of FieldDifference entries with
// jsonPath-style paths for each difference.
//
// Algorithm:
//  1. Iterate all keys in the source map. For each:
//     a. If the key is missing in the target -> "removed" difference.
//     b. If both values are maps -> recurse.
func compareObjects(source, target map[string]any, prefix string) []FieldDifference {
	var diffs []FieldDifference

	// Pass 1: Check all source keys against target.
	for key, sourceVal := range source {
		path := buildPath(prefix, key)
		targetVal, exists := target[key]

		if !exists {
			// Key exists in source but not in target -> removed.
			diffs = append(diffs, FieldDifference{
				Path:        path,
				Type:        "removed",
				SourceValue: sourceVal,
			})
			continue
		}

		// Both exist - compare by type.
		diffs = append(diffs, compareValues(sourceVal, targetVal, path)...)
	}

	// Pass 2: Check for keys in target that are not in source -> added.
	for key, targetVal := range target {
		path := buildPath(prefix, key)
		if _, exists := source[key]; !exists {
			diffs = append(diffs, FieldDifference{
				Path:        path,
				Type:        "added",
				TargetValue: targetVal,
			})
		}
	}

	return diffs
}

// compareValues compares two arbitrary values and returns differences.
// It handles nested maps, slices, and scalar values.
func compareValues(sourceVal, targetVal any, path string) []FieldDifference {
	var diffs []FieldDifference

	// Case 1: Both are maps -> recurse.
	sourceMap, sourceIsMap := sourceVal.(map[string]any)
	targetMap, targetIsMap := targetVal.(map[string]any)
	if sourceIsMap && targetIsMap {
		return compareObjects(sourceMap, targetMap, path)
	}

	// Case 2: Both are slices -> compare element-wise.
	sourceSlice, sourceIsSlice := sourceVal.([]any)
	targetSlice, targetIsSlice := targetVal.([]any)
	if sourceIsSlice && targetIsSlice {
		return compareSlices(sourceSlice, targetSlice, path)
	}

	// Case 3: Scalar or type mismatch -> compare with reflect.DeepEqual.
	if !reflect.DeepEqual(sourceVal, targetVal) {
		diffs = append(diffs, FieldDifference{
			Path:        path,
			Type:        "changed",
			SourceValue: sourceVal,
			TargetValue: targetVal,
		})
	}

	return diffs
}

// compareSlices compares two slices using identity-based matching when a
// well-known identity key can be determined from the field path. Otherwise
// falls back to positional comparison.
//
// Identity-based matching produces semantically correct diffs even when
// array element order differs between clusters (e.g., containers reordered,
// env vars in different positions). The identity key is looked up from
// identitySliceKeys which maps well-known Kubernetes paths to their element
// identity field.
func compareSlices(source, target []any, prefix string) []FieldDifference {
	identityField := lookupIdentityKey(prefix)
	if identityField != "" {
		return compareSlicesByIdentity(source, target, prefix, identityField)
	}

	// Fall back to positional comparison.
	return compareSlicesPositional(source, target, prefix)
}

// identitySliceKeys maps well-known Kubernetes array paths to the field
// that uniquely identifies elements within the array. This allows
// identity-based matching instead of positional (index-based) comparison.
var identitySliceKeys = map[string]string{
	"spec.template.spec.containers":                  "name",
	"spec.template.spec.initContainers":              "name",
	"spec.template.spec.volumes":                     "name",
	"spec.template.spec.containers.env":              "name",
	"spec.template.spec.containers.volumeMounts":     "name",
	"spec.template.spec.containers.ports":            "containerPort",
	"spec.template.spec.initContainers.env":          "name",
	"spec.template.spec.initContainers.volumeMounts": "name",
	"spec.ports": "port",
	"spec.rules": "host",
	"spec.tls":   "secretName",
}

// lookupIdentityKey returns the identity field for a given path, handling
// paths with array indices by stripping them for lookup.
func lookupIdentityKey(path string) string {
	// Direct lookup.
	if key, ok := identitySliceKeys[path]; ok {
		return key
	}

	// Strip array indices for nested paths: "spec.template.spec.containers[0].env" -> "spec.template.spec.containers.env"
	cleaned := strings.Map(func(r rune) rune {
		if r == '[' || r == ']' {
			return -1
		}
		return r
	}, path)

	// Remove consecutive digits that were inside brackets.
	parts := strings.Split(cleaned, ".")
	var cleanParts []string
	for _, p := range parts {
		// Skip pure numeric parts (from [0], [1], etc.)
		isNumeric := true
		for _, c := range p {
			if c < '0' || c > '9' {
				isNumeric = false
				break
			}
		}
		if !isNumeric || len(p) == 0 {
			cleanParts = append(cleanParts, p)
		}
	}
	cleanedPath := strings.Join(cleanParts, ".")
	if key, ok := identitySliceKeys[cleanedPath]; ok {
		return key
	}
	return ""
}

// compareSlicesByIdentity matches elements by a named field (e.g., "name")
// and produces semantically correct diffs.
func compareSlicesByIdentity(source, target []any, prefix, identityField string) []FieldDifference {
	var diffs []FieldDifference

	sourceIndex := indexSliceElements(source, identityField)
	targetIndex := indexSliceElements(target, identityField)

	// Collect all identity keys.
	allKeys := make(map[string]bool)
	for k := range sourceIndex {
		allKeys[k] = true
	}
	for k := range targetIndex {
		allKeys[k] = true
	}

	sortedKeys := make([]string, 0, len(allKeys))
	for k := range allKeys {
		sortedKeys = append(sortedKeys, k)
	}
	sort.Strings(sortedKeys)

	for _, key := range sortedKeys {
		elemPath := fmt.Sprintf("%s[%s=%s]", prefix, identityField, key)
		sourceElem, inSource := sourceIndex[key]
		targetElem, inTarget := targetIndex[key]

		if inSource && !inTarget {
			diffs = append(diffs, FieldDifference{
				Path: elemPath, Type: "removed", SourceValue: sourceElem,
			})
			continue
		}
		if !inSource && inTarget {
			diffs = append(diffs, FieldDifference{
				Path: elemPath, Type: "added", TargetValue: targetElem,
			})
			continue
		}

		// Both exist - deep compare.
		diffs = append(diffs, compareValues(sourceElem, targetElem, elemPath)...)
	}

	return diffs
}

// indexSliceElements indexes a slice of maps by the given key field.
// Elements that aren't maps or don't have the key are placed under "~idx:N".
func indexSliceElements(items []any, keyField string) map[string]any {
	result := make(map[string]any, len(items))
	for i, item := range items {
		m, ok := item.(map[string]any)
		if !ok {
			result[fmt.Sprintf("~idx:%d", i)] = item
			continue
		}
		if key, exists := m[keyField]; exists {
			result[fmt.Sprintf("%v", key)] = item
		} else {
			result[fmt.Sprintf("~idx:%d", i)] = item
		}
	}
	return result
}

// compareSlicesPositional compares two slices element by element. If the slices
// have different lengths, extra elements are reported as added or removed.
func compareSlicesPositional(source, target []any, prefix string) []FieldDifference {
	var diffs []FieldDifference

	minLen := len(source)
	if len(target) < minLen {
		minLen = len(target)
	}

	for i := 0; i < minLen; i++ {
		elemPath := fmt.Sprintf("%s[%d]", prefix, i)
		diffs = append(diffs, compareValues(source[i], target[i], elemPath)...)
	}

	for i := minLen; i < len(source); i++ {
		elemPath := fmt.Sprintf("%s[%d]", prefix, i)
		diffs = append(diffs, FieldDifference{
			Path:        elemPath,
			Type:        "removed",
			SourceValue: source[i],
		})
	}

	for i := minLen; i < len(target); i++ {
		elemPath := fmt.Sprintf("%s[%d]", prefix, i)
		diffs = append(diffs, FieldDifference{
			Path:        elemPath,
			Type:        "added",
			TargetValue: target[i],
		})
	}

	return diffs
}

// Drift severity classification.

// criticalPaths are jsonPath prefixes that indicate critical-severity drift.
// These are spec-level fields that directly affect workload behavior and are
// likely to cause outages or unexpected behavior if they differ.
var criticalPaths = []string{
	"spec.replicas",
	"spec.template.spec.containers",
	"spec.template.spec.initContainers",
	"spec.ports",
	"spec.rules",
	"spec.tls",
	"data",       // ConfigMap/Secret data
	"stringData", // Secret stringData
}

// warningPaths are jsonPath prefixes that indicate warning-severity drift.
// These are operational metadata that may differ intentionally but should be
// reviewed to ensure consistency across the fleet.
var warningPaths = []string{
	"metadata.labels",
	"metadata.annotations",
	"spec.selector",
}

// Sorted prefix slices for O(log P) lookup in classifyDriftSeverity.
var (
	sortedCriticalPaths []string
	sortedWarningPaths  []string
)

func init() {
	sortedCriticalPaths = make([]string, len(criticalPaths))
	copy(sortedCriticalPaths, criticalPaths)
	sort.Strings(sortedCriticalPaths)

	sortedWarningPaths = make([]string, len(warningPaths))
	copy(sortedWarningPaths, warningPaths)
	sort.Strings(sortedWarningPaths)
}

// matchesSortedPrefix checks if path starts with any prefix in the sorted slice
// using binary search for O(log P) per check instead of O(P).
func matchesSortedPrefix(path string, sortedPrefixes []string) bool {
	i := sort.SearchStrings(sortedPrefixes, path)
	if i < len(sortedPrefixes) && strings.HasPrefix(path, sortedPrefixes[i]) {
		return true
	}
	// Check if the entry immediately before is a prefix (binary search
	// may land one past the matching prefix due to lexicographic ordering).
	if i > 0 && strings.HasPrefix(path, sortedPrefixes[i-1]) {
		return true
	}
	return false
}

// classifyDriftSeverity examines the paths in a set of field differences and
// returns the highest severity level found.
//
// Uses sorted prefix slices with binary search for O(D * log P) complexity
// and returns immediately on the first critical match.
func classifyDriftSeverity(diffs []FieldDifference) string {
	// First pass: check for critical - return immediately if found.
	for _, d := range diffs {
		if matchesSortedPrefix(d.Path, sortedCriticalPaths) {
			return "critical"
		}
	}
	// Second pass: check for warning - return immediately if found.
	for _, d := range diffs {
		if matchesSortedPrefix(d.Path, sortedWarningPaths) {
			return "warning"
		}
	}
	return "info"
}

// Helper functions - field stripping, deep copy, path builders.

// buildSkipFieldsSet constructs the set of fields to skip during comparison.
// If custom fields are provided, they are used. Otherwise, the defaultSkipFields
// set is returned.
func buildSkipFieldsSet(custom []string) map[string]bool {
	if len(custom) == 0 {
		return defaultSkipFields
	}
	m := make(map[string]bool, len(custom))
	for _, f := range custom {
		m[f] = true
	}
	return m
}

// stripSkippedFields recursively removes fields from an unstructured object map
// that match the skip set. It handles nested maps by building the full path as
// it recurses.
//
// For example, with skipFields={"metadata.uid": true}, calling on the top-level
// map with prefix="" will recurse into "metadata" and remove the "uid" key.
func stripSkippedFields(obj map[string]any, skipFields map[string]bool, prefix string) {
	for key := range obj {
		fullPath := buildPath(prefix, key)

		if skipFields[fullPath] {
			delete(obj, key)
			continue
		}

		// If the value is a nested map, recurse into it.
		if nested, ok := obj[key].(map[string]any); ok {
			stripSkippedFields(nested, skipFields, fullPath)
		}
	}
}

// buildPath constructs a jsonPath-style field path by joining a prefix and key
// with a dot separator. If the prefix is empty, only the key is returned.
func buildPath(prefix, key string) string {
	if prefix == "" {
		return key
	}
	return prefix + "." + key
}

// gvrString returns a human-readable string representation of a GVR in the
// form "group/version/resource" (e.g., "apps/v1/deployments", "v1/pods").
func gvrString(gvr schema.GroupVersionResource) string {
	if gvr.Group == "" {
		return gvr.Version + "/" + gvr.Resource
	}
	return gvr.Group + "/" + gvr.Version + "/" + gvr.Resource
}

// resourceKey creates a canonical key for a resource instance by combining
// its namespace and name. Cluster-scoped resources have an empty namespace,
// resulting in a key like "/my-resource".
func resourceKey(namespace, name string) string {
	return namespace + "/" + name
}

// buildDiffSummary counts the differences by type and returns a summary.
func buildDiffSummary(diffs []FieldDifference) DiffSummary {
	var s DiffSummary
	for _, d := range diffs {
		switch d.Type {
		case "added":
			s.Added++
		case "removed":
			s.Removed++
		case "changed":
			s.Changed++
		}
	}
	s.Total = s.Added + s.Removed + s.Changed
	return s
}

// buildDriftSummary aggregates drift items by severity and returns a summary.
func buildDriftSummary(items []DriftItem, totalClusters int) DriftSummary {
	var s DriftSummary
	s.TotalClusters = totalClusters

	// Track unique resources that have drift.
	uniqueResources := make(map[string]bool)

	for _, item := range items {
		switch item.Severity {
		case "critical":
			s.Critical++
		case "warning":
			s.Warning++
		case "info":
			s.Info++
		}
		uniqueResources[item.Resource+"/"+item.Namespace+"/"+item.Name] = true
	}
	s.TotalResources = len(uniqueResources)

	return s
}

// Request body decoder - shared by all cross-cluster endpoints.

// decodeCrossClusterBody reads the request body (up to maxCrossClusterBodySize),
// decodes it into the given target struct, and returns an error if the body is
// missing, too large, or not valid JSON.
func decodeCrossClusterBody(r *http.Request, target any) error {
	if r.Body == nil {
		return fmt.Errorf("request body is required")
	}

	body, err := io.ReadAll(io.LimitReader(r.Body, maxCrossClusterBodySize))
	if err != nil {
		return fmt.Errorf("failed to read request body: %w", err)
	}
	if len(body) == 0 {
		return fmt.Errorf("request body is empty")
	}

	if err := json.Unmarshal(body, target); err != nil {
		return fmt.Errorf("invalid JSON in request body: %w", err)
	}

	return nil
}

// Type aliases for RBAC types used in this file.
//
// These type aliases exist because the RBAC handlers use the typed clientset
// (via ClusterClient.Clientset), and the binding/subject types come from
// k8s.io/api/rbac/v1. We alias them here to avoid importing the full
// rbac/v1 package just for the type names - the actual objects are returned
// by the clientset List/Get methods which return the concrete types.

// rbacv1Subject is an alias for the RBAC subject type from k8s.io/api/rbac/v1.
// Used in subjectMatchesBinding to check binding subject references.
type rbacv1Subject = rbacv1.Subject

// rbacv1Binding is an alias for the RBAC RoleBinding type from k8s.io/api/rbac/v1.
// Used in extractRoleBindingPermissions.
type rbacv1Binding = rbacv1.RoleBinding
