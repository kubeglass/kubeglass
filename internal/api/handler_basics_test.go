// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	batchv1 "k8s.io/api/batch/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

// --- handlers.go: setter and lifecycle tests ---

func TestAPIHandler_SetWSUpdateFunc(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	called := false
	fn := func(_, _ kubernetes.Interface, _ *rest.Config, _ dynamic.Interface) {
		called = true
	}
	h.SetWSUpdateFunc(fn)
	if h.wsUpdateFunc == nil {
		t.Fatal("wsUpdateFunc should not be nil after SetWSUpdateFunc")
	}
	h.wsUpdateFunc(nil, nil, nil, nil)
	if !called {
		t.Fatal("expected wsUpdateFunc to be called")
	}
}

func TestAPIHandler_SetLocalShellChecker(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)

	if h.isLocalShellEnabled() {
		t.Fatal("expected isLocalShellEnabled to return false with nil checker")
	}

	h.SetLocalShellChecker(func() (bool, string) { return true, "" })
	if !h.isLocalShellEnabled() {
		t.Fatal("expected isLocalShellEnabled to return true")
	}

	h.SetLocalShellChecker(func() (bool, string) { return false, "exposed" })
	if h.isLocalShellEnabled() {
		t.Fatal("expected isLocalShellEnabled to return false")
	}
}

func TestAPIHandler_Close(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	// Close should not panic with nil subsystems.
	h.Close()
}

// --- resources_mutate.go: CronJob suspend/resume and HPA ---

func TestHandleSuspendCronJob(t *testing.T) {
	t.Parallel()
	suspend := false
	cj := &batchv1.CronJob{
		ObjectMeta: metav1.ObjectMeta{Name: "test-cron", Namespace: "default"},
		Spec:       batchv1.CronJobSpec{Schedule: "*/5 * * * *", Suspend: &suspend},
	}
	_, router := testAPIRouter(t, cj)

	rec := apiPost(t, router, "/api/v1/namespaces/default/cronjobs/test-cron/suspend", "")
	requireStatus(t, rec, http.StatusOK)

	var resp struct {
		Data map[string]interface{} `json:"data"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatal(err)
	}
	if resp.Data["suspended"] != true {
		t.Fatalf("expected suspended=true, got %v", resp.Data["suspended"])
	}
}

func TestHandleResumeCronJob(t *testing.T) {
	t.Parallel()
	suspend := true
	cj := &batchv1.CronJob{
		ObjectMeta: metav1.ObjectMeta{Name: "test-cron", Namespace: "default"},
		Spec:       batchv1.CronJobSpec{Schedule: "*/5 * * * *", Suspend: &suspend},
	}
	_, router := testAPIRouter(t, cj)

	rec := apiPost(t, router, "/api/v1/namespaces/default/cronjobs/test-cron/resume", "")
	requireStatus(t, rec, http.StatusOK)

	var resp struct {
		Data map[string]interface{} `json:"data"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatal(err)
	}
	if resp.Data["suspended"] != false {
		t.Fatalf("expected suspended=false, got %v", resp.Data["suspended"])
	}
}

func TestHandleSuspendCronJob_NotFound(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPost(t, router, "/api/v1/namespaces/default/cronjobs/nonexistent/suspend", "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusNotFound)
	}
}

// --- handlers_helpers.go ---

func TestQueryParam_Default(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest(http.MethodGet, "/test", nil)
	if got := queryParam(req, "missing", "fallback"); got != "fallback" {
		t.Fatalf("queryParam = %q, want %q", got, "fallback")
	}
}

func TestQueryParam_Present(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest(http.MethodGet, "/test?page=5", nil)
	if got := queryParam(req, "page", "1"); got != "5" {
		t.Fatalf("queryParam = %q, want %q", got, "5")
	}
}

func TestRequireQueryParam_Missing(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest(http.MethodGet, "/test", nil)
	rec := httptest.NewRecorder()
	val, ok := requireQueryParam(rec, req, "name")
	if ok {
		t.Fatal("expected ok=false for missing query param")
	}
	if val != "" {
		t.Fatalf("val = %q, want empty", val)
	}
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusBadRequest)
	}
}

func TestRequireQueryParam_Present(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest(http.MethodGet, "/test?name=nginx", nil)
	rec := httptest.NewRecorder()
	val, ok := requireQueryParam(rec, req, "name")
	if !ok {
		t.Fatal("expected ok=true")
	}
	if val != "nginx" {
		t.Fatalf("val = %q, want %q", val, "nginx")
	}
}

// validation_test.go has TestCallerSource and TestSetProductionMode.

func TestWriteJSON_Success(t *testing.T) {
	t.Parallel()
	rec := httptest.NewRecorder()
	writeJSON(rec, http.StatusOK, map[string]string{"key": "value"})
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusOK)
	}
	ct := rec.Header().Get("Content-Type")
	if ct != "application/json; charset=utf-8" {
		t.Fatalf("content-type = %q", ct)
	}
}

// --- formatResourceError: comprehensive K8s error mapping ---

func TestFormatResourceError_NotFound(t *testing.T) {
	t.Parallel()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/test", nil)
	formatResourceError(rec, req, notFoundErr("pod", "nginx"), "pod", "nginx")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusNotFound)
	}
}

func TestFormatResourceError_Forbidden(t *testing.T) {
	t.Parallel()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/test", nil)
	formatResourceError(rec, req, forbiddenErr("pod", "nginx"), "pod", "nginx")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusForbidden)
	}
}

func TestFormatResourceError_Unauthorized(t *testing.T) {
	t.Parallel()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/test", nil)
	formatResourceError(rec, req, unauthorizedErr(), "pod", "nginx")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusUnauthorized)
	}
}

func TestFormatResourceError_Conflict(t *testing.T) {
	t.Parallel()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/test", nil)
	formatResourceError(rec, req, conflictErr("configmap", "test"), "configmap", "test")
	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusConflict)
	}
}

func TestFormatResourceError_AlreadyExists(t *testing.T) {
	t.Parallel()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/test", nil)
	formatResourceError(rec, req, alreadyExistsErr("service", "web"), "service", "web")
	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusConflict)
	}
}

func TestFormatResourceError_Unknown(t *testing.T) {
	t.Parallel()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/test", nil)
	formatResourceError(rec, req, errors.New("unexpected failure"), "pod", "test")
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusInternalServerError)
	}
}

// K8s error helpers
func notFoundErr(resource, name string) error {
	return &apierrors.StatusError{ErrStatus: metav1.Status{
		Reason:  metav1.StatusReasonNotFound,
		Message: resource + " " + name + " not found",
		Code:    404,
	}}
}

func forbiddenErr(resource, name string) error {
	return &apierrors.StatusError{ErrStatus: metav1.Status{
		Reason:  metav1.StatusReasonForbidden,
		Message: resource + " " + name + " forbidden",
		Code:    403,
	}}
}

func unauthorizedErr() error {
	return &apierrors.StatusError{ErrStatus: metav1.Status{
		Reason:  metav1.StatusReasonUnauthorized,
		Message: "unauthorized",
		Code:    401,
	}}
}

func conflictErr(resource, name string) error {
	return &apierrors.StatusError{ErrStatus: metav1.Status{
		Reason:  metav1.StatusReasonConflict,
		Message: resource + " " + name + " conflict",
		Code:    409,
	}}
}

func alreadyExistsErr(resource, name string) error {
	return &apierrors.StatusError{ErrStatus: metav1.Status{
		Reason:  metav1.StatusReasonAlreadyExists,
		Message: resource + " " + name + " already exists",
		Code:    409,
	}}
}
