// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package audit

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/rs/zerolog"

	"github.com/kubeglass/kubeglass/internal/middleware"
)

func testLogger(buf *bytes.Buffer) zerolog.Logger {
	return zerolog.New(buf).With().Timestamp().Logger()
}

func TestNewAuditor_TagsComponent(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	a := NewAuditor(testLogger(&buf))

	a.Log(Event{Action: ActionCreate, Result: ResultSuccess, Name: "test"})

	out := buf.String()
	if !strings.Contains(out, `"component":"audit"`) {
		t.Error("log should contain component=audit tag")
	}
	if !strings.Contains(out, `"audit":"true"`) {
		t.Error("log should contain audit=true tag")
	}
}

func TestAuditor_Log_ConditionalsOmitted(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	a := NewAuditor(testLogger(&buf))

	// Minimal event - most fields empty.
	a.Log(Event{Action: ActionDelete, Result: ResultSuccess})

	out := buf.String()
	// Required fields should be present.
	if !strings.Contains(out, `"action":"delete"`) {
		t.Error("expected action field in log output")
	}
	if !strings.Contains(out, `"result":"success"`) {
		t.Error("expected result field in log output")
	}
	// Optional fields should be absent.
	for _, field := range []string{"request_id", "user_id", "namespace", "error_message", "details"} {
		if strings.Contains(out, `"`+field+`"`) {
			t.Errorf("expected %q field to be omitted from log output", field)
		}
	}
}

func TestAuditor_WithRing(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	ring := NewRing(10)
	a := NewAuditor(testLogger(&buf)).WithRing(ring)

	if a.Events() != ring {
		t.Fatal("Events() should return the attached ring")
	}

	a.Log(Event{Action: ActionCreate, Result: ResultSuccess, Name: "test-pod"})

	if ring.Len() != 1 {
		t.Fatalf("ring Len() = %d, want 1", ring.Len())
	}
	events := ring.Recent(0)
	if events[0].Name != "test-pod" {
		t.Errorf("ring event name = %q, want %q", events[0].Name, "test-pod")
	}
}

func TestAuditor_Log_NilRing(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	a := NewAuditor(testLogger(&buf))
	// Should not panic when ring is nil.
	a.Log(Event{Action: ActionDelete, Result: ResultSuccess})
}

// mapHTTPMethodToAction

func TestMapHTTPMethodToAction(t *testing.T) {
	t.Parallel()
	tests := []struct {
		method string
		want   Action
	}{
		{http.MethodPost, ActionCreate},
		{http.MethodPut, ActionUpdate},
		{http.MethodPatch, ActionPatch},
		{http.MethodDelete, ActionDelete},
		{http.MethodGet, Action("read")},
		{"HEAD", Action("head")},
		{"OPTIONS", Action("options")},
	}
	for _, tt := range tests {
		if got := mapHTTPMethodToAction(tt.method); got != tt.want {
			t.Errorf("mapHTTPMethodToAction(%q) = %q, want %q", tt.method, got, tt.want)
		}
	}
}

// computeBodyHash

func TestComputeBodyHash_NilBody(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest(http.MethodPost, "/api/test", nil)
	req.Body = nil
	hash := computeBodyHash(req)
	if hash != "" {
		t.Errorf("computeBodyHash(nil body) = %q, want empty", hash)
	}
}

func TestComputeBodyHash_EmptyBody(t *testing.T) {
	t.Parallel()
	req := httptest.NewRequest(http.MethodPost, "/api/test", strings.NewReader(""))
	hash := computeBodyHash(req)
	if hash != "" {
		t.Errorf("computeBodyHash(empty body) = %q, want empty", hash)
	}
}

func TestComputeBodyHash_ValidBody(t *testing.T) {
	t.Parallel()
	body := `{"kind":"Deployment","apiVersion":"apps/v1"}`
	req := httptest.NewRequest(http.MethodPost, "/api/test", strings.NewReader(body))

	hash := computeBodyHash(req)

	expectedHash := sha256.Sum256([]byte(body))
	expectedHex := hex.EncodeToString(expectedHash[:])

	if hash != expectedHex {
		t.Errorf("computeBodyHash = %q, want %q", hash, expectedHex)
	}

	// Verify body is still readable after hashing.
	restored, err := io.ReadAll(req.Body)
	if err != nil {
		t.Fatalf("failed to read restored body: %v", err)
	}
	if string(restored) != body {
		t.Errorf("restored body = %q, want %q", string(restored), body)
	}
}

// Middleware

func TestAuditMiddleware_SkipsGET(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	a := NewAuditor(testLogger(&buf))

	handler := Middleware(a)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodGet, "/api/pods", nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)

	if buf.Len() > 0 {
		t.Error("GET request should not produce an audit log")
	}
}

