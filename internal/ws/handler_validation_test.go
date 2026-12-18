// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/rs/zerolog"
)

// testHandlers returns a minimal Handlers suitable for testing parameter
// validation. The hub is a real instance (needed by NewTerminalSessionManager),
// but Kubernetes clients are nil - validation rejects bad params before they
// are used.
func testHandlers(t *testing.T) *Handlers {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() {
		cancel()
		hub.CloseAll()
	})
	return &Handlers{
		hub:             hub,
		terminalManager: NewTerminalSessionManager(hub, 10, 100),
		logger:          zerolog.Nop(),
	}
}

// decodeErrorResponse parses a JSON error response body.
func decodeErrorResponse(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var resp map[string]string
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("failed to decode error response: %v", err)
	}
	return resp["error"]
}

func TestHandleWatch_MissingResource(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet, "/ws/watch", nil)
	rec := httptest.NewRecorder()

	h.HandleWatch(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
	msg := decodeErrorResponse(t, rec)
	if !strings.Contains(msg, "resource") {
		t.Errorf("error = %q, should mention 'resource'", msg)
	}
}

func TestHandleWatch_InvalidResourceName(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet, "/ws/watch?resource=INVALID_NAME", nil)
	rec := httptest.NewRecorder()

	h.HandleWatch(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
	msg := decodeErrorResponse(t, rec)
	if !strings.Contains(msg, "invalid") {
		t.Errorf("error = %q, should mention 'invalid'", msg)
	}
}

func TestHandleWatch_InvalidNamespace(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet, "/ws/watch?resource=pods&namespace=INVALID!", nil)
	rec := httptest.NewRecorder()

	h.HandleWatch(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}

func TestHandleWatch_LabelSelectorTooLong(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	longSelector := strings.Repeat("a", 1025)
	req := httptest.NewRequest(http.MethodGet, "/ws/watch?resource=pods&labelSelector="+longSelector, nil)
	rec := httptest.NewRecorder()

	h.HandleWatch(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
	msg := decodeErrorResponse(t, rec)
	if !strings.Contains(msg, "labelSelector") {
		t.Errorf("error = %q, should mention 'labelSelector'", msg)
	}
}

func TestHandleWatch_FieldSelectorTooLong(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	longSelector := strings.Repeat("a", 1025)
	req := httptest.NewRequest(http.MethodGet, "/ws/watch?resource=pods&fieldSelector="+longSelector, nil)
	rec := httptest.NewRecorder()

	h.HandleWatch(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
	msg := decodeErrorResponse(t, rec)
	if !strings.Contains(msg, "fieldSelector") {
		t.Errorf("error = %q, should mention 'fieldSelector'", msg)
	}
}

func TestHandleWatch_FieldSelectorIllegalChars(t *testing.T) {
	t.Parallel()

	illegalChars := []struct {
		name string
		sel  string
	}{
		{"braces", "status.phase{Running}"},
		{"brackets", "status.phase[0]=Running"},
		{"pipe", "status.phase|Running"},
		{"backslash", `status.phase\Running`},
		{"semicolon", "status.phase;Running"},
	}

	h := testHandlers(t)
	for _, tc := range illegalChars {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			// Use url.Values to properly encode values with special chars.
			v := url.Values{}
			v.Set("resource", "pods")
			v.Set("fieldSelector", tc.sel)
			req := httptest.NewRequest(http.MethodGet, "/ws/watch?"+v.Encode(), nil)
			rec := httptest.NewRecorder()

			h.HandleWatch(rec, req)

			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400 for fieldSelector %q", rec.Code, tc.sel)
			}
			msg := decodeErrorResponse(t, rec)
			if !strings.Contains(msg, "disallowed characters") {
				t.Errorf("error = %q, should mention 'disallowed characters'", msg)
			}
		})
	}
}

