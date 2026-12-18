// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"bytes"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"testing"
)

// update is a flag that, when set, regenerates the golden files instead of
// comparing against them. Usage: go test -run TestGolden -update
var update = flag.Bool("update", false, "update golden files")

// goldenTest compares the JSON encoding of v against the named golden file.
// If -update is set, the file is overwritten with the current output.
func goldenTest(t *testing.T, name string, v any) {
	t.Helper()

	got, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatalf("json.MarshalIndent: %v", err)
	}
	got = append(got, '\n') // trailing newline for clean diffs

	path := filepath.Join("testdata", name+".golden")

	if *update {
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatalf("write golden file: %v", err)
		}
		t.Logf("updated %s", path)
		return
	}

	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read golden file %s: %v (run with -update to create)", path, err)
	}

	if !bytes.Equal(got, want) {
		t.Errorf("golden file mismatch: %s\n\ngot:\n%s\nwant:\n%s", path, got, want)
	}
}

// TestGolden_SuccessResponse verifies the JSON envelope for a successful
// response with a data payload.
func TestGolden_SuccessResponse(t *testing.T) {
	t.Parallel()
	resp := Response{
		Data: map[string]string{"name": "test-pod", "namespace": "default"},
	}
	goldenTest(t, "success_response", resp)
}

// TestGolden_SuccessResponseWithMeta verifies the JSON envelope with
// pagination metadata.
func TestGolden_SuccessResponseWithMeta(t *testing.T) {
	t.Parallel()
	remaining := int64(42)
	resp := Response{
		Data: []map[string]string{
			{"name": "pod-1", "namespace": "default"},
			{"name": "pod-2", "namespace": "kube-system"},
		},
		Meta: &ResponseMeta{
			Total:              2,
			Continue:           "eyJ2Ij...",
			RemainingItemCount: &remaining,
		},
	}
	goldenTest(t, "success_response_with_meta", resp)
}

// TestGolden_EmptyListResponse verifies that an empty list returns []
// (not null) when using ensureSlice.
func TestGolden_EmptyListResponse(t *testing.T) {
	t.Parallel()
	resp := Response{
		Data: ensureSlice[map[string]string](nil),
	}
	goldenTest(t, "empty_list_response", resp)
}

// TestGolden_ErrorNotFound verifies the 404 error envelope shape.
func TestGolden_ErrorNotFound(t *testing.T) {
	t.Parallel()
	resp := ErrorResponse{
		Error:     ErrCodeNotFound,
		Message:   "pod \"missing-pod\" not found in namespace \"default\"",
		RequestID: "req-abc-123",
		Source:    "api/handlers.go:42",
	}
	goldenTest(t, "error_not_found", resp)
}

// TestGolden_ErrorForbidden verifies the 403 error envelope shape.
func TestGolden_ErrorForbidden(t *testing.T) {
	t.Parallel()
	resp := ErrorResponse{
		Error:     ErrCodeForbidden,
		Message:   "RBAC: user \"viewer\" cannot delete pods in namespace \"production\"",
		RequestID: "req-def-456",
	}
	goldenTest(t, "error_forbidden", resp)
}

// TestGolden_ErrorBadRequest verifies the 400 error envelope shape.
func TestGolden_ErrorBadRequest(t *testing.T) {
	t.Parallel()
	resp := ErrorResponse{
		Error:     ErrCodeBadRequest,
		Message:   "invalid namespace name: contains uppercase characters",
		RequestID: "req-ghi-789",
		Detail:    "namespace must match RFC 1123: lowercase alphanumeric or '-'",
	}
	goldenTest(t, "error_bad_request", resp)
}

// TestGolden_ErrorInternalProduction verifies that production mode omits
// source location from the error envelope.
func TestGolden_ErrorInternalProduction(t *testing.T) {
	t.Parallel()
	resp := ErrorResponse{
		Error:     ErrCodeInternalError,
		Message:   "unexpected server error",
		RequestID: "req-jkl-012",
		// Source and Detail intentionally empty (production mode).
	}
	goldenTest(t, "error_internal_production", resp)
}

// TestGolden_ErrorUnauthorized verifies the 401 error envelope shape.
func TestGolden_ErrorUnauthorized(t *testing.T) {
	t.Parallel()
	resp := ErrorResponse{
		Error:     ErrCodeUnauthorized,
		Message:   "authentication required",
		RequestID: "req-mno-345",
	}
	goldenTest(t, "error_unauthorized", resp)
}

// TestGolden_NullDataResponse verifies that a nil data field serializes
// as JSON null (not omitted), since the "data" key should always be present.
func TestGolden_NullDataResponse(t *testing.T) {
	t.Parallel()
	resp := Response{Data: nil}
	goldenTest(t, "null_data_response", resp)
}
