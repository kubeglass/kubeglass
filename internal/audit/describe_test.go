// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package audit

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/rs/zerolog"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

func TestDescribe(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		method, path, query string
		want                Event
	}{
		{"PUT", "/api/v1/namespaces/shop/deployments/web/scale", "", Event{Action: ActionScale, Resource: "deployments", Namespace: "shop", Name: "web"}},
		{"POST", "/api/v1/namespaces/shop/statefulsets/db/restart", "", Event{Action: ActionRestart, Resource: "statefulsets", Namespace: "shop", Name: "db"}},
		{"PUT", "/api/v1/namespaces/shop/configmaps/cfg/yaml", "", Event{Action: ActionUpdate, Resource: "configmaps", Namespace: "shop", Name: "cfg"}},
		{"DELETE", "/api/v1/namespaces/shop/pods/web-1", "", Event{Action: ActionDelete, Resource: "pods", Namespace: "shop", Name: "web-1"}},
		{"DELETE", "/api/v1/namespaces/shop/deployments/web", "group=apps", Event{Action: ActionDelete, APIGroup: "apps", Resource: "deployments", Namespace: "shop", Name: "web"}},
		{"DELETE", "/api/v1/namespaces/shop/configmaps/cfg", "group=_core", Event{Action: ActionDelete, Resource: "configmaps", Namespace: "shop", Name: "cfg"}},
		{"POST", "/api/v1/namespaces/shop/pods/web-1/eviction", "", Event{Action: "evict", Resource: "pods", Namespace: "shop", Name: "web-1"}},
		{"POST", "/api/v1/namespaces/shop/pods/web-1/files/upload", "", Event{Action: "upload", Resource: "pods", Namespace: "shop", Name: "web-1"}},
		{"POST", "/api/v1/namespaces/shop/pods/web-1/files/upload", "container=app&check=true", Event{Action: "upload_check", Resource: "pods", Namespace: "shop", Name: "web-1"}},
		{"POST", "/api/v1/namespaces/shop/pods/web-1/files/mkdir", "container=app&path=/tmp/site", Event{Action: "mkdir", Resource: "pods", Namespace: "shop", Name: "web-1"}},
		{"POST", "/api/v1/namespaces/shop/portforward", "", Event{Action: ActionPortForward, Resource: "pods", Namespace: "shop"}},
		{"DELETE", "/api/v1/cluster/clusterroles/viewer", "", Event{Action: ActionDelete, Resource: "clusterroles", Name: "viewer"}},
		{"PATCH", "/api/v1/namespaces/kube-system/metadata", "", Event{Action: ActionPatch, Resource: "namespaces", Name: "kube-system"}},
		{"POST", "/api/v1/nodes/n1/cordon", "", Event{Action: ActionCordon, Resource: "nodes", Name: "n1"}},
		{"POST", "/api/v1/nodes/n1/drain", "", Event{Action: ActionDrain, Resource: "nodes", Name: "n1"}},
		{"DELETE", "/api/v1/nodes/n1/drain", "", Event{Action: "cancel_drain", Resource: "nodes", Name: "n1"}},
		{"DELETE", "/api/v1/nodes/n1/taint/dedicated", "", Event{Action: "untaint", Resource: "nodes", Name: "n1"}},
		{"POST", "/api/v1/nodes/n1/shell", "", Event{Action: ActionExec, Resource: "nodes", Name: "n1"}},
		{"POST", "/api/v1/rollouts/shop/web/promote", "", Event{Action: "promote", APIGroup: "argoproj.io", Resource: "rollouts", Namespace: "shop", Name: "web"}},
		{"POST", "/api/v1/helm/releases/shop/web/rollback", "", Event{Action: ActionRollback, Resource: "helm/releases", Namespace: "shop", Name: "web"}},
		{"PUT", "/api/v1/helm/releases/shop/web", "", Event{Action: ActionUpdate, Resource: "helm/releases", Namespace: "shop", Name: "web"}},
		{"POST", "/api/v1/gitops/providers/apps/argocd/shop/sync", "", Event{Action: "sync", Resource: "gitops/apps", Namespace: "argocd", Name: "shop"}},
		{"POST", "/api/v1/apply", "", Event{Action: ActionApplyYAML, Resource: "apply"}},
		{"PUT", "/api/v1/settings", "", Event{Action: ActionUpdate, Resource: "settings"}},
		{"POST", "/api/v1/rbac/bindings", "", Event{Action: ActionCreate, Resource: "rbac/bindings"}},
	} {
		q, _ := url.ParseQuery(tc.query)
		if got := describe(tc.method, tc.path, q); got.Action != tc.want.Action || got.APIGroup != tc.want.APIGroup ||
			got.Resource != tc.want.Resource || got.Namespace != tc.want.Namespace || got.Name != tc.want.Name {
			t.Errorf("%s %s = %s %q %q %q %q, want %s %q %q %q %q", tc.method, tc.path,
				got.Action, got.APIGroup, got.Resource, got.Namespace, got.Name,
				tc.want.Action, tc.want.APIGroup, tc.want.Resource, tc.want.Namespace, tc.want.Name)
		}
	}
}

