// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Handlers for batch permission checks and identity. The frontend uses them
// to decide which actions to offer (a Delete button, say) and to show who the
// user is and how they signed in.
//
// Endpoints:
//   - POST /api/v1/authz/can-i: batch SubjectAccessReview check
//   - GET  /api/v1/authz/whoami: the user's identity and auth mode
//   - GET  /api/v1/authz/identity: who the cluster takes the user for
//   - GET  /api/v1/authz/rules: what the user may do in a namespace
//
// Design notes:
//   - A page checks all its permissions in one round trip instead of one
//     request per button.
//   - A batch holds at most 50 checks (authzMaxChecks), and at most 10
//     SubjectAccessReviews run at once (authzConcurrency).
//   - Results are kept in the RBAC cache per cluster, user and groups.
//   - The "local-user" identity (local auth mode) skips the checks and is
//     allowed everything, like the other handlers.
//   - A denied check carries a requiredBinding hint saying what binding
//     would allow it.

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"

	authenticationv1 "k8s.io/api/authentication/v1"
	authorizationv1 "k8s.io/api/authorization/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/kubeglass/kubeglass/internal/rbac"
	"github.com/kubeglass/kubeglass/internal/util"
)

// authzCheck represents a single permission check in a batch request.
type authzCheck struct {
	// Verb is the Kubernetes API verb (e.g., "get", "list", "create", "delete").
	Verb string `json:"verb"`

	// Resource is the resource type (e.g., "pods", "deployments").
	Resource string `json:"resource"`

	// Namespace is the target namespace. Empty string means cluster-scoped.
	Namespace string `json:"namespace,omitempty"`

	// Group is the API group (e.g., "", "apps", "batch"). Empty means core group.
	Group string `json:"group,omitempty"`

	// Subresource is the optional subresource (e.g., "status", "log", "exec").
	Subresource string `json:"subresource,omitempty"`

	// Name is the optional specific resource name to check.
	Name string `json:"name,omitempty"`
}

// authzResult represents the result of a single permission check.
type authzResult struct {
	// Verb is echoed from the request so results can be correlated.
	Verb string `json:"verb"`

	// Resource is echoed from the request.
	Resource string `json:"resource"`

	// Namespace is echoed from the request.
	Namespace string `json:"namespace,omitempty"`

	// Group is echoed from the request.
	Group string `json:"group,omitempty"`

	// Subresource and Name are echoed from the request. Without them,
	// "create pods/exec" and "create pods" results would be indistinguishable.
	Subresource string `json:"subresource,omitempty"`
	Name        string `json:"name,omitempty"`

	// Allowed is true if the user has the requested permission.
	Allowed bool `json:"allowed"`

	// Reason is the human-readable reason returned by the API server (may be empty).
	Reason string `json:"reason,omitempty"`

	// ReadOnly is true when read-only mode, not RBAC, refused the check.
	ReadOnly bool `json:"readOnly,omitempty"`

	// EvaluationError is set when the API server encountered an error evaluating
	// the permission (e.g., webhook timeout). Non-empty means the result is uncertain.
	EvaluationError string `json:"evaluationError,omitempty"`

	// RequiredBinding is a human-friendly hint explaining what binding the user
	// needs to obtain the denied permission. Only set when Allowed is false.
	RequiredBinding string `json:"requiredBinding,omitempty"`
}

// authzBatchRequest is the request body for POST /api/v1/authz/can-i.
type authzBatchRequest struct {
	Checks []authzCheck `json:"checks"`
}

// authzBatchResponse is the response payload for POST /api/v1/authz/can-i.
type authzBatchResponse struct {
	User    string        `json:"user"`
	Results []authzResult `json:"results"`
}

// whoamiResponse is the response payload for GET /api/v1/authz/whoami.
type whoamiResponse struct {
	User     string   `json:"user"`
	Groups   []string `json:"groups"`
	AuthMode string   `json:"authMode"`
	// IsAdmin is true when the user may add clusters and change settings.
	IsAdmin bool `json:"isAdmin"`
	// LogoutURL is where "Sign out" goes; empty when there is no sign-out.
	LogoutURL string `json:"logoutUrl,omitempty"`
	// NodeShell is true when the server allows node shells
	// (KUBEGLASS_ENABLE_NODE_SHELL). RBAC still decides who may open one.
	NodeShell bool `json:"nodeShell"`
	// PortForward is true when KubeGlass runs on the user's machine, where
	// a forwarded port is reachable from their browser.
	PortForward bool `json:"portForward"`
	// ReadOnly is true when the server refuses every change (--read-only).
	ReadOnly bool `json:"readOnly"`
}

