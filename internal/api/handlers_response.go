// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"runtime"
	"strings"
	"sync/atomic"

	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/middleware"
)

// productionMode controls whether error responses include source file locations.
// In production, source information is withheld to avoid leaking internal code
// structure. Set via SetProductionMode during server initialization, which
// can happen while another server in the process writes errors.
var productionMode atomic.Bool

// SetProductionMode enables production error handling. When enabled, API error
// responses omit the source file:line field to avoid exposing internal code paths.
func SetProductionMode(enabled bool) {
	productionMode.Store(enabled)
}

// Response helpers - standardize JSON output across all handlers.

// Response is the envelope for all successful API responses.
// Using a consistent envelope makes the frontend parsing logic simpler and
// allows us to add metadata (pagination, timing, etc.) without breaking clients.
type Response struct {
	// Data holds the actual response payload (a resource, a list, etc.).
	Data any `json:"data"`

	// Meta holds optional metadata such as pagination information.
	Meta *ResponseMeta `json:"meta,omitempty"`
}

// ResponseMeta contains optional metadata attached to API responses.
type ResponseMeta struct {
	// Total is the total number of items (if known). -1 indicates unknown.
	Total int `json:"total,omitempty"`

	// Continue is the Kubernetes continue token for fetching the next page.
	// Empty string means there are no more pages.
	Continue string `json:"continue,omitempty"`

	// RemainingItemCount is the number of items remaining after this page,
	// as reported by the Kubernetes API. May be nil (not all resources support it).
	RemainingItemCount *int64 `json:"remainingItemCount,omitempty"`
}

// ErrorResponse is the envelope for all error responses.
// This is the JSON shape sent to HTTP clients - distinct from the Error
// type in errors.go which implements the Go error interface.
//
// The response includes traceability fields (RequestID, Source) that users
// can include in GitHub issues for quick identification of the failing code.
type ErrorResponse struct {
	// Error is a machine-readable error code (e.g. "not_found", "forbidden").
	Error string `json:"error"`

	// Message is a human-readable description of the error.
	Message string `json:"message"`

	// RequestID is echoed back so the user can reference it in bug reports.
	RequestID string `json:"requestId,omitempty"`

	// Source identifies the code location that emitted this error, formatted
	// as "package/file.go:line" (e.g. "api/helm_handlers.go:142"). This
	// allows developers to jump directly to the failing code when a user
	// files a GitHub issue.
	Source string `json:"source,omitempty"`

	// Detail holds additional technical context about the error that may
	// help with diagnosis - for example, which API call failed or which
	// validation rule was violated. Distinct from Message which is always
	// user-friendly.
	Detail string `json:"detail,omitempty"`

	// Address is the local address an error is about, for a client that
	// words it itself: where another program holds a port forward's local
	// port.
	Address string `json:"address,omitempty"`
}

