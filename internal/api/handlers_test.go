// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/validation/field"
)

// classifyK8sError

func TestClassifyK8sError(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		err  error
		want string
	}{
		{"not found", apierrors.NewNotFound(schema.GroupResource{Resource: "pods"}, "foo"), "not_found"},
		{"forbidden", apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "foo", errors.New("no perms")), "forbidden"},
		{"unauthorized", apierrors.NewUnauthorized("bad token"), "unauthorized"},
		{"conflict", apierrors.NewConflict(schema.GroupResource{Resource: "pods"}, "foo", errors.New("version mismatch")), "conflict"},
		{"already exists", apierrors.NewAlreadyExists(schema.GroupResource{Resource: "pods"}, "foo"), "already_exists"},
		{"timeout", apierrors.NewTimeoutError("timed out", 30), "timeout"},
		{"too many requests", apierrors.NewTooManyRequests("slow down", 5), "throttled"},
		{"service unavailable", apierrors.NewServiceUnavailable("maintenance"), "unavailable"},
		{"gone", apierrors.NewResourceExpired("resource expired"), "gone"},
		{"unknown error", errors.New("something unexpected"), "unknown"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := classifyK8sError(tt.err)
			if got != tt.want {
				t.Errorf("classifyK8sError(%v) = %q, want %q", tt.err, got, tt.want)
			}
		})
	}
}

// formatResourceError - verify HTTP status codes and response structure

func TestFormatResourceError(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name       string
		err        error
		resource   string
		resName    string
		wantStatus int
		wantCode   string
	}{
		{
			name:       "not found",
			err:        apierrors.NewNotFound(schema.GroupResource{Resource: "pods"}, "my-pod"),
			resource:   "pod",
			resName:    "my-pod",
			wantStatus: http.StatusNotFound,
			wantCode:   ErrCodeNotFound,
		},
		{
			name:       "forbidden",
			err:        apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, "db-cred", errors.New("RBAC")),
			resource:   "secret",
			resName:    "db-cred",
			wantStatus: http.StatusForbidden,
			wantCode:   ErrCodeForbidden,
		},
		{
			// What client-go returns when the API server's name does not resolve.
			name: "DNS failure",
			err: &url.Error{Op: "Get", URL: "https://mk:6443/api/v1/namespaces", Err: &net.OpError{
				Op: "dial", Net: "tcp", Err: &net.DNSError{Err: "no such host", Name: "mk", IsNotFound: true},
			}},
			resource:   "namespaces",
			wantStatus: http.StatusBadGateway,
			wantCode:   ErrCodeAPIUnreachable,
		},
		{
			name:       "unauthorized",
			err:        apierrors.NewUnauthorized("expired token"),
			resource:   "deployment",
			resName:    "web",
			wantStatus: http.StatusUnauthorized,
			wantCode:   ErrCodeUnauthorized,
		},
		{
			name:       "conflict",
			err:        apierrors.NewConflict(schema.GroupResource{Resource: "configmaps"}, "cfg", errors.New("rv")),
			resource:   "configmap",
			resName:    "cfg",
			wantStatus: http.StatusConflict,
			wantCode:   ErrCodeConflict,
		},
		{
			name:       "already exists",
			err:        apierrors.NewAlreadyExists(schema.GroupResource{Resource: "namespaces"}, "default"),
			resource:   "namespace",
			resName:    "default",
			wantStatus: http.StatusConflict,
			wantCode:   ErrCodeAlreadyExists,
		},
		{
			name:       "timeout",
			err:        apierrors.NewTimeoutError("deadline", 30),
			resource:   "pod",
			resName:    "slow",
			wantStatus: http.StatusGatewayTimeout,
			wantCode:   ErrCodeTimeout,
		},
		{
			// It answered: unlike no answer, it says it can't handle the request now.
			name:       "service unavailable",
			err:        apierrors.NewServiceUnavailable("the server is currently unable to handle the request"),
			resource:   "pods",
			wantStatus: http.StatusBadGateway,
			wantCode:   ErrCodeAPIUnavailable,
		},
		{
			name:       "unknown falls to 500",
			err:        errors.New("something broke"),
			resource:   "service",
			resName:    "svc",
			wantStatus: http.StatusInternalServerError,
			wantCode:   ErrCodeInternalError,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			w := httptest.NewRecorder()
			r := httptest.NewRequest(http.MethodGet, "/api/v1/test", nil)

			formatResourceError(w, r, tt.err, tt.resource, tt.resName)

			if w.Code != tt.wantStatus {
				t.Errorf("status = %d, want %d", w.Code, tt.wantStatus)
			}

			var body map[string]interface{}
			if err := json.NewDecoder(w.Body).Decode(&body); err != nil {
				t.Fatalf("failed to decode response body: %v", err)
			}

			if code, ok := body["error"].(string); !ok || code != tt.wantCode {
				t.Errorf("error code = %v, want %q", body["error"], tt.wantCode)
			}
		})
	}
}

// An object the API server refuses as invalid answers 422 with the API
// server's words, which name the fields: an immutable ConfigMap's data, a
// TLS Secret without its key.
func TestFormatResourceError_InvalidSaysWhichFields(t *testing.T) {
	t.Parallel()
	immutable := field.ErrorList{field.Forbidden(field.NewPath("data"), "field is immutable when `immutable` is set")}
	noKey := field.ErrorList{field.Required(field.NewPath("data").Key("tls.key"), "")}
	for _, tc := range []struct {
		err  error
		want string
	}{
		{apierrors.NewInvalid(schema.GroupKind{Kind: "ConfigMap"}, "frozen", immutable), "ConfigMap \"frozen\" is invalid: data: Forbidden: field is immutable when `immutable` is set"},
		{apierrors.NewInvalid(schema.GroupKind{Kind: "Secret"}, "web-tls", noKey), "Secret \"web-tls\" is invalid: data[tls.key]: Required value"},
	} {
		w := httptest.NewRecorder()
		formatResourceError(w, httptest.NewRequest(http.MethodPut, "/api/v1/test", nil), tc.err, "configmaps", "frozen")
		var body struct{ Error, Message string }
		if err := json.NewDecoder(w.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if w.Code != http.StatusUnprocessableEntity || body.Error != ErrCodeInvalid || body.Message != tc.want {
			t.Errorf("%d %+v, want 422 saying %q", w.Code, body, tc.want)
		}
	}
}

// writeJSON benchmarks

// BenchmarkWriteJSON measures the hot-path JSON response serialization that
// runs for every API response.
func BenchmarkWriteJSON(b *testing.B) {
	data := map[string]any{
		"data": map[string]any{
			"name":      "nginx-deployment",
			"namespace": "default",
			"replicas":  3,
		},
	}
	b.ResetTimer()
	for range b.N {
		w := httptest.NewRecorder()
		writeJSON(w, http.StatusOK, data)
	}
}

// BenchmarkWriteJSON_LargePayload measures serialization of a larger response
// typical of list endpoints.
func BenchmarkWriteJSON_LargePayload(b *testing.B) {
	items := make([]map[string]any, 100)
	for i := range items {
		items[i] = map[string]any{
			"name":      "pod-" + string(rune('a'+i%26)),
			"namespace": "default",
			"status":    "Running",
			"labels":    map[string]string{"app": "test", "version": "v1"},
		}
	}
	data := map[string]any{"data": items}
	b.ResetTimer()
	for range b.N {
		w := httptest.NewRecorder()
		writeJSON(w, http.StatusOK, data)
	}
}
