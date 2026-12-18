// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/rs/zerolog"
	"k8s.io/client-go/dynamic"

	"github.com/kubeglass/kubeglass/internal/audit"
	"github.com/kubeglass/kubeglass/internal/changes"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

// auditedRouter is router as the server runs it for alice on cluster prod:
// audited, with the audit log's changes going to the change log it returns.
func auditedRouter(t *testing.T, h *Handler, router http.Handler) (http.Handler, *audit.Ring, *changes.Manager) {
	t.Helper()
	ring := audit.NewRing(20)
	auditor := audit.NewAuditor(zerolog.Nop()).WithRing(ring)
	mgr := changes.NewManager(t.Context(), func(string) (dynamic.Interface, error) { return nil, errors.New("no recorder in this test") }, nil, zerolog.Nop())
	auditor.OnLog(AuditedChanges(mgr))
	audited := audit.Middleware(auditor)(router)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c := *h.kubeManager.Request(r.Context())
		c.Context = "prod"
		ctx := context.WithValue(k8s.WithClients(r.Context(), &c), middleware.ContextKeyUserID, "alice")
		audited.ServeHTTP(w, r.WithContext(ctx))
	}), ring, mgr
}

// A pod deleted through KubeGlass, which the recorder doesn't watch, is a
// change by the user who deleted it, with its kind.
func TestDeleteThroughKubeGlassIsAChangeByTheUser(t *testing.T) {
	t.Parallel()
	h, router := testFullAPIRouter(t, testK8sObjects()...)
	srv, _, mgr := auditedRouter(t, h, router)
	w := httptest.NewRecorder()
	srv.ServeHTTP(w, httptest.NewRequest(http.MethodDelete, "/api/v1/namespaces/default/pods/crashloop-pod", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("delete = %d %s", w.Code, w.Body)
	}
	got, _ := mgr.Log("prod").Query(changes.Filter{Resource: "pods"}, 10)
	if len(got) != 1 || got[0].Kind != "Pod" || got[0].Name != "crashloop-pod" || got[0].Namespace != "default" || got[0].User != "alice" || got[0].Action != "deleted" {
		t.Fatalf("changes = %+v, want alice's delete of the pod", got)
	}
}

// A Helm dry run changes nothing, so the audit log doesn't have it; an
// install names the release, which its path doesn't.
func TestHelmDryRunsAreNotAuditedAndInstallsNameTheRelease(t *testing.T) {
	t.Parallel()
	h, router := testFullAPIRouter(t, testK8sObjects()...)
	srv, ring, _ := auditedRouter(t, h, router)
	// A repository on this machine is refused before anything is installed, which is enough here.
	body := func(dryRun string) *strings.Reader {
		return strings.NewReader(`{"releaseName":"podinfo","namespace":"shop","chartName":"podinfo","repoURL":"http://127.0.0.1/charts","dryRun":` + dryRun + `}`)
	}
	srv.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/helm/releases", body("true")))
	srv.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPut, "/api/v1/helm/releases/shop/podinfo", body("true")))
	if events := ring.Recent(0); len(events) != 0 {
		t.Fatalf("audited %+v, want no dry runs", events)
	}
	srv.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/v1/helm/releases", body("false")))
	events := ring.Recent(0)
	if len(events) != 1 || events[0].Namespace != "shop" || events[0].Name != "podinfo" || events[0].Resource != "helm/releases" {
		t.Fatalf("audited %+v, want the install of shop/podinfo", events)
	}
}