func TestAuditMiddleware_AuditsPOST(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	a := NewAuditor(testLogger(&buf))

	handler := Middleware(a)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusCreated)
	}))

	body := `{"name":"test"}`
	req := httptest.NewRequest(http.MethodPost, "/api/pods", strings.NewReader(body))
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)

	out := buf.String()
	if !strings.Contains(out, `"action":"create"`) {
		t.Error("POST should be logged as action=create")
	}
	if !strings.Contains(out, `"result":"success"`) {
		t.Error("201 response should be logged as result=success")
	}
}

// In local mode a request acts with the kubeconfig's credentials, a
// ServiceAccount's as often as an admin's: the audit records no groups
// rather than ones the request didn't have.
func TestAuditMiddleware_LocalModeRecordsNoGroups(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	ring := NewRing(10)
	a := NewAuditor(testLogger(&buf)).WithRing(ring)
	handler := middleware.AuthMiddleware(t.Context(), middleware.AuthConfig{AuthMode: "local"})(
		Middleware(a)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusCreated) })))
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/namespaces/shop/configmaps", strings.NewReader(`{}`)))
	events := ring.Recent(0)
	if len(events) != 1 || events[0].UserID != "local-user" || len(events[0].UserGroups) != 0 || strings.Contains(buf.String(), "user_groups") {
		t.Errorf("events %+v, log %s", events, buf.String())
	}
}

func TestAuditMiddleware_AuditsDELETE_Failure(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	a := NewAuditor(testLogger(&buf))

	handler := Middleware(a)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))

	req := httptest.NewRequest(http.MethodDelete, "/api/pods/nginx", nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)

	out := buf.String()
	if !strings.Contains(out, `"action":"delete"`) {
		t.Error("DELETE should be logged as action=delete")
	}
	if !strings.Contains(out, `"result":"failure"`) {
		t.Error("500 response should be logged as result=failure")
	}
}

func TestAuditMiddleware_Forbidden_ResultDenied(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	a := NewAuditor(testLogger(&buf))

	handler := Middleware(a)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusForbidden)
	}))

	req := httptest.NewRequest(http.MethodPut, "/api/deployments/nginx", strings.NewReader("{}"))
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)

	out := buf.String()
	if !strings.Contains(out, `"result":"denied"`) {
		t.Error("403 response should be logged as result=denied")
	}
}

func TestAuditMiddleware_IncludesBodyHash(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	a := NewAuditor(testLogger(&buf))

	handler := Middleware(a)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	body := `{"replicas": 3}`
	req := httptest.NewRequest(http.MethodPatch, "/api/deployments/nginx/scale", strings.NewReader(body))
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)

	out := buf.String()
	if !strings.Contains(out, "request_body_sha256") {
		t.Error("PATCH audit should include request_body_sha256 in details")
	}
}

func TestAuditMiddleware_KeepsHandlerNotes(t *testing.T) {
	t.Parallel()
	ring := NewRing(10)
	a := NewAuditor(zerolog.Nop()).WithRing(ring)

	handler := Middleware(a)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		Note(r.Context(), "file", "/tmp/report.csv")
		Note(r.Context(), "path", "not this one") // the middleware's own keys win
		w.WriteHeader(http.StatusCreated)
	}))
	req := httptest.NewRequest(http.MethodPost, "/api/v1/namespaces/shop/pods/web-1/files/upload", strings.NewReader("x"))
	handler.ServeHTTP(httptest.NewRecorder(), req)

	events := ring.Recent(0)
	if len(events) != 1 {
		t.Fatalf("got %d events, want 1", len(events))
	}
	d := events[0].Details
	if d["file"] != "/tmp/report.csv" {
		t.Errorf("file = %q, want the handler's note", d["file"])
	}
	if d["path"] != "/api/v1/namespaces/shop/pods/web-1/files/upload" {
		t.Errorf("path = %q, want the request path", d["path"])
	}
	if events[0].Action != "upload" {
		t.Errorf("action = %q, want upload", events[0].Action)
	}
}

func TestNote_OutsideMiddleware(t *testing.T) {
	t.Parallel()
	Note(t.Context(), "file", "/tmp/x") // no panic, nothing to record into
	DryRun(t.Context())
	Target(t.Context(), "shop", "web")
}

// A dry run its body asks for (Helm's) changes nothing, so it isn't
// logged, as one the query asks for isn't.
func TestAuditMiddleware_SkipsADryRunTheHandlerReports(t *testing.T) {
	t.Parallel()
	ring := NewRing(10)
	a := NewAuditor(zerolog.Nop()).WithRing(ring)
	handler := Middleware(a)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "dry") {
			DryRun(r.Context())
		}
		w.WriteHeader(http.StatusCreated)
	}))
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/helm/releases/dry", strings.NewReader("{}")))
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/helm/releases", strings.NewReader("{}")))
	if events := ring.Recent(0); len(events) != 1 || events[0].Details["path"] != "/api/v1/helm/releases" {
		t.Fatalf("events = %+v, want the install only", events)
	}
}

