// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
)

func TestParsePagination(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)

	tests := []struct {
		name         string
		query        string
		wantLimit    int64
		wantContinue string
	}{
		{"no limit lists everything", "", 0, ""},
		{"custom limit", "limit=50", 50, ""},
		{"with continue", "limit=10&continue=abc123", 10, "abc123"},
		{"large limit passes through", "limit=9999", 9999, ""},
		{"invalid limit lists everything", "limit=abc", 0, ""},
		{"zero limit lists everything", "limit=0", 0, ""},
		{"negative limit lists everything", "limit=-5", 0, ""},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			r := httptest.NewRequest("GET", "/test?"+tt.query, nil)
			pp := h.parsePagination(r)
			if pp.Limit != tt.wantLimit {
				t.Errorf("Limit = %d, want %d", pp.Limit, tt.wantLimit)
			}
			if pp.Continue != tt.wantContinue {
				t.Errorf("Continue = %q, want %q", pp.Continue, tt.wantContinue)
			}
		})
	}
}

func TestPathVar(t *testing.T) {
	t.Parallel()

	r := httptest.NewRequest("GET", "/test", nil)
	r = withPathValues(r, map[string]string{"name": "nginx", "namespace": "default"})
	if got := r.PathValue("name"); got != "nginx" {
		t.Errorf("pathVar(name) = %q, want nginx", got)
	}
	if got := r.PathValue("missing"); got != "" {
		t.Errorf("pathVar(missing) = %q, want empty", got)
	}

	r2 := httptest.NewRequest("GET", "/test", nil)
	if got := r2.PathValue("name"); got != "" {
		t.Errorf("pathVar(no vars) = %q, want empty", got)
	}
}

func TestRequirePathVar(t *testing.T) {
	t.Parallel()

	r := httptest.NewRequest("GET", "/test", nil)
	r = withPathValues(r, map[string]string{"name": "nginx"})
	w := httptest.NewRecorder()
	val, ok := requirePathVar(w, r, "name")
	if !ok || val != "nginx" {
		t.Errorf("requirePathVar() = (%q, %v), want (nginx, true)", val, ok)
	}

	r2 := httptest.NewRequest("GET", "/test", nil)
	r2 = withPathValues(r2, map[string]string{})
	w2 := httptest.NewRecorder()
	_, ok2 := requirePathVar(w2, r2, "name")
	if ok2 {
		t.Error("requirePathVar(missing) should return false")
	}
	if w2.Code != http.StatusBadRequest {
		t.Errorf("requirePathVar(missing) status = %d, want 400", w2.Code)
	}
}

// handlers_response.go

func TestWriteError(t *testing.T) {
	t.Parallel()

	w := httptest.NewRecorder()
	r := httptest.NewRequest("GET", "/test", nil)
	writeError(w, r, http.StatusNotFound, ErrCodeNotFound, "pod not found")

	if w.Code != http.StatusNotFound {
		t.Errorf("status = %d, want 404", w.Code)
	}

	var resp ErrorResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	if resp.Error != ErrCodeNotFound {
		t.Errorf("error code = %q, want %q", resp.Error, ErrCodeNotFound)
	}
}

func TestWriteDetailedError_WithStack(t *testing.T) {
	t.Parallel()

	w := httptest.NewRecorder()
	r := httptest.NewRequest("GET", "/test", nil)
	writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError, "something broke", "stack trace here")

	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500", w.Code)
	}

	var resp ErrorResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	if resp.Detail != "stack trace here" {
		t.Errorf("detail = %q, want 'stack trace here'", resp.Detail)
	}
}

func TestWriteDetailedError_ProductionMode(t *testing.T) {
	old := productionMode.Load()
	defer SetProductionMode(old)

	SetProductionMode(true)

	w := httptest.NewRecorder()
	r := httptest.NewRequest("GET", "/test", nil)
	writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError, "error", "secret detail")

	var resp ErrorResponse
	json.Unmarshal(w.Body.Bytes(), &resp)
	if resp.Detail != "" {
		t.Errorf("detail should be empty in production mode, got %q", resp.Detail)
	}
}

// The API server's reason for refusing a request is what the user fixes the
// request by, so production mode keeps it; the source location goes.
func TestWriteKubeReasonError_ProductionModeKeepsReason(t *testing.T) {
	old := productionMode.Load()
	defer SetProductionMode(old)
	SetProductionMode(true)

	w := httptest.NewRecorder()
	r := httptest.NewRequest("PUT", "/test", nil)
	formatResourceError(w, r, apierrors.NewBadRequest(`Deployment in version "v1" cannot be handled as a Deployment: json: cannot unmarshal string into Go struct field DeploymentSpec.spec.replicas of type int32`), "deployments", "web")

	var resp ErrorResponse
	_ = json.Unmarshal(w.Body.Bytes(), &resp)
	if !strings.Contains(resp.Detail, "spec.replicas of type int32") {
		t.Errorf("detail = %q, want the API server's reason", resp.Detail)
	}
	if resp.Source != "" {
		t.Errorf("source = %q, want none in production mode", resp.Source)
	}
}

func TestWriteJSON_Unmarshalable(t *testing.T) {
	t.Parallel()
	w := httptest.NewRecorder()
	writeJSON(w, http.StatusOK, func() {})
	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want 500 for unmarshalable input", w.Code)
	}
}

func TestEnsureSlice_NilCase(t *testing.T) {
	t.Parallel()

	var nilSlice []string
	result := ensureSlice(nilSlice)
	if result == nil {
		t.Error("ensureSlice(nil) should return non-nil")
	}
	b, _ := json.Marshal(result)
	if string(b) != "[]" {
		t.Errorf("JSON = %s, want []", b)
	}

	data := []int{1, 2, 3}
	if len(ensureSlice(data)) != 3 {
		t.Error("ensureSlice should preserve existing data")
	}
}

// getUserFromContext

func TestGetUserFromContext(t *testing.T) {
	t.Parallel()
	r := httptest.NewRequest("GET", "/test", nil)
	userID, _ := getUserFromContext(r)
	if userID != "local-user" {
		t.Errorf("getUserFromContext() = %q, want local-user (no context set)", userID)
	}
}