// Where each audited route's event lands, from a session on session-ctx:
// KubeGlass's own routes on no cluster, a cluster's settings on that
// cluster, and a cluster's objects, whatever their names, on the session's,
// also under a base path. "-" is no cluster, "" not audited.
func TestAuditRouteClusters(t *testing.T) {
	t.Parallel()
	const session, none, notAudited = "session-ctx", "-", ""
	routes := []struct{ route, want string }{
		{"DELETE /api/v1/alertmanager/silences/abc", session},
		{"DELETE /api/v1/cluster/clusterroles/x", session},
		{"DELETE /api/v1/cluster/clusterroles/settings", session},
		{"DELETE /api/v1/connect/clusters/prod", none},
		{"DELETE /api/v1/drift/policies/p1", none},
		{"DELETE /api/v1/helm/releases/shop/web", session},
		{"DELETE /api/v1/namespaces/shop/pods/web-1", session},
		{"DELETE /api/v1/namespaces/me/configmaps/settings", session},
		{"DELETE /api/v1/nodes/n1/drain", session},
		{"DELETE /api/v1/nodes/n1/taint/k", session},
		{"DELETE /api/v1/portforward/pf1", session},
		{"PATCH /api/v1/namespaces/shop/deployments/web/metadata", session},
		{"PATCH /api/v1/nodes/n1/metadata", session},
		// Labels on cluster-wide custom resources that share a name with a
		// KubeGlass route, such as Rancher's settings.management.cattle.io.
		{"PATCH /api/v1/settings/install-uuid/metadata", session},
		{"PATCH /api/v1/extensions/gardener-ext/metadata", session},
		{"PATCH /api/v1/drift/d1/metadata", session},
		{"PATCH /api/v1/contexts/c1/metadata", session},
		{"PATCH /api/v1/connect/c1/metadata", session},
		{"PATCH /api/v1/me/m1/metadata", session},
		{"POST /api/v1/alertmanager/silences", session},
		{"POST /api/v1/apply", session},
		{"POST /api/v1/authz/can-i", notAudited},
		{"POST /api/v1/connect/bootstrap", none},
		{"POST /api/v1/connect/bulk", none},
		{"POST /api/v1/connect/directory", none},
		{"POST /api/v1/connect/kubeconfig", none},
		{"POST /api/v1/connect/multi-kubeconfig", none},
		{"POST /api/v1/connect/serviceaccount", none},
		{"POST /api/v1/connect/sso", none},
		{"POST /api/v1/connect/sso/callback", none},
		{"POST /api/v1/connect/token", none},
		{"POST /api/v1/cross-cluster/compare", notAudited},
		{"POST /api/v1/diagnose", notAudited},
		{"POST /api/v1/drift/policies", none},
		{"POST /api/v1/drift/policies/p1/run", none},
		{"POST /api/v1/drift/scan", none},
		{"POST /api/v1/extensions/validate", notAudited},
		{"POST /api/v1/gitops/providers/apps/argocd/web/sync", session},
		{"POST /api/v1/gitops/providers/refresh", session},
		{"POST /api/v1/health-scan", notAudited},
		{"POST /api/v1/helm/releases", session},
		{"POST /api/v1/helm/releases/shop/web/rollback", session},
		{"POST /api/v1/helm/repos", none},
		{"POST /api/v1/helm/repos/update", none},
		{"POST /api/v1/manifests/fetch", notAudited},
		{"POST /api/v1/metrics/query", notAudited},
		{"POST /api/v1/namespaces/shop/configmaps/cfg/revert", session},
		{"POST /api/v1/namespaces/shop/cronjobs/backup/trigger", session},
		{"POST /api/v1/namespaces/shop/deployments/web/restart", session},
		{"POST /api/v1/namespaces/shop/pods/web-1/debug", session},
		{"POST /api/v1/namespaces/shop/pods/web-1/files/upload", session},
		{"POST /api/v1/namespaces/shop/portforward", session},
		{"POST /api/v1/nodes/n1/cordon", session},
		{"POST /api/v1/nodes/n1/shell", session},
		{"POST /api/v1/projects/apply", session},
		{"POST /api/v1/rbac/bindings", session},
		{"POST /api/v1/rbac/roles", session},
		{"POST /api/v1/rollouts/shop/web/promote", session},
		{"POST /api/v1/search", notAudited},
		{"POST /api/v1/settings/test-webhook", none},
		{"PUT /api/v1/cluster/nodes/n1/yaml", session},
		{"PUT /api/v1/cluster/settings/install-uuid/yaml", session},
		{"PUT /api/v1/contexts/prod/switch", none},
		{"PUT /api/v1/extensions/file", none},
		{"PUT /api/v1/helm/releases/shop/web", session},
		{"PUT /api/v1/me/clusters/prod", "prod"},
		{"PUT /api/v1/me/clusters/prod/namespaces", "prod"},
		{"PUT /api/v1/me/clusters/arn:aws:eks:eu-west-1:123:cluster%2Fshop/namespaces", "arn:aws:eks:eu-west-1:123:cluster/shop"},
		{"PUT /api/v1/namespaces/shop/deployments/web/scale", session},
		{"PUT /api/v1/namespaces/shop/deployments/web/yaml", session},
		{"PUT /api/v1/settings", none},
		{"PUT /api/v1/settings/clusters/prod", "prod"},
		{"PUT /api/v1/settings/clusters/arn:aws:eks:eu-west-1:123:cluster%2Fshop", "arn:aws:eks:eu-west-1:123:cluster/shop"},
	}
	where := func(prefix, route string) string {
		ring := NewRing(4)
		a := NewAuditor(zerolog.Nop()).WithRing(ring)
		h := Middleware(a)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }))
		if prefix != "" {
			h = http.StripPrefix(prefix, h)
		}
		method, path, _ := strings.Cut(route, " ")
		req := httptest.NewRequest(method, prefix+path, nil)
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: session, Config: &rest.Config{}}))
		h.ServeHTTP(httptest.NewRecorder(), req)
		events := ring.Recent(1)
		switch {
		case len(events) == 0:
			return notAudited
		case events[0].Context == "":
			return none
		}
		return events[0].Context
	}
	for _, tc := range routes {
		for _, prefix := range []string{"", "/kg"} {
			if got := where(prefix, tc.route); got != tc.want {
				t.Errorf("%s (base path %q): on %q, want %q", tc.route, prefix, got, tc.want)
			}
		}
	}
}

// The ring gets what changed and on which cluster, with the path kept.
func TestAuditMiddleware_DescribesTheChange(t *testing.T) {
	t.Parallel()
	ring := NewRing(4)
	a := NewAuditor(zerolog.Nop()).WithRing(ring)
	handler := Middleware(a)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusForbidden)
	}))
	req := httptest.NewRequest(http.MethodPut, "/api/v1/namespaces/shop/deployments/web/scale", nil)
	req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: "prod", Config: &rest.Config{}}))
	handler.ServeHTTP(httptest.NewRecorder(), req)

	events := ring.Recent(1)
	if len(events) != 1 {
		t.Fatalf("events = %v", events)
	}
	e := events[0]
	if e.Action != ActionScale || e.Resource != "deployments" || e.Namespace != "shop" || e.Name != "web" || e.Context != "prod" || e.Result != ResultDenied {
		t.Errorf("event = %+v", e.Event)
	}
	if e.Details["path"] != "/api/v1/namespaces/shop/deployments/web/scale" || e.Details["http_status_code"] != "403" {
		t.Errorf("details = %v", e.Details)
	}
}
