// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package audit

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

// A change made with Act As is recorded with the identity it was made as,
// beside the signed-in user, as the API server's audit log records an
// impersonated user. Act As applies on the session's cluster only (the
// clients say whether they act as it), so a change on another cluster is
// the user's own and names nobody.
func TestAuditMiddleware_RecordsActAs(t *testing.T) {
	t.Parallel()
	for _, actAs := range []bool{true, false} {
		var buf bytes.Buffer
		ring := NewRing(10)
		a := NewAuditor(testLogger(&buf)).WithRing(ring)
		recorded := Middleware(a)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }))
		// The server's order: Act As, then the request's clients, then the audit.
		withClients := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			recorded.ServeHTTP(w, r.WithContext(k8s.WithClients(r.Context(), &k8s.Clients{Context: "prod", ActAs: actAs})))
		})
		handler := middleware.ImpersonationMiddleware(withClients)
		req := httptest.NewRequest(http.MethodDelete, "/api/v1/namespaces/shop/configmaps/settings", nil)
		req = req.WithContext(context.WithValue(req.Context(), middleware.ContextKeyUserID, "alice"))
		req.Header.Set("X-Impersonate-User", "bob")
		req.Header.Set("X-Impersonate-Group", "developers")
		handler.ServeHTTP(httptest.NewRecorder(), req)

		events := ring.Recent(0)
		if len(events) != 1 || events[0].UserID != "alice" {
			t.Fatalf("Act As %v: events %+v", actAs, events)
		}
		e, log := events[0], buf.String()
		if actAs {
			if e.ActAsUser != "bob" || !slices.Equal(e.ActAsGroups, []string{"developers"}) {
				t.Errorf("acting as bob: recorded as %q %v", e.ActAsUser, e.ActAsGroups)
			}
			if !strings.Contains(log, `"act_as_user":"bob"`) || !strings.Contains(log, `"act_as_groups":["developers"]`) {
				t.Errorf("acting as bob: log %s", log)
			}
		} else if e.ActAsUser != "" || e.ActAsGroups != nil || strings.Contains(log, "act_as") {
			t.Errorf("on another cluster: recorded as %q %v, log %s", e.ActAsUser, e.ActAsGroups, log)
		}
	}
}

// Act As is how the session's cluster authorizes changes to its objects.
// KubeGlass's own changes, its settings and a cluster's settings among
// them, aren't the cluster's to authorize: they record no Act As.
func TestAuditMiddleware_NoActAsOnKubeGlassOwnChanges(t *testing.T) {
	t.Parallel()
	for path, cluster := range map[string]string{
		"/api/v1/settings":                  "",
		"/api/v1/helm/repos":                "",
		"/api/v1/settings/clusters/staging": "staging",
		"/api/v1/settings/clusters/prod":    "prod",
		"/api/v1/me/clusters/prod":          "prod",
	} {
		var buf bytes.Buffer
		ring := NewRing(10)
		a := NewAuditor(testLogger(&buf)).WithRing(ring)
		recorded := Middleware(a)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }))
		withClients := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			recorded.ServeHTTP(w, r.WithContext(k8s.WithClients(r.Context(), &k8s.Clients{Context: "prod", ActAs: true})))
		})
		handler := middleware.ImpersonationMiddleware(withClients)
		method := http.MethodPut
		if path == "/api/v1/helm/repos" {
			method = http.MethodPost
		}
		req := httptest.NewRequest(method, path, nil)
		req = req.WithContext(context.WithValue(req.Context(), middleware.ContextKeyUserID, "alice"))
		req.Header.Set("X-Impersonate-User", "bob")
		handler.ServeHTTP(httptest.NewRecorder(), req)

		events := ring.Recent(0)
		if len(events) != 1 {
			t.Fatalf("%s: events %+v", path, events)
		}
		e := events[0]
		if e.UserID != "alice" || e.Context != cluster || e.ActAsUser != "" || e.ActAsGroups != nil || strings.Contains(buf.String(), "act_as") {
			t.Errorf("%s: recorded %q as %q %v on %q, want alice as nobody on %q", path, e.UserID, e.ActAsUser, e.ActAsGroups, e.Context, cluster)
		}
	}
}
