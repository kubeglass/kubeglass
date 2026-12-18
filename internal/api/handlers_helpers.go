// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/rs/zerolog/log"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/kubeglass/kubeglass/internal/auth"
	"github.com/kubeglass/kubeglass/internal/metrics"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Pagination helpers - Kubernetes-native continue-token pagination.

// PaginationParams holds parsed pagination parameters from the request query string.
//
// This is fundamentally different from offset/limit pagination because Kubernetes
// resources are stored in etcd which does not support efficient offset queries.
type PaginationParams struct {
	// Limit is the maximum number of items to return. 0 returns the whole list.
	Limit int64

	// Continue is the opaque continuation token from a previous response.
	// Empty string means "start from the beginning".
	Continue string
}

// parsePagination extracts pagination parameters from the request query string.
// Without a limit the whole list is returned: the UI shows complete tables and
// counts, and API clients that want pages pass limit and continue.
func (h *Handler) parsePagination(r *http.Request) PaginationParams {
	var params PaginationParams
	if limitStr := r.URL.Query().Get("limit"); limitStr != "" {
		if parsed, err := strconv.ParseInt(limitStr, 10, 64); err == nil && parsed > 0 {
			params.Limit = parsed
		}
	}
	params.Continue = r.URL.Query().Get("continue")
	return params
}

// Audit / impersonation helpers.

// auditLog is a convenience method that logs a simple audit event for
// handler-level operations, such as creating a silence.
// It extracts the user identity from the request context and emits
// a structured log line.
func (h *Handler) auditLog(r *http.Request, verb, kind, namespace, name, outcome string) {
	userID, _ := getUserFromContext(r)
	h.logger.Info().
		Str("audit", "handler").
		Str("user", userID).
		Str("verb", verb).
		Str("kind", kind).
		Str("namespace", namespace).
		Str("name", name).
		Str("outcome", outcome).
		Msg("audit event")
}

// actorName names who makes a change, for the records other systems keep
// of it: an Argo CD operation's initiatedBy, an Alertmanager silence's
// createdBy. It is the signed-in user, "kubeglass" in local mode where
// nobody signs in, followed by " as " and the identity they act as when
// the request's clients act as it: Act As is the session's cluster's, and
// a change on another cluster is the user's own.
func actorName(r *http.Request) string {
	user := middleware.GetUserID(r.Context())
	if user == "" || user == auth.LocalUser {
		user = "kubeglass"
	}
	if asUser, _ := appliedActAs(r.Context()); asUser != "" {
		user += " as " + asUser
	}
	return user
}

// getUserFromContext extracts the authenticated user's identity from the request
// context. This is used by handlers that need to perform Kubernetes API calls on
// behalf of the user (via impersonation).
//
// Returns (userID, groups). If no user is set (e.g., in local auth mode), returns
// ("local-user", nil).
func getUserFromContext(r *http.Request) (string, []string) {
	userID := middleware.GetUserID(r.Context())
	groups := middleware.GetUserGroups(r.Context())

	if userID == "" {
		userID = "local-user"
	}

	return userID, groups
}

// Request parameter extraction & validation.

// queryParam is a convenience wrapper for extracting a query parameter with a default value.
func queryParam(r *http.Request, name, defaultValue string) string {
	val := r.URL.Query().Get(name)
	if val == "" {
		return defaultValue
	}
	return val
}

// requirePathVar extracts a required path variable from the request. If the
// variable is empty, it writes a 400 Bad Request response and returns ("", false).
// Callers should return immediately when ok is false.
func requirePathVar(w http.ResponseWriter, r *http.Request, name string) (string, bool) {
	val := r.PathValue(name)
	if val == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingParam,
			fmt.Sprintf("path parameter %q is required", name))
		return "", false
	}
	return val, true
}

// requireQueryParam extracts a required query parameter from the request. If the
// parameter is empty or absent, it writes a 400 Bad Request response and returns
// ("", false). Callers should return immediately when ok is false.
//
// This is the query-parameter counterpart of requirePathVar and provides a
// consistent pattern for mandatory parameter extraction across all handlers.
func requireQueryParam(w http.ResponseWriter, r *http.Request, name string) (string, bool) {
	val := r.URL.Query().Get(name)
	if val == "" {
		writeError(w, r, http.StatusBadRequest, ErrCodeMissingQueryParam,
			fmt.Sprintf("query parameter %q is required", name))
		return "", false
	}
	return val, true
}