// authzMaxChecks is the maximum number of permission checks allowed in a single
// batch request. This prevents a single request from overwhelming the API server
// with SubjectAccessReview calls.
const authzMaxChecks = 50

// authzConcurrency is the maximum number of concurrent SubjectAccessReview calls
// issued for a single batch request. This acts as a semaphore to avoid flooding
// the Kubernetes API server.
const authzConcurrency = 10

// authzCachePrefix is the key prefix used for authz results in the RBAC cache.
const authzCachePrefix = "authz:"

// POST /api/v1/authz/can-i - batch permission check

// handleCanI performs batch authorization checks using the Kubernetes
// SubjectAccessReview API and returns the results.
//
// POST /api/v1/authz/can-i
func (h *Handler) handleCanI(w http.ResponseWriter, r *http.Request) {
	// Answer for the identity the request's clients act as: the one the
	// user chose with Act As on the session's cluster, the user on another
	// cluster the request names.
	userID, groups := requestUser(r)

	// Parse and validate request body.
	var req authzBatchRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidJSON,
			"request body must be valid JSON with a \"checks\" array")
		return
	}

	if len(req.Checks) == 0 {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest,
			"\"checks\" array must contain at least one entry")
		return
	}

	if len(req.Checks) > authzMaxChecks {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest,
			fmt.Sprintf("batch size %d exceeds the maximum of %d checks", len(req.Checks), authzMaxChecks))
		return
	}

	// Validate that every check has the minimum required fields.
	for i, chk := range req.Checks {
		if chk.Verb == "" || chk.Resource == "" {
			writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest,
				fmt.Sprintf("checks[%d]: \"verb\" and \"resource\" are required", i))
			return
		}
	}

	h.logger.Debug().
		Str("user", userID).
		Int("checks", len(req.Checks)).
		Msg("Batch authz check requested")

	// Check cache - the entire batch is cached as one unit keyed by the user
	// and a hash of the checks to avoid re-evaluating identical batches during
	// rapid frontend navigation.
	// The answer depends on the cluster too: in local mode every context
	// runs as "local-user" with its own kubeconfig credentials. The
	// clients' identity tells two tokens for one user apart.
	clusterName := ""
	if c := h.kubeManager.Request(r.Context()); c != nil {
		clusterName = c.Context
	}
	cacheKey := authzCacheKey(clusterName+"\x00"+requestIdentity(r.Context())+"\x00"+userID+"\x00"+strings.Join(groups, ","), req.Checks)
	if cached, ok := rbacCacheGet[*authzBatchResponse](h, cacheKey); ok {
		h.logger.Debug().
			Str("user", userID).
			Msg("Authz batch served from cache")
		writeJSON(w, http.StatusOK, Response{Data: h.readOnlyResults(cached)})
		return
	}

	// Without request clients (handlers built for tests) there is nothing to
	// ask. In local mode the checks still run: kubeconfig credentials are
	// often limited, for example to view access or one namespace.
	if h.kubeManager.Request(r.Context()) == nil {
		resp := buildAllAllowed(userID, req.Checks)
		h.setRBACCache(cacheKey, resp)
		writeJSON(w, http.StatusOK, Response{Data: h.readOnlyResults(resp)})
		return
	}

	// Execute SubjectAccessReview calls in parallel with a bounded semaphore.
	results := make([]authzResult, len(req.Checks))
	var wg sync.WaitGroup
	sem := make(chan struct{}, authzConcurrency)

	for i, chk := range req.Checks {
		wg.Add(1)
		util.SafeGoNamed("authz-batch-sar", func() {
			defer wg.Done()
			sem <- struct{}{}        // acquire
			defer func() { <-sem }() // release

			result := h.evaluateSAR(r, userID, chk)
			results[i] = result
		})
	}
	wg.Wait()

	resp := &authzBatchResponse{
		User:    userID,
		Results: results,
	}

	// Cache the response for subsequent identical requests, unless a check
	// didn't run (the page moved on, or the API server failed): its "not
	// allowed" is no answer, and caching it would refuse the next page for
	// 30 s too.
	if r.Context().Err() == nil && !slices.ContainsFunc(results, func(res authzResult) bool { return res.EvaluationError != "" }) {
		h.setRBACCache(cacheKey, resp)
	}

	h.logger.Debug().
		Str("user", userID).
		Int("checks", len(req.Checks)).
		Msg("Batch authz check completed")

	writeJSON(w, http.StatusOK, Response{Data: h.readOnlyResults(resp)})
}