// A route whose path doesn't name the object, such as a Helm install,
// records the one the handler names.
func TestAuditMiddleware_RecordsTheTargetTheHandlerNames(t *testing.T) {
	t.Parallel()
	ring := NewRing(10)
	a := NewAuditor(zerolog.Nop()).WithRing(ring)
	handler := Middleware(a)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		Target(r.Context(), "shop", "podinfo")
		w.WriteHeader(http.StatusCreated)
	}))
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/helm/releases", strings.NewReader("{}")))
	events := ring.Recent(0)
	if len(events) != 1 || events[0].Namespace != "shop" || events[0].Name != "podinfo" || events[0].Action != ActionCreate {
		t.Fatalf("events = %+v, want create shop/podinfo", events)
	}
}

func TestAuditor_OnLog(t *testing.T) {
	t.Parallel()
	ring := NewRing(10)
	a := NewAuditor(zerolog.Nop()).WithRing(ring)
	var got []StoredEvent
	a.OnLog(func(e StoredEvent) { got = append(got, e) })
	a.Log(Event{Action: ActionDelete, Resource: "pods", Name: "web-1"})
	if len(got) != 1 || got[0].Seq != ring.Recent(0)[0].Seq || got[0].Name != "web-1" || got[0].Timestamp.IsZero() {
		t.Fatalf("listener got %+v, want the event as the ring keeps it", got)
	}
	// Without a ring, it still has the time it was logged.
	b := NewAuditor(zerolog.Nop())
	b.OnLog(func(e StoredEvent) { got = append(got, e) })
	b.Log(Event{Action: ActionCreate})
	if len(got) != 2 || got[1].Timestamp.IsZero() {
		t.Fatalf("listener got %+v, want a second event with its time", got)
	}
}

// A body that breaks off while its start is hashed reaches the handler
// with the same error, not as a shorter body.
func TestComputeBodyHash_KeepsTheReadError(t *testing.T) {
	t.Parallel()
	broken := errors.New("connection reset")
	req := httptest.NewRequest(http.MethodPost, "/api/v1/apply", io.MultiReader(strings.NewReader(`{"yaml":`), failingReader{broken}))
	if got := computeBodyHash(req); got != "" {
		t.Errorf("hash = %q for a body that broke off", got)
	}
	data, err := io.ReadAll(req.Body)
	if string(data) != `{"yaml":` || !errors.Is(err, broken) {
		t.Errorf("the handler read %q, %v; want the start and the error", data, err)
	}
}

// A change that goes on in the background is recorded when it starts,
// whatever the request then answers, and once more, with how long it took,
// when it ends; an end KubeGlass didn't see is recorded as unknown.
func TestAuditMiddleware_Background(t *testing.T) {
	t.Parallel()
	ring := NewRing(10)
	a := NewAuditor(zerolog.Nop()).WithRing(ring)
	changes := make(chan *Background, 1)
	handler := Middleware(a)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		Target(r.Context(), "shop", "web")
		b := Later(r.Context())
		b.Accepted()
		changes <- b
		// The request may answer before the change ends, or with its end.
		w.WriteHeader(http.StatusCreated)
	}))

	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/helm/releases", strings.NewReader(`{}`)))
	b := <-changes
	got := ring.Recent(0)
	if len(got) != 1 || got[0].Result != ResultAccepted || got[0].Name != "web" || got[0].Details["http_status_code"] != "202" || got[0].Details["request_body_sha256"] == "" {
		t.Fatalf("after the start: %+v", got)
	}
	time.Sleep(5 * time.Millisecond)
	b.Ended(http.StatusInternalServerError, "failed to install Helm release: boom")
	b.Ended(http.StatusOK, "")
	b.Unknown("too late")
	got = ring.Recent(0)
	if len(got) != 2 || got[1].Result != ResultFailure || got[1].ErrorMessage != "failed to install Helm release: boom" ||
		got[1].Details["http_status_code"] != "500" || got[1].Duration < 5*time.Millisecond || got[1].Namespace != "shop" {
		t.Fatalf("after the end: %+v", got)
	}

	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/helm/releases", strings.NewReader(`{}`)))
	(<-changes).Unknown("KubeGlass stopped while it ran")
	got = ring.Recent(0)
	if len(got) != 4 || got[3].Result != ResultUnknown || got[3].ErrorMessage != "KubeGlass stopped while it ran" || got[3].Details["http_status_code"] != "" {
		t.Errorf("unknown end: %+v", got)
	}

	// Refused before it started: recorded with its answer, as any request.
	refused := Middleware(a)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		Later(r.Context())
		w.WriteHeader(http.StatusBadRequest)
	}))
	refused.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/helm/releases", strings.NewReader(`{}`)))
	if got = ring.Recent(0); len(got) != 5 || got[4].Details["http_status_code"] != "400" || got[4].Result != ResultFailure {
		t.Errorf("events = %+v", got)
	}

	// Outside Middleware, Later's Background does nothing.
	none := Later(httptest.NewRequest(http.MethodPost, "/", nil).Context())
	none.Accepted()
	none.Ended(http.StatusOK, "")
}