func TestHandleWatch_ValidFieldSelector(t *testing.T) {
	t.Parallel()

	// A valid field selector should pass validation (not return 400).
	// The request will fail at WebSocket upgrade (since we have no real
	// upgrader in tests), so we only check that it's not a 400 validation error.
	// An RBAC object's page watches it by a name with colons.
	for _, tc := range []struct{ resource, sel string }{
		{"pods", "status.phase=Running"},
		{"clusterroles", "metadata.name=system:aggregate-to-edit"},
		{"rolebindings", "metadata.name=system::leader-locking-kube-controller-manager"},
	} {
		h := testHandlers(t)
		v := url.Values{}
		v.Set("resource", tc.resource)
		v.Set("fieldSelector", tc.sel)
		req := httptest.NewRequest(http.MethodGet, "/ws/watch?"+v.Encode(), nil)
		rec := httptest.NewRecorder()

		h.HandleWatch(rec, req)

		// 400 from our validation code returns JSON with specific error messages.
		// If we get a 400 with a JSON body mentioning our validation fields, that's
		// a real validation failure. If we get a non-JSON 400 (from WebSocket
		// upgrade failure), or any other status, that's fine - it means validation passed.
		if rec.Code == http.StatusBadRequest {
			body := rec.Body.String()
			var errResp map[string]string
			if json.Unmarshal([]byte(body), &errResp) == nil {
				msg := errResp["error"]
				if strings.Contains(msg, "fieldSelector") || strings.Contains(msg, "illegal") || strings.Contains(msg, "'resource'") {
					t.Fatalf("valid fieldSelector %q should not cause a validation 400, got: %s", tc.sel, msg)
				}
			}
			// Non-JSON 400 = WebSocket upgrade failure, which is expected.
		}
	}
}

func TestHandleLogs_MissingNamespace(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet, "/ws/logs?pod=nginx", nil)
	rec := httptest.NewRecorder()

	h.HandleLogs(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}

func TestHandleLogs_MissingPod(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet, "/ws/logs?namespace=default", nil)
	rec := httptest.NewRecorder()

	h.HandleLogs(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}

func TestHandleLogs_InvalidPodName(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet, "/ws/logs?namespace=default&pod=INVALID!", nil)
	rec := httptest.NewRecorder()

	h.HandleLogs(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}

func TestHandleLogs_InvalidContainerName(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet, "/ws/logs?namespace=default&pod=nginx&container=BAD!", nil)
	rec := httptest.NewRecorder()

	h.HandleLogs(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}

func TestHandleLogs_InvalidFollow(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet, "/ws/logs?namespace=default&pod=nginx&follow=yes", nil)
	rec := httptest.NewRecorder()

	h.HandleLogs(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
	msg := decodeErrorResponse(t, rec)
	if !strings.Contains(msg, "follow") {
		t.Errorf("error = %q, should mention 'follow'", msg)
	}
}

func TestHandleLogs_InvalidTailLines(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		value string
	}{
		{"negative", "-1"},
		{"zero", "0"},
		{"not a number", "abc"},
		{"float", "1.5"},
	}

	h := testHandlers(t)
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			req := httptest.NewRequest(http.MethodGet,
				"/ws/logs?namespace=default&pod=nginx&tailLines="+tt.value, nil)
			rec := httptest.NewRecorder()

			h.HandleLogs(rec, req)

			if rec.Code != http.StatusBadRequest {
				t.Fatalf("tailLines=%q: status = %d, want 400", tt.value, rec.Code)
			}
		})
	}
}

func TestHandleLogs_InvalidSinceTime(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet,
		"/ws/logs?namespace=default&pod=nginx&sinceTime=not-a-time", nil)
	rec := httptest.NewRecorder()

	h.HandleLogs(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
	msg := decodeErrorResponse(t, rec)
	if !strings.Contains(msg, "RFC3339") {
		t.Errorf("error = %q, should mention 'RFC3339'", msg)
	}
}

