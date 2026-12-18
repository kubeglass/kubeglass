// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRequirePathVar_MissingNamespace(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest("GET", "/api/v1/test", nil)
	w := httptest.NewRecorder()
	val, ok := requirePathVar(w, req, "namespace")
	if ok {
		t.Error("expected ok=false for missing path var")
	}
	if val != "" {
		t.Errorf("expected empty val, got %q", val)
	}
	if w.Code != 400 {
		t.Errorf("expected 400, got %d", w.Code)
	}
}

func TestRequireValidID_Valid(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest("GET", "/api/v1/test/my-id-123", nil)
	req = withPathValues(req, map[string]string{"id": "my-id-123"})
	w := httptest.NewRecorder()
	val, ok := requireValidID(w, req, "id")
	if !ok {
		t.Fatalf("expected ok=true, got false; body=%s", w.Body.String())
	}
	if val != "my-id-123" {
		t.Errorf("expected 'my-id-123', got %q", val)
	}
}

func TestGetUserFromContext_Empty(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest("GET", "/", nil)
	userID, groups := getUserFromContext(req)
	if userID != "local-user" {
		t.Errorf("expected 'local-user', got %q", userID)
	}
	if groups != nil {
		t.Errorf("expected nil groups, got %v", groups)
	}
}

// handlers_response.go tests - ensureSlice, writeDetailedError.

func TestEnsureSlice_Nil(t *testing.T) {
	t.Parallel()
	var s []string
	result := ensureSlice(s)
	if result == nil {
		t.Error("ensureSlice(nil) should return non-nil")
	}
	if len(result) != 0 {
		t.Errorf("expected empty slice, got %d", len(result))
	}
}

func TestEnsureSlice_NonNil(t *testing.T) {
	t.Parallel()
	s := []int{1, 2, 3}
	result := ensureSlice(s)
	if len(result) != 3 {
		t.Errorf("expected 3, got %d", len(result))
	}
}

func TestEnsureSlice_Empty(t *testing.T) {
	t.Parallel()
	s := make([]string, 0)
	result := ensureSlice(s)
	if result == nil {
		t.Error("should remain non-nil")
	}
}

func TestWriteDetailedError(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest("GET", "/api/v1/test", nil)
	w := httptest.NewRecorder()

	writeDetailedError(w, req, http.StatusInternalServerError, "internal_error", "something broke", "stack trace here")

	if w.Code != 500 {
		t.Errorf("expected 500, got %d", w.Code)
	}
	var resp map[string]any
	if err := json.NewDecoder(w.Body).Decode(&resp); err != nil {
		t.Fatal(err)
	}
	if code, ok := resp["error"].(string); !ok || code != "internal_error" {
		t.Errorf("expected error='internal_error', got %v", resp["error"])
	}
}