// readOnlyReason explains a check denied by read-only mode.
const readOnlyReason = "KubeGlass is in read-only mode"

// readOnlyResults denies every check that would change something when the
// server runs read-only, so the UI hides those actions as it does for
// RBAC. Only get, list and watch pass; exec and port-forward are creates.
// The cached RBAC answer is left as it is.
func (h *Handler) readOnlyResults(resp *authzBatchResponse) *authzBatchResponse {
	if !h.config.ReadOnly {
		return resp
	}
	out := &authzBatchResponse{User: resp.User, Results: make([]authzResult, len(resp.Results))}
	for i, res := range resp.Results {
		switch res.Verb {
		case "get", "list", "watch":
		default:
			res.Allowed = false
			res.Reason = readOnlyReason
			res.ReadOnly = true
			res.RequiredBinding = ""
		}
		out.Results[i] = res
	}
	return out
}

// GET /api/v1/authz/whoami - current user identity

// handleWhoAmI returns the current authenticated user's identity, group
// memberships, and the authentication mode the server is configured with.
//
// GET /api/v1/authz/whoami
func (h *Handler) handleWhoAmI(w http.ResponseWriter, r *http.Request) {
	userID, groups := getUserFromContext(r)

	// Ensure groups serializes as [] not null.
	if groups == nil {
		groups = []string{}
	}

	h.logger.Debug().
		Str("user", userID).
		Strs("groups", groups).
		Msg("WhoAmI request")

	resp := &whoamiResponse{
		User:        userID,
		Groups:      groups,
		AuthMode:    h.config.AuthMode,
		IsAdmin:     h.config.IsAdmin(userID, groups),
		LogoutURL:   h.config.LogoutURL,
		NodeShell:   h.config.EnableNodeShell && !h.config.ReadOnly,
		PortForward: !h.kubeManager.IsInCluster() && !h.config.ReadOnly,
		ReadOnly:    h.config.ReadOnly,
	}

	writeJSON(w, http.StatusOK, Response{Data: resp})
}

// identityResponse is the response payload for GET /api/v1/authz/identity.
type identityResponse struct {
	User   string   `json:"user"`
	Groups []string `json:"groups"`
}

// handleIdentity says who the session's cluster takes the request for: the
// user and groups its RBAC applies to. In local mode that is the
// kubeconfig's user, which whoami only knows as "local-user".
func (h *Handler) handleIdentity(w http.ResponseWriter, r *http.Request) {
	review, err := h.kubeManager.Request(r.Context()).Clientset.AuthenticationV1().
		SelfSubjectReviews().Create(r.Context(), &authenticationv1.SelfSubjectReview{}, metav1.CreateOptions{})
	if err != nil {
		formatResourceError(w, r, err, "selfsubjectreviews", "")
		return
	}
	groups := review.Status.UserInfo.Groups
	if groups == nil {
		groups = []string{}
	}
	writeJSON(w, http.StatusOK, Response{Data: identityResponse{User: review.Status.UserInfo.Username, Groups: groups}})
}

// handleOwnRules says what the request's identity may do in a namespace,
// from a SelfSubjectRulesReview: the API server answers it for any user,
// so the Access page has something to show a user who may not read the
// roles and bindings the access matrix is worked out from.
//
// GET /api/v1/authz/rules?namespace=
func (h *Handler) handleOwnRules(w http.ResponseWriter, r *http.Request) {
	namespace, ok := requireQueryParam(w, r, "namespace")
	if !ok {
		return
	}
	if err := validateK8sNamespace(namespace); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
		return
	}
	status, err := rbac.ReviewRules(r.Context(), h.kubeManager.Request(r.Context()).Dynamic, namespace)
	if apierrors.IsForbidden(err) {
		// Anyone signed in may create a review, so a refusal is of who the
		// request acts as: in a shared deployment, KubeGlass's own account
		// impersonates the user and their groups, which it may not be
		// allowed to do for all of them.
		writeKubeReasonError(w, r, http.StatusForbidden, ErrCodeForbidden,
			"the API server refused to review what you may do here", err.Error())
		return
	}
	if err != nil {
		formatResourceError(w, r, err, "selfsubjectrulesreviews", "")
		return
	}
	writeJSON(w, http.StatusOK, Response{Data: rbac.NewOwnAccess(namespace, status)})
}

