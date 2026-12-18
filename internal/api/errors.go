// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Error codes - machine-readable codes used in API error responses.
//
// These constants define the canonical error codes returned in the "error"
// field of API error responses (see ErrorResponse in handlers.go). Using
// constants rather than inline strings ensures consistency across handlers
// and enables compile-time detection of typos.
//
// Error code naming convention:
//   - Lowercase snake_case (e.g., "not_found", "body_too_large").
//   - Prefix with the domain when the code is specific to a subsystem
//     (e.g., "context_not_found", "helm_error").
const (
	// ErrCodeNotFound is returned when the requested resource does not exist.
	ErrCodeNotFound = "not_found"

	// ErrCodeForbidden is returned when the caller lacks RBAC permissions.
	ErrCodeForbidden = "forbidden"

	// ErrCodeActAsForbidden is returned when the caller may not impersonate
	// the identity they chose with Act As.
	ErrCodeActAsForbidden = "act_as_forbidden"

	// ErrCodeTokenOtherCluster is returned when a session signed in with a
	// pasted token (auth mode "token") asks for another cluster: the token
	// only goes to the cluster it was checked against.
	ErrCodeTokenOtherCluster = "token_other_cluster"

	// ErrCodeUnauthorized is returned when authentication is missing or invalid.
	ErrCodeUnauthorized = "unauthorized"

	// ErrCodeConflict is returned on resource version conflicts.
	ErrCodeConflict = "conflict"

	// ErrCodeAlreadyExists is returned when creating a resource that already exists.
	ErrCodeAlreadyExists = "already_exists"

	// ErrCodeTooManyHelmOperations is returned, with a 429, when a user runs
	// as many Helm operations as one may, and with a 503 when everyone does.
	ErrCodeTooManyHelmOperations = "too_many_helm_operations"

	// ErrCodeRepoNameTaken is returned, with a 409, when a chart repository
	// is added under a name another repository's URL has.
	ErrCodeRepoNameTaken = "repo_name_taken"

	// ErrCodeBadRequest is returned for malformed or invalid input.
	ErrCodeBadRequest = "bad_request"

	// ErrCodeInternalError is returned for unexpected server-side failures.
	ErrCodeInternalError = "internal_error"

	// ErrCodeInvalidParam is returned when a query or path parameter is invalid.
	ErrCodeInvalidParam = "invalid_parameter"

	// ErrCodeMissingParam is returned when a required path parameter is absent.
	ErrCodeMissingParam = "missing_path_param"

	// ErrCodeMissingQueryParam is returned when a required query parameter is absent.
	ErrCodeMissingQueryParam = "missing_query_param"

	// ErrCodeInvalidNamespace is returned when a namespace name fails validation.
	ErrCodeInvalidNamespace = "invalid_namespace"

	// ErrCodeInvalidName is returned when a resource name fails validation.
	ErrCodeInvalidName = "invalid_name"

	// ErrCodeInvalidPathParams is returned when the group, version or resource in an /api/v1/objects path is invalid.
	ErrCodeInvalidPathParams = "invalid_path_params"

	// ErrCodeBodyTooLarge is returned when the request body exceeds the size limit.
	ErrCodeBodyTooLarge = "body_too_large"

	// ErrCodeInvalidJSON is returned when the request body is not valid JSON.
	ErrCodeInvalidJSON = "invalid_json"

	// ErrCodeReadError is returned when the request body cannot be read.
	ErrCodeReadError = "read_error"

	// ErrCodeMarshalError is returned when response serialization fails.
	ErrCodeMarshalError = "marshal_error"

	// ErrCodeAPIUnreachable is returned when the Kubernetes API server is unreachable.
	ErrCodeAPIUnreachable = "api_unreachable"

	// ErrCodeAPIUnavailable is returned, with a 502, when the Kubernetes API
	// server answered 503: it, or an API it serves for another server
	// (metrics.k8s.io), can't handle the request right now. KubeGlass's own
	// 503s carry codes of their own.
	ErrCodeAPIUnavailable = "api_unavailable"

	// ErrCodeCredentialsFailed is returned when KubeGlass couldn't get
	// credentials for a cluster: the kubeconfig's credential plugin failed.
	ErrCodeCredentialsFailed = "credentials_failed"

	// ErrCodeContextNotFound is returned when a kubeconfig context does not exist.
	ErrCodeContextNotFound = "context_not_found"

	// ErrCodeContextSwitchFailed is returned when a context switch operation fails.
	ErrCodeContextSwitchFailed = "context_switch_failed"

	// ErrCodeInvalidPropagation is returned when an invalid deletion propagation policy is specified.
	ErrCodeInvalidPropagation = "invalid_propagation"

	// ErrCodeHelmError is returned when a helm CLI command fails.
	ErrCodeHelmError = "helm_error"

	// ErrCodeInvalidInput is returned when user-supplied input fails validation.
	ErrCodeInvalidInput = "invalid_input"

	// ErrCodeInvalid is returned when the API server refused an object as
	// invalid (422); the message is the API server's, with the fields.
	ErrCodeInvalid = "invalid"

	// ErrCodeInvalidBody is returned when the request body cannot be decoded.
	ErrCodeInvalidBody = "invalid_body"

	// ErrCodeInvalidRevision is returned when a helm revision number is invalid.
	ErrCodeInvalidRevision = "invalid_revision"

	// ErrCodeInsufficientPermissions is returned when the user lacks the required RBAC permissions.
	ErrCodeInsufficientPermissions = "insufficient_permissions"

	// ErrCodeDeploymentPaused is returned for a restart or a rollback of a
	// paused Deployment, which would wait until it is resumed.
	ErrCodeDeploymentPaused = "deployment_paused"

	// ErrCodeDrainInProgress is returned when a drain is already running on the requested node.
	ErrCodeDrainInProgress = "drain_in_progress"

	// ErrCodeContextListFailed is returned when kubeconfig context enumeration fails.
	ErrCodeContextListFailed = "context_list_failed"

	// ErrCodeInvalidRequest is returned for generic invalid cross-cluster request bodies.
	ErrCodeInvalidRequest = "invalid_request"

	// ErrCodeMissingField is returned when a required field is missing from the request body.
	ErrCodeMissingField = "missing_field"

	// ErrCodeInvalidField is returned when a field has an invalid value.
	ErrCodeInvalidField = "invalid_field"

	// ErrCodeInvalidContext is returned when a cluster context cannot be resolved.
	ErrCodeInvalidContext = "invalid_context"

	// ErrCodeSourceFetchFailed is returned when fetching a resource from the source cluster fails.
	ErrCodeSourceFetchFailed = "source_fetch_failed"

	// ErrCodeTargetFetchFailed is returned when fetching a resource from the target cluster fails.
	ErrCodeTargetFetchFailed = "target_fetch_failed"

	// ErrCodeTimeout is returned when an operation exceeds its deadline.
	ErrCodeTimeout = "timeout"

	// ErrCodeAnswerTooLarge is one namespace's answer in a per-namespace
	// request that is too large to send with the others'.
	ErrCodeAnswerTooLarge = "answer_too_large"
	// ErrCodeRequestTimeout is returned, with a 503, when an API request
	// runs past KubeGlass's own deadline for its route.
	ErrCodeRequestTimeout = "request_timeout"

	// ErrCodeClientClosed goes with a 499 for a request whose client went
	// away before the answer, as a browser does on a reload. Nobody gets it;
	// it is in the log at debug.
	ErrCodeClientClosed = "client_closed"

	// ErrCodeMethodNotAllowed is returned when the requested operation is not
	// supported for the resource (e.g. listing a create-only resource like TokenReview).
	ErrCodeMethodNotAllowed = "method_not_allowed"

	// ErrCodeDependencyUnavailable is returned when an external dependency (e.g. AlertManager) is not configured or reachable.
	ErrCodeDependencyUnavailable = "dependency_unavailable"

	// ErrCodePodSecurityRefused is returned when the namespace's Pod
	// Security level (pod-security.kubernetes.io/enforce) refused a change.
	ErrCodePodSecurityRefused = "pod_security_refused"

	// ErrCodeAdmissionRefused is returned when a ValidatingAdmissionPolicy
	// or an admission webhook (Kyverno, Gatekeeper) refused a change.
	ErrCodeAdmissionRefused = "admission_refused"
)

// ValidationError - input validation failure.

// ValidationError represents a request validation failure for a specific field.
// It is returned by handlers and helpers that validate query parameters or body
// fields, and callers should map it to HTTP 400 Bad Request.
type ValidationError struct {
	Field string

	// Message is a human-readable description of the validation failure.
	Message string
}

func (e *ValidationError) Error() string {
	return e.Message
}