func TestHandleLogs_TooManyPods(t *testing.T) {
	t.Parallel()

	// maxConcurrentPodStreams = 20, so 21 pods should be rejected.
	pods := make([]string, 21)
	for i := range pods {
		pods[i] = "pod" + strings.Repeat("x", 1) // valid k8s names
	}
	// Actually generate valid names
	for i := range pods {
		pods[i] = "pod" + string(rune('a'+i%26))
	}
	podParam := strings.Join(pods, ",")

	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet,
		"/ws/logs?namespace=default&pod="+podParam, nil)
	rec := httptest.NewRecorder()

	h.HandleLogs(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 for %d pods", rec.Code, len(pods))
	}
	msg := decodeErrorResponse(t, rec)
	if !strings.Contains(msg, "too many pods") {
		t.Errorf("error = %q, should mention 'too many pods'", msg)
	}
}

func TestHandleExec_MissingNamespace(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet, "/ws/exec?pod=nginx", nil)
	rec := httptest.NewRecorder()

	h.HandleExec(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}

func TestHandleExec_MissingPod(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet, "/ws/exec?namespace=default", nil)
	rec := httptest.NewRecorder()

	h.HandleExec(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}

func TestHandleExec_InvalidPodName(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet, "/ws/exec?namespace=default&pod=BAD_POD!", nil)
	rec := httptest.NewRecorder()

	h.HandleExec(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}

func TestHandleExec_InvalidNamespace(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet, "/ws/exec?namespace=BAD!&pod=nginx", nil)
	rec := httptest.NewRecorder()

	h.HandleExec(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}

func TestHandleExec_InvalidContainerName(t *testing.T) {
	t.Parallel()

	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet, "/ws/exec?namespace=default&pod=nginx&container=INVALID!", nil)
	rec := httptest.NewRecorder()

	h.HandleExec(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}

// HandleLocalShell - disabled by default

func TestHandleLocalShell_DisabledByDefault(t *testing.T) {
	h := testHandlers(t)
	req := httptest.NewRequest(http.MethodGet, "/ws/local-shell", nil)
	rec := httptest.NewRecorder()

	h.HandleLocalShell(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403 (local shell should be disabled)", rec.Code)
	}
	msg := decodeErrorResponse(t, rec)
	if !strings.Contains(msg, "--local-shell") {
		t.Errorf("error = %q, should say how to turn it on (--local-shell)", msg)
	}
}

// CheckOrigin - the WebSocket upgrader's origin validator

func TestCheckOrigin(t *testing.T) {
	t.Parallel()

	upgrader := getUpgrader()

	tests := []struct {
		name   string
		origin string
		host   string
		want   bool
	}{
		{
			name:   "no origin header - allowed",
			origin: "",
			host:   "localhost:8090",
			want:   true,
		},
		{
			// Another local web page; only development builds accept it.
			name:   "localhost origin on another port - rejected",
			origin: "http://localhost:3000",
			host:   "localhost:8090",
			want:   false,
		},
		{
			name:   "127.0.0.1 origin on another port - rejected",
			origin: "http://127.0.0.1:3000",
			host:   "localhost:8090",
			want:   false,
		},
		{
			name:   "IPv6 loopback origin on another port - rejected",
			origin: "http://[::1]:3000",
			host:   "localhost:8090",
			want:   false,
		},
		{
			name:   "localhost same origin - allowed",
			origin: "http://localhost:8090",
			host:   "localhost:8090",
			want:   true,
		},
		{
			name:   "same origin - allowed",
			origin: "https://kubeglass.example.com:8443",
			host:   "kubeglass.example.com:8443",
			want:   true,
		},
		{
			name:   "different origin - rejected",
			origin: "https://evil.example.com",
			host:   "kubeglass.example.com:8443",
			want:   false,
		},
		{
			name:   "malformed origin - rejected",
			origin: "://bad",
			host:   "kubeglass.example.com",
			want:   false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			req := httptest.NewRequest(http.MethodGet, "/ws", nil)
			if tt.origin != "" {
				req.Header.Set("Origin", tt.origin)
			}
			req.Host = tt.host

			got := upgrader.CheckOrigin(req)
			if got != tt.want {
				t.Errorf("CheckOrigin(origin=%q, host=%q) = %v, want %v",
					tt.origin, tt.host, got, tt.want)
			}
		})
	}
}