// evaluateSAR asks the API server whether the request's identity may do
// chk. It uses a SelfSubjectAccessReview on the request's clients, which
// impersonate that identity: anyone signed in may create one, unlike a
// SubjectAccessReview.
func (h *Handler) evaluateSAR(r *http.Request, userID string, chk authzCheck) authzResult {
	ssar := &authorizationv1.SelfSubjectAccessReview{
		Spec: authorizationv1.SelfSubjectAccessReviewSpec{
			ResourceAttributes: &authorizationv1.ResourceAttributes{
				Verb:        chk.Verb,
				Resource:    chk.Resource,
				Namespace:   chk.Namespace,
				Group:       chk.Group,
				Subresource: chk.Subresource,
				Name:        chk.Name,
			},
		},
	}

	review, err := h.kubeManager.Request(r.Context()).Clientset.AuthorizationV1().
		SelfSubjectAccessReviews().
		Create(r.Context(), ssar, metav1.CreateOptions{})
	if err != nil {
		// A page that moved on cancels its checks; that is no failure.
		ev := h.logger.Error()
		if errors.Is(err, context.Canceled) || r.Context().Err() != nil {
			ev = h.logger.Debug()
		}
		ev.Err(err).
			Str("user", userID).
			Str("verb", chk.Verb).
			Str("resource", chk.Resource).
			Str("namespace", chk.Namespace).
			Msg("SelfSubjectAccessReview failed")

		return authzResult{
			Verb:            chk.Verb,
			Resource:        chk.Resource,
			Namespace:       chk.Namespace,
			Group:           chk.Group,
			Subresource:     chk.Subresource,
			Name:            chk.Name,
			Allowed:         false,
			EvaluationError: fmt.Sprintf("SelfSubjectAccessReview failed: %v", err),
		}
	}

	result := authzResult{
		Verb:            chk.Verb,
		Resource:        chk.Resource,
		Namespace:       chk.Namespace,
		Group:           chk.Group,
		Subresource:     chk.Subresource,
		Name:            chk.Name,
		Allowed:         review.Status.Allowed,
		Reason:          review.Status.Reason,
		EvaluationError: review.Status.EvaluationError,
	}

	// When permission is denied, add a human-friendly hint about what binding
	// is needed so the user (or their platform team) can remediate.
	if !result.Allowed {
		result.RequiredBinding = buildRequiredBindingHint(chk)
	}

	return result
}

// buildRequiredBindingHint generates a human-friendly message explaining what
// RoleBinding or ClusterRoleBinding the user needs to obtain the denied
// permission. This is displayed in the UI to help users self-serve or give
// their platform team precise context.
func buildRequiredBindingHint(chk authzCheck) string {
	resourceDesc := chk.Resource
	if chk.Group != "" {
		resourceDesc = chk.Resource + "." + chk.Group
	}
	if chk.Subresource != "" {
		resourceDesc += "/" + chk.Subresource
	}

	if chk.Namespace != "" {
		return fmt.Sprintf(
			"You need a RoleBinding or ClusterRoleBinding that grants the %q verb on %q in the %q namespace. "+
				"Ask your platform team to create one for your user or group.",
			chk.Verb, resourceDesc, chk.Namespace,
		)
	}

	return fmt.Sprintf(
		"You need a ClusterRoleBinding that grants the %q verb on %q at cluster scope. "+
			"Ask your platform team to create one for your user or group.",
		chk.Verb, resourceDesc,
	)
}

// buildAllAllowed returns a batch response where every check is marked as
// allowed. Used for the "local-user" fast path in dev mode.
func buildAllAllowed(userID string, checks []authzCheck) *authzBatchResponse {
	results := make([]authzResult, len(checks))
	for i, chk := range checks {
		results[i] = authzResult{
			Verb:        chk.Verb,
			Resource:    chk.Resource,
			Namespace:   chk.Namespace,
			Group:       chk.Group,
			Subresource: chk.Subresource,
			Name:        chk.Name,
			Allowed:     true,
		}
	}
	return &authzBatchResponse{
		User:    userID,
		Results: results,
	}
}

// authzCacheKey builds a deterministic cache key for a batch of authz checks
// scoped to a specific user. The checks are hashed (SHA-256, truncated) to keep
// keys short while avoiding collisions for different batch compositions.
func authzCacheKey(userID string, checks []authzCheck) string {
	raw, _ := json.Marshal(checks)
	hash := sha256.Sum256(raw)
	return fmt.Sprintf("%s%s:%x", authzCachePrefix, userID, hash[:8])
}