// validatePropagationPolicy checks that a deletion propagation policy string is
// one of the valid Kubernetes values (Orphan, Background, Foreground). Returns
// the policy pointer and true on success. If the value is invalid, it writes a
// 400 error response and returns (nil, false). An empty input returns (nil, true).
func validatePropagationPolicy(w http.ResponseWriter, r *http.Request, prop string) (*metav1.DeletionPropagation, bool) {
	if prop == "" {
		return nil, true
	}
	switch prop {
	case "Orphan", "Background", "Foreground":
		policy := metav1.DeletionPropagation(prop)
		return &policy, true
	default:
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidPropagation,
			fmt.Sprintf("propagation must be one of Orphan, Background, Foreground; got %q", prop))
		return nil, false
	}
}

// requireValidID extracts a path variable and validates it as a safe identifier
// (alphanumeric with hyphens, underscores, dots; max 256 chars). Writes a 400
// error and returns ("", false) if validation fails.
func requireValidID(w http.ResponseWriter, r *http.Request, name string) (string, bool) {
	val, ok := requirePathVar(w, r, name)
	if !ok {
		return "", false
	}
	if err := util.ValidateID(val, name); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, err.Error())
		return "", false
	}
	return val, true
}

// Kubernetes error formatting.

// statusClientClosedRequest is nginx's 499: the client went away before
// the answer.
const statusClientClosedRequest = 499

// clientGone reports whether the request's client went away: its context
// was canceled, as the server does when the connection closes.
func clientGone(r *http.Request) bool {
	return errors.Is(r.Context().Err(), context.Canceled)
}

