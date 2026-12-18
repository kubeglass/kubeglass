// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

// fakeAlertmanager serves the parts of the Alertmanager v2 API KubeGlass uses
// and records the requests it gets.
func fakeAlertmanager(t *testing.T, prefix string) (*httptest.Server, *[]string) {
	t.Helper()
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := strings.TrimPrefix(r.URL.Path, prefix)
		seen = append(seen, r.Method+" "+path)
		switch {
		case r.Method == http.MethodGet && path == "/api/v2/silences":
			_ = json.NewEncoder(w).Encode([]AlertSilence{{ID: "abc-123", Status: SilenceStatus{State: "active"}}})
		case r.Method == http.MethodPost && path == "/api/v2/silences":
			body, _ := io.ReadAll(r.Body)
			if !strings.Contains(string(body), `"matchers"`) {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			_, _ = w.Write([]byte(`{"silenceID":"new-1"}`))
		case r.Method == http.MethodDelete && strings.HasPrefix(path, "/api/v2/silence/"):
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && path == "/api/v2/status":
			_, _ = w.Write([]byte(`{"uptime":"2026-09-29T00:00:00Z","versionInfo":{"version":"0.28.1"},"cluster":{"status":"ready","peers":[{"address":"10.0.0.1:9094","name":"a"},{"address":"10.0.0.2:9094","name":"b"}]}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &seen
}

func do(t *testing.T, h *Handler, method, path, body string, vars map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if vars != nil {
		req = withPathValues(req, vars)
	}
	rec := httptest.NewRecorder()
	switch {
	case strings.HasSuffix(path, "/status"):
		h.handleAlertManagerStatus(rec, req)
	case method == http.MethodGet:
		h.handleListSilences(rec, req)
	case method == http.MethodPost:
		h.handleCreateSilence(rec, req)
	case method == http.MethodDelete:
		h.handleExpireSilence(rec, req)
	}
	return rec
}

func TestAlertmanager_NoneFound(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)

	rec := do(t, h, http.MethodGet, "/api/v1/alertmanager/status", "", nil)
	requireStatus(t, rec, http.StatusOK)
	var status struct{ Data AlertmanagerInfo }
	_ = json.NewDecoder(rec.Body).Decode(&status)
	if status.Data.Available {
		t.Error("available = true with no Alertmanager")
	}

	requireStatus(t, do(t, h, http.MethodGet, "/api/v1/alertmanager/silences", "", nil), http.StatusNotFound)
	requireStatus(t, do(t, h, http.MethodPost, "/api/v1/alertmanager/silences", `{"matchers":[{"name":"a","value":"b"}]}`, nil), http.StatusNotFound)
}

func TestAlertmanager_ConfiguredURL(t *testing.T) {
	t.Parallel()
	am, seen := fakeAlertmanager(t, "")
	h := testAPIHandler(t)
	h.config.AlertmanagerURL = am.URL + "/"

	requireStatus(t, do(t, h, http.MethodGet, "/api/v1/alertmanager/silences", "", nil), http.StatusOK)
	requireStatus(t, do(t, h, http.MethodPost, "/api/v1/alertmanager/silences", `{"matchers":[{"name":"alertname","value":"X","isEqual":true}]}`, nil), http.StatusCreated)
	requireStatus(t, do(t, h, http.MethodDelete, "/api/v1/alertmanager/silences/abc-123", "", map[string]string{"id": "abc-123"}), http.StatusOK)

	rec := do(t, h, http.MethodGet, "/api/v1/alertmanager/status", "", nil)
	var status struct{ Data AlertmanagerInfo }
	_ = json.NewDecoder(rec.Body).Decode(&status)
	want := AlertmanagerInfo{Available: true, Source: "configured", Version: "0.28.1", Uptime: "2026-09-29T00:00:00Z", ClusterStatus: "ready", Peers: 2}
	if status.Data != want {
		t.Errorf("status = %+v, want %+v", status.Data, want)
	}
	if len(*seen) != 4 {
		t.Errorf("upstream requests = %v, want 4", *seen)
	}
}

func TestAlertmanager_DiscoveredThroughServiceProxy(t *testing.T) {
	t.Parallel()
	const prefix = "/api/v1/namespaces/monitoring/services/alertmanager-operated:http-web/proxy"
	apiServer, seen := fakeAlertmanager(t, prefix)

	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{Name: "alertmanager-operated", Namespace: "monitoring", Labels: map[string]string{"operated-alertmanager": "true"}},
		Spec:       corev1.ServiceSpec{Ports: []corev1.ServicePort{{Name: "http-web", Port: 9093}}},
	}
	h := testAPIHandler(t, svc)
	k8s.SetTestRESTConfig(h.kubeManager, &rest.Config{Host: apiServer.URL})
	h.alertmanagerLocator = k8s.NewServiceLocator(h.kubeManager, k8s.AlertmanagerQuery, 5*time.Second)

	requireStatus(t, do(t, h, http.MethodGet, "/api/v1/alertmanager/silences", "", nil), http.StatusOK)

	rec := do(t, h, http.MethodGet, "/api/v1/alertmanager/status", "", nil)
	var status struct{ Data AlertmanagerInfo }
	_ = json.NewDecoder(rec.Body).Decode(&status)
	if !status.Data.Available || status.Data.Source != "discovered" || status.Data.Service != "monitoring/alertmanager-operated:http-web" {
		t.Errorf("status = %+v, want the discovered service", status.Data)
	}
	if len(*seen) != 2 || (*seen)[0] != "GET /api/v2/silences" {
		t.Errorf("requests through the proxy = %v", *seen)
	}
}

func TestAlertmanager_ValidatesInput(t *testing.T) {
	t.Parallel()
	am, seen := fakeAlertmanager(t, "")
	h := testAPIHandler(t)
	h.config.AlertmanagerURL = am.URL

	requireStatus(t, do(t, h, http.MethodPost, "/api/v1/alertmanager/silences", `{nope`, nil), http.StatusBadRequest)
	requireStatus(t, do(t, h, http.MethodPost, "/api/v1/alertmanager/silences", `{"matchers":[]}`, nil), http.StatusBadRequest)
	requireStatus(t, do(t, h, http.MethodDelete, "/api/v1/alertmanager/silences/x", "", map[string]string{"id": "../../status"}), http.StatusBadRequest)
	if len(*seen) != 0 {
		t.Errorf("invalid requests reached Alertmanager: %v", *seen)
	}
}

func TestAlertmanager_UpstreamErrors(t *testing.T) {
	t.Parallel()
	broken := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("boom"))
	}))
	t.Cleanup(broken.Close)
	h := testAPIHandler(t)
	h.config.AlertmanagerURL = broken.URL

	requireStatus(t, do(t, h, http.MethodGet, "/api/v1/alertmanager/silences", "", nil), http.StatusBadGateway)
	requireStatus(t, do(t, h, http.MethodPost, "/api/v1/alertmanager/silences", `{"matchers":[{"name":"a","value":"b"}]}`, nil), http.StatusBadGateway)

	rec := do(t, h, http.MethodGet, "/api/v1/alertmanager/status", "", nil)
	requireStatus(t, rec, http.StatusOK)
	var status struct{ Data AlertmanagerInfo }
	_ = json.NewDecoder(rec.Body).Decode(&status)
	if !status.Data.Available || status.Data.Error == "" {
		t.Errorf("status = %+v, want available with an error", status.Data)
	}
}

// upstreamCall is a request that reached the API server's service proxy.
type upstreamCall struct {
	method, path, impersonate, createdBy string
}

// proxyRecorder serves Alertmanager behind a service proxy prefix and
// records who each request came as. forbid lists the methods the API server
// refuses, as it does a user without that verb on services/proxy.
func proxyRecorder(t *testing.T, prefix string, forbid ...string) (*httptest.Server, *[]upstreamCall) {
	t.Helper()
	var calls []upstreamCall
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		call := upstreamCall{method: r.Method, path: strings.TrimPrefix(r.URL.Path, prefix), impersonate: r.Header.Get("Impersonate-User")}
		if r.Method == http.MethodPost {
			var body CreateSilenceRequest
			_ = json.NewDecoder(r.Body).Decode(&body)
			call.createdBy = body.CreatedBy
		}
		calls = append(calls, call)
		if slices.Contains(forbid, r.Method) {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"kind":"Status","status":"Failure","reason":"Forbidden","code":403,"message":"services \"alertmanager-operated:http-web\" is forbidden: User \"alice\" cannot create resource \"services/proxy\" in API group \"\" in the namespace \"monitoring\""}`))
			return
		}
		switch r.Method {
		case http.MethodGet:
			_, _ = w.Write([]byte(`[]`))
		case http.MethodPost:
			_, _ = w.Write([]byte(`{"silenceID":"new-1"}`))
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &calls
}

// silenceRequest is r from user, with the clients the middleware would give it:
// cfg's, which impersonate user.
func silenceRequest(r *http.Request, user string, cfg *rest.Config, groups ...string) *http.Request {
	ctx := context.WithValue(r.Context(), middleware.ContextKeyUserID, user)
	ctx = context.WithValue(ctx, middleware.ContextKeyUserGroups, groups)
	ctx = k8s.WithClients(ctx, &k8s.Clients{Context: "test-context", User: user, Config: cfg})
	return r.WithContext(ctx)
}

// Silences are created and expired as the user, through the service proxy
// with their identity, so their RBAC decides; reads stay KubeGlass's. The
// silence says who created it, whatever the request claims.
func TestAlertmanager_DiscoveredWritesGoAsTheUser(t *testing.T) {
	t.Parallel()
	const prefix = "/api/v1/namespaces/monitoring/services/alertmanager-operated:http-web/proxy"
	apiServer, calls := proxyRecorder(t, prefix)
	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{Name: "alertmanager-operated", Namespace: "monitoring", Labels: map[string]string{"operated-alertmanager": "true"}},
		Spec:       corev1.ServiceSpec{Ports: []corev1.ServicePort{{Name: "http-web", Port: 9093}}},
	}
	h := testAPIHandler(t, svc)
	h.config.AuthMode = "oidc"
	k8s.SetTestRESTConfig(h.kubeManager, &rest.Config{Host: apiServer.URL})
	h.alertmanagerLocator = k8s.NewServiceLocator(h.kubeManager, k8s.AlertmanagerQuery, 5*time.Second)
	alice := &rest.Config{Host: apiServer.URL, Impersonate: rest.ImpersonationConfig{UserName: "alice"}}

	rec := httptest.NewRecorder()
	h.handleListSilences(rec, silenceRequest(httptest.NewRequest(http.MethodGet, "/api/v1/alertmanager/silences", nil), "alice", alice))
	requireStatus(t, rec, http.StatusOK)

	rec = httptest.NewRecorder()
	body := `{"matchers":[{"name":"alertname","value":".+","isRegex":true,"isEqual":true}],"createdBy":"oncall-lead"}`
	h.handleCreateSilence(rec, silenceRequest(httptest.NewRequest(http.MethodPost, "/api/v1/alertmanager/silences", strings.NewReader(body)), "alice", alice))
	requireStatus(t, rec, http.StatusCreated)

	rec = httptest.NewRecorder()
	h.handleExpireSilence(rec, withPathValues(silenceRequest(httptest.NewRequest(http.MethodDelete, "/api/v1/alertmanager/silences/abc-123", nil), "alice", alice), map[string]string{"id": "abc-123"}))
	requireStatus(t, rec, http.StatusOK)

	want := []upstreamCall{
		{method: http.MethodGet, path: "/api/v2/silences"},
		{method: http.MethodPost, path: "/api/v2/silences", impersonate: "alice", createdBy: "alice"},
		{method: http.MethodDelete, path: "/api/v2/silence/abc-123", impersonate: "alice"},
	}
	if !slices.Equal(*calls, want) {
		t.Errorf("requests through the proxy = %+v\nwant %+v", *calls, want)
	}
}

// When the API server's proxy refuses the user, they get a 403 that says
// which permission is missing, not a 502 blaming Alertmanager.
func TestAlertmanager_ProxyRefusalIsForbidden(t *testing.T) {
	t.Parallel()
	const prefix = "/api/v1/namespaces/monitoring/services/alertmanager-operated:http-web/proxy"
	apiServer, _ := proxyRecorder(t, prefix, http.MethodPost, http.MethodDelete)
	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{Name: "alertmanager-operated", Namespace: "monitoring", Labels: map[string]string{"operated-alertmanager": "true"}},
		Spec:       corev1.ServiceSpec{Ports: []corev1.ServicePort{{Name: "http-web", Port: 9093}}},
	}
	h := testAPIHandler(t, svc)
	h.config.AuthMode = "oidc"
	k8s.SetTestRESTConfig(h.kubeManager, &rest.Config{Host: apiServer.URL})
	h.alertmanagerLocator = k8s.NewServiceLocator(h.kubeManager, k8s.AlertmanagerQuery, 5*time.Second)
	viewer := &rest.Config{Host: apiServer.URL, Impersonate: rest.ImpersonationConfig{UserName: "viewer"}}

	rec := httptest.NewRecorder()
	h.handleCreateSilence(rec, silenceRequest(httptest.NewRequest(http.MethodPost, "/api/v1/alertmanager/silences", strings.NewReader(`{"matchers":[{"name":"a","value":"b"}]}`)), "viewer", viewer))
	requireStatus(t, rec, http.StatusForbidden)
	if !strings.Contains(rec.Body.String(), "create on services/proxy for monitoring/alertmanager-operated") {
		t.Errorf("body = %s, want the missing permission", rec.Body.String())
	}

	rec = httptest.NewRecorder()
	h.handleExpireSilence(rec, withPathValues(silenceRequest(httptest.NewRequest(http.MethodDelete, "/api/v1/alertmanager/silences/abc-123", nil), "viewer", viewer), map[string]string{"id": "abc-123"}))
	requireStatus(t, rec, http.StatusForbidden)
	if !strings.Contains(rec.Body.String(), "delete on services/proxy") {
		t.Errorf("body = %s, want the missing permission", rec.Body.String())
	}
}

// A configured Alertmanager URL has no Kubernetes object to check access
// against: only KubeGlass admins change silences there. Everyone who may
// read them still does.
func TestAlertmanager_ConfiguredURLWritesNeedAdmin(t *testing.T) {
	t.Parallel()
	am, calls := proxyRecorder(t, "")
	h := testAPIHandler(t)
	h.config.AlertmanagerURL = am.URL
	h.config.AuthMode, h.config.AdminGroups = "oidc", "sre"
	cfg := &rest.Config{Host: "https://localhost:6443"}
	silence := `{"matchers":[{"name":"alertname","value":"X","isEqual":true}],"createdBy":"someone-else"}`

	rec := httptest.NewRecorder()
	h.handleCreateSilence(rec, silenceRequest(httptest.NewRequest(http.MethodPost, "/api/v1/alertmanager/silences", strings.NewReader(silence)), "alice", cfg))
	requireStatus(t, rec, http.StatusForbidden)
	rec = httptest.NewRecorder()
	h.handleExpireSilence(rec, withPathValues(silenceRequest(httptest.NewRequest(http.MethodDelete, "/api/v1/alertmanager/silences/abc-123", nil), "alice", cfg), map[string]string{"id": "abc-123"}))
	requireStatus(t, rec, http.StatusForbidden)
	if len(*calls) != 0 {
		t.Fatalf("a non-admin's writes reached Alertmanager: %+v", *calls)
	}

	rec = httptest.NewRecorder()
	h.handleListSilences(rec, silenceRequest(httptest.NewRequest(http.MethodGet, "/api/v1/alertmanager/silences", nil), "alice", cfg))
	requireStatus(t, rec, http.StatusOK)

	rec = httptest.NewRecorder()
	h.handleCreateSilence(rec, silenceRequest(httptest.NewRequest(http.MethodPost, "/api/v1/alertmanager/silences", strings.NewReader(silence)), "root", cfg, "sre"))
	requireStatus(t, rec, http.StatusCreated)
	if last := (*calls)[len(*calls)-1]; last.createdBy != "root" {
		t.Errorf("createdBy = %q, want the admin who made it", last.createdBy)
	}
}

// Act As shows in createdBy, next to who did it.
func TestAlertmanager_CreatedByNamesActAs(t *testing.T) {
	t.Parallel()
	am, calls := proxyRecorder(t, "")
	h := testAPIHandler(t)
	h.config.AlertmanagerURL = am.URL

	handler := middleware.ImpersonationMiddleware(http.HandlerFunc(h.handleCreateSilence))
	req := silenceRequest(httptest.NewRequest(http.MethodPost, "/api/v1/alertmanager/silences", strings.NewReader(`{"matchers":[{"name":"a","value":"b"}]}`)), "local-user", &rest.Config{})
	// On the session's cluster the request's clients act as bob.
	req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: "test-context", User: "bob", ActAs: true, Config: &rest.Config{}}))
	req.Header.Set("X-Impersonate-User", "bob")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	requireStatus(t, rec, http.StatusCreated)
	if got := (*calls)[0].createdBy; got != "kubeglass as bob" {
		t.Errorf("createdBy = %q, want kubeglass as bob", got)
	}
}