// writeJSON serializes data as JSON and writes it to the response with the given
// HTTP status code. It sets the Content-Type header to application/json.
//
// If JSON marshaling fails (which is extremely rare for well-typed structs), it
// falls back to a plain-text 500 error. We log the original error for debugging.
func writeJSON(w http.ResponseWriter, status int, data any) {
	// Marshal first, so headers are not sent if marshaling fails.
	body, err := json.Marshal(data)
	if err != nil {
		log.Error().Err(err).Msg("Failed to marshal JSON response")
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"internal_error"}`))
		return
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	if _, writeErr := w.Write(body); writeErr != nil {
		log.Debug().Err(writeErr).Int("status", status).Msg("failed to write JSON response body")
	}
}

// ensureSlice returns s unchanged when it is non-nil, or an empty, non-nil
// slice of the same type when s is nil. This prevents json.Marshal from
// encoding a nil slice as JSON "null" - callers get "[]" instead.
//
// The Go JSON encoder encodes nil slices as "null" and non-nil empty slices
// as "[]". The frontend expects arrays for list endpoints, even when empty.
// Without this helper, a namespace with zero pods returns {"data": null}.
func ensureSlice[T any](s []T) []T {
	if s == nil {
		return make([]T, 0)
	}
	return s
}

// writeError sends a structured error response with the appropriate HTTP status code.
//
// The function also logs the error at the appropriate level.
func writeError(w http.ResponseWriter, r *http.Request, status int, errCode, message string) {
	writeErrorAt(w, r, status, errCode, message, "", 3, false)
}

// writeDetailedError sends a structured error response with source location
// and optional technical detail. The source location is automatically captured
// from the caller's stack frame so that error reports link directly to the
// originating line of code.
//
// The detail parameter provides additional technical context for debugging.
// Pass an empty string to omit it. The detail is included in both the JSON
// response (for the frontend) and the structured log (for server-side triage).
func writeDetailedError(w http.ResponseWriter, r *http.Request, status int, errCode, message, detail string) {
	writeErrorAt(w, r, status, errCode, message, detail, 3, false)
}

// writeKubeReasonError is writeDetailedError for a detail the user acts
// on: the Kubernetes API server's reason for refusing a request ("cannot
// unmarshal string into ... spec.replicas of type int32") or where a YAML
// stops parsing. kubectl shows the same words, so production mode keeps
// them; only the source location is withheld.
func writeKubeReasonError(w http.ResponseWriter, r *http.Request, status int, errCode, message, reason string) {
	writeErrorAt(w, r, status, errCode, message, reason, 3, true)
}

// writeErrorAt is the internal implementation that renders an error response
// with source location captured at the given runtime.Caller skip depth.
func writeErrorAt(w http.ResponseWriter, r *http.Request, status int, errCode, message, detail string, callerSkip int, keepDetail bool, with ...func(*ErrorResponse)) {
	// Extract the request ID from context for correlation.
	requestID := middleware.GetRequestID(r.Context())

	// A URL in an error can carry a user and password, as a chart
	// repository's does: neither the log nor the answer gets them.
	message, detail = withoutCredentials(message), withoutCredentials(detail)

	// Capture the source location of the actual caller.
	source := callerSource(callerSkip)

	// Log at appropriate severity based on status code.
	// Always include source in logs regardless of production mode. A
	// request whose client went away is no error of KubeGlass's, whatever
	// failed with it: 499, at debug.
	if clientGone(r) {
		status = statusClientClosedRequest
	}
	event := log.Warn()
	switch {
	case status == statusClientClosedRequest:
		event = log.Debug()
	case status >= 500:
		event = log.Error()
	}
	logEvent := event.
		Int("status", status).
		Str("error_code", errCode).
		Str("message", message).
		Str("source", source).
		Str("request_id", requestID).
		Str("path", r.URL.Path)
	if detail != "" {
		logEvent = logEvent.Str("detail", detail)
	}
	logEvent.Msg("API error response")

	// In production, strip source and detail from the client response to
	// avoid leaking internal code paths and implementation details.
	clientSource := source
	clientDetail := detail
	if productionMode.Load() {
		clientSource = ""
		if !keepDetail {
			clientDetail = ""
		}
	}

	apiErr := ErrorResponse{
		Error:     errCode,
		Message:   message,
		RequestID: requestID,
		Source:    clientSource,
		Detail:    clientDetail,
	}
	for _, set := range with {
		set(&apiErr)
	}

	writeJSON(w, status, apiErr)
}

// callerSource returns the source file and line of the function that called
// the caller of callerSource, formatted as "package/file.go:line". The skip
// parameter controls how many stack frames to ascend (1 = callerSource's
// caller, 2 = that caller's caller, etc.).
//
// The path is trimmed to the last two segments (package + file) so that the
// output is stable across different build environments and CI systems.
func callerSource(skip int) string {
	_, file, line, ok := runtime.Caller(skip)
	if !ok {
		return "unknown"
	}

	// Trim to the last two path segments: "internal/api/handlers.go" -> "api/handlers.go".
	// This keeps the output stable regardless of GOPATH or module cache location.
	if idx := strings.LastIndex(file, "/internal/"); idx >= 0 {
		file = file[idx+len("/internal/"):]
	} else if idx = strings.LastIndex(file, "/"); idx >= 0 {
		// Fallback: at least strip the absolute prefix.
		if prev := strings.LastIndex(file[:idx], "/"); prev >= 0 {
			file = file[prev+1:]
		}
	}

	return fmt.Sprintf("%s:%d", file, line)
}