// formatResourceError converts a Kubernetes API error into an appropriate HTTP error response.
// It uses typed apierrors checks first (reliable), then falls back to string matching for
// non-standard errors (e.g., network-level failures).
func formatResourceError(w http.ResponseWriter, r *http.Request, err error, resource, name string) {
	// The browser went away (a reload, a page left): whatever err is,
	// nobody waits for the answer, and it isn't the cluster's error.
	if clientGone(r) {
		writeError(w, r, statusClientClosedRequest, ErrCodeClientClosed, fmt.Sprintf("the request for %s was canceled", resource))
		return
	}
	// Record the error type in Prometheus for observability.
	errorType := classifyK8sError(err)
	metrics.K8sAPIErrorsTotal.WithLabelValues(resource, errorType).Inc()

	// Use typed Kubernetes API error checks first - these are reliable and
	// don't depend on error message wording which can change between versions.
	if refusal, ok := admissionRefusalOf(err); ok {
		// Not RBAC: the user may make the change, the namespace's policy
		// refuses what it asks for. Its words say what to change.
		status, code := http.StatusForbidden, ErrCodeAdmissionRefused
		if se := (&apierrors.StatusError{}); errors.As(err, &se) && se.Status().Code >= 400 && se.Status().Code < 500 {
			status = int(se.Status().Code)
		}
		if refusal.podSecurity {
			code = ErrCodePodSecurityRefused
		}
		msg := fmt.Sprintf("%s refused this change to %s %q", refusal.policy, resource, name)
		if refusal.reason != "" {
			msg += ": " + refusal.reason
		}
		writeDetailedError(w, r, status, code, msg, err.Error())
		return
	}
	switch {
	case apierrors.IsNotFound(err):
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound,
			fmt.Sprintf("%s %q not found", resource, name))
	case apierrors.IsForbidden(err):
		msg := fmt.Sprintf("your Kubernetes permissions do not allow access to %s %q", resource, name)
		if name == "" {
			msg = fmt.Sprintf("your Kubernetes permissions do not allow listing %s here", resource)
		}
		// The API server's message names the verb, resource and namespace.
		writeKubeReasonError(w, r, http.StatusForbidden, ErrCodeForbidden, msg, err.Error())
	case apierrors.IsUnauthorized(err):
		writeError(w, r, http.StatusUnauthorized, ErrCodeUnauthorized,
			"authentication required")
	case apierrors.IsInvalid(err):
		// The API server's words name the fields and why: "data: Forbidden:
		// field is immutable when `immutable` is set".
		writeError(w, r, http.StatusUnprocessableEntity, ErrCodeInvalid, err.Error())
	case apierrors.IsConflict(err):
		writeError(w, r, http.StatusConflict, ErrCodeConflict,
			fmt.Sprintf("resource version conflict for %s %q - retry with the latest version", resource, name))
	case apierrors.IsAlreadyExists(err):
		writeError(w, r, http.StatusConflict, ErrCodeAlreadyExists,
			fmt.Sprintf("%s %q already exists", resource, name))
	case apierrors.IsTimeout(err):
		writeError(w, r, http.StatusGatewayTimeout, ErrCodeTimeout,
			fmt.Sprintf("request for %s %q timed out", resource, name))
	case apierrors.IsTooManyRequests(err):
		writeError(w, r, http.StatusTooManyRequests, ErrCodeBadRequest,
			"too many requests - the Kubernetes API server is throttling")
	case apierrors.IsServiceUnavailable(err):
		writeError(w, r, http.StatusBadGateway, ErrCodeAPIUnavailable,
			"Kubernetes API server is temporarily unavailable")
	case apierrors.IsGone(err), apierrors.IsResourceExpired(err):
		writeError(w, r, http.StatusGone, ErrCodeNotFound,
			fmt.Sprintf("%s %q is gone - the resource version is too old", resource, name))
	case apierrors.IsMethodNotSupported(err):
		writeError(w, r, http.StatusMethodNotAllowed, ErrCodeMethodNotAllowed,
			fmt.Sprintf("the requested operation is not supported for %s (this resource may only support create)", resource))
	default:
		// Check for network-level errors that aren't wrapped in apierrors.
		errMsg := err.Error()
		if _, ok := credentialsFailed(err); ok {
			writeNoAnswer(w, r, err)
			return
		}
		if isNetworkError(err) {
			writeDetailedError(w, r, http.StatusBadGateway, ErrCodeAPIUnreachable,
				"Kubernetes API server is unreachable",
				fmt.Sprintf("network error for %s %q: %s", resource, name, errMsg))
			return
		}

		// Fallback: check the HTTP status code from a StatusError directly.
		// Some API server responses (e.g. go-restful's 405 for create-only
		// resources like TokenReview) may not set the Reason field correctly,
		// causing the typed apierrors.Is* checks above to miss them.
		se := &apierrors.StatusError{}
		if errors.As(err, &se) {
			code := int(se.Status().Code)
			if code == http.StatusMethodNotAllowed {
				writeError(w, r, http.StatusMethodNotAllowed, ErrCodeMethodNotAllowed,
					fmt.Sprintf("the requested operation is not supported for %s (this resource may only support create)", resource))
				return
			}
			if code == http.StatusBadRequest {
				// The API server's words say what is wrong: "cannot
				// unmarshal string into ... spec.replicas of type int32".
				writeKubeReasonError(w, r, http.StatusBadRequest, ErrCodeBadRequest,
					fmt.Sprintf("bad request for %s %q", resource, name),
					se.Status().Message)
				return
			}
		}

		// Also catch "method not allowed" in error messages for cases where the
		// error is not a StatusError (e.g. wrapped errors from middleware).
		if util.ContainsIgnoreCase(errMsg, "method not allowed") || util.ContainsIgnoreCase(errMsg, "does not support") {
			writeError(w, r, http.StatusMethodNotAllowed, ErrCodeMethodNotAllowed,
				fmt.Sprintf("the requested operation is not supported for %s", resource))
			return
		}

		// Log the full error for debugging but send a sanitized message to the client.
		// Raw Kubernetes API errors may contain internal IPs, paths, or other
		// infrastructure details that should not be exposed.
		log.Error().
			Err(err).
			Str("resource", resource).
			Str("name", name).
			Str("path", r.URL.Path).
			Msg("Unhandled resource error")
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError,
			fmt.Sprintf("failed to process %s %q", resource, name),
			fmt.Sprintf("unhandled error type: %T", err))
	}
}

// credentialsFailed reports a request that never went out because
// client-go couldn't get credentials for it: the kubeconfig's credential
// plugin (aws, gke-gcloud-auth-plugin, kubelogin) failed, as it does when
// its login expired. It returns what the failure said. A plugin that
// printed nothing makes client-go say it "returned version
// client.authentication.k8s.io/__internal"; that is said plainly.
func credentialsFailed(err error) (string, bool) {
	if err == nil {
		return "", false
	}
	_, why, ok := strings.Cut(err.Error(), "getting credentials: ")
	if ok && strings.Contains(why, "plugin returned version client.authentication.k8s.io/__internal") {
		why = "it printed no credentials"
	}
	return why, ok
}

// writeNoAnswer answers a request the cluster gave no answer to: its API
// server didn't answer, or KubeGlass couldn't get the credentials to ask.
func writeNoAnswer(w http.ResponseWriter, r *http.Request, err error) {
	if why, ok := credentialsFailed(err); ok {
		writeError(w, r, http.StatusBadGateway, ErrCodeCredentialsFailed,
			"KubeGlass couldn't get credentials for the cluster from the kubeconfig's credential plugin: "+why)
		return
	}
	writeError(w, r, http.StatusBadGateway, ErrCodeAPIUnreachable, "the cluster's API server didn't answer")
}

// isNetworkError reports whether err means the API server could not be
// reached at all: DNS failures, refused or timed-out connections, TLS
// handshake failures. client-go returns these as *url.Error.
func isNetworkError(err error) bool {
	var urlErr *url.Error
	var netErr net.Error
	if errors.As(err, &urlErr) || errors.As(err, &netErr) {
		return true
	}
	msg := err.Error()
	return util.ContainsIgnoreCase(msg, "connection refused") || util.ContainsIgnoreCase(msg, "no route to host")
}

// admissionRefusal is who refused a change at admission, and why in its
// own words.
type admissionRefusal struct {
	// policy names it: Pod Security "restricted:latest", admission webhook
	// "validate.kyverno.svc-fail" or ValidatingAdmissionPolicy 'no-root'.
	policy string
	reason string
	// podSecurity is true for the namespace's Pod Security level.
	podSecurity bool
}

// admissionRefusalOf reads an API server error that says the namespace's
// Pod Security level, a ValidatingAdmissionPolicy or an admission webhook
// refused the change. Webhooks such as Kyverno write several lines; the
// reason is one.
func admissionRefusalOf(err error) (admissionRefusal, bool) {
	if err == nil || !apierrors.IsForbidden(err) && !apierrors.IsInvalid(err) && !apierrors.IsBadRequest(err) {
		return admissionRefusal{}, false
	}
	msg := err.Error()
	oneLine := func(s string) string { return strings.Join(strings.Fields(s), " ") }
	// pods "app" is forbidden: violates PodSecurity "restricted:latest": allowPrivilegeEscalation != false (...), ...
	if _, rest, ok := strings.Cut(msg, `violates PodSecurity "`); ok {
		if level, reason, ok := strings.Cut(rest, `": `); ok {
			return admissionRefusal{policy: fmt.Sprintf("Pod Security %q", level), reason: oneLine(reason), podSecurity: true}, true
		}
	}
	// admission webhook "validate.kyverno.svc-fail" denied the request: ...
	if i := strings.Index(msg, `admission webhook "`); i >= 0 {
		if who, reason, ok := strings.Cut(msg[i:], " denied the request"); ok {
			if reason == " without explanation" {
				reason = ""
			}
			return admissionRefusal{policy: who, reason: oneLine(strings.TrimPrefix(reason, ":"))}, true
		}
	}
	// ValidatingAdmissionPolicy 'no-root' with binding 'b' denied request: ...
	if i := strings.Index(msg, "ValidatingAdmissionPolicy '"); i >= 0 {
		if who, reason, ok := strings.Cut(msg[i:], " denied request"); ok {
			who, _, _ = strings.Cut(who, " with binding ")
			return admissionRefusal{policy: who, reason: oneLine(strings.TrimPrefix(reason, ":"))}, true
		}
	}
	return admissionRefusal{}, false
}

// classifyK8sError returns a short label for the Kubernetes API error type,
// suitable for use as a Prometheus label value.
func classifyK8sError(err error) string {
	switch {
	case apierrors.IsNotFound(err):
		return "not_found"
	case apierrors.IsForbidden(err):
		return "forbidden"
	case apierrors.IsUnauthorized(err):
		return "unauthorized"
	case apierrors.IsConflict(err):
		return "conflict"
	case apierrors.IsAlreadyExists(err):
		return "already_exists"
	case apierrors.IsTimeout(err):
		return "timeout"
	case apierrors.IsTooManyRequests(err):
		return "throttled"
	case apierrors.IsServiceUnavailable(err):
		return "unavailable"
	case apierrors.IsGone(err), apierrors.IsResourceExpired(err):
		return "gone"
	default:
		return "unknown"
	}
}
