// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/rs/zerolog"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/metrics"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/store"
)

type clusterSettingsEnv struct {
	router  *http.ServeMux
	server  *config.ClusterSettingsStore
	prom    *metrics.ClusterPrometheus
	admin   bool
	canEdit bool
}

func newClusterSettingsEnv(t *testing.T, perUser bool) *clusterSettingsEnv {
	t.Helper()
	env := &clusterSettingsEnv{router: http.NewServeMux(), server: config.NewClusterSettingsStore(t.TempDir()), admin: true, canEdit: true}
	env.prom = metrics.NewClusterPrometheus(t.Context(), func(c string) string { return env.server.Get(c).PrometheusURL }, zerolog.Nop())
	var users *store.Store
	if perUser {
		s, err := store.Open(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = s.Close() })
		users = s
	}
	NewClusterSettingsHandler(env.server, users, env.prom, func() bool { return env.canEdit }, func(string, []string) bool { return env.admin }).RegisterRoutes(env.router)
	return env
}

func (env *clusterSettingsEnv) do(t *testing.T, method, path, user, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req = req.WithContext(context.WithValue(req.Context(), middleware.ContextKeyUserID, user))
	rec := httptest.NewRecorder()
	env.router.ServeHTTP(rec, req)
	return rec
}

func settingsData[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var resp struct{ Data T }
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	return resp.Data
}

func TestMyClusterSettings_BrowserKeepsThemInLocalMode(t *testing.T) {
	env := newClusterSettingsEnv(t, false)
	rec := env.do(t, http.MethodGet, "/api/v1/me/clusters", "local-user", "")
	if got := settingsData[MyClusterSettings](t, rec); got.Storage != "browser" || len(got.Clusters) != 0 {
		t.Errorf("GET = %+v, want storage browser", got)
	}
	if rec := env.do(t, http.MethodPut, "/api/v1/me/clusters/prod", "local-user", `{"color":"red"}`); rec.Code != http.StatusConflict {
		t.Errorf("PUT in browser mode = %d, want 409", rec.Code)
	}
}

func TestMyClusterSettings_PerUserOnTheServer(t *testing.T) {
	env := newClusterSettingsEnv(t, true)
	// A context name with a slash, as EKS has, arrives path-escaped.
	path := "/api/v1/me/clusters/" + url.PathEscape("arn:aws:eks:eu-west-1:1:cluster/shop")
	rec := env.do(t, http.MethodPut, path, "alice", `{"displayName":"  Shop EU ","defaultNamespace":"shop","production":true,"color":"blue","allowedNamespaces":["shop","api","shop"]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT = %d %s", rec.Code, rec.Body)
	}
	if rec := env.do(t, http.MethodPut, "/api/v1/me/clusters/prod", "bob", `{"readOnly":true}`); rec.Code != http.StatusOK {
		t.Fatalf("PUT bob = %d %s", rec.Code, rec.Body)
	}

	alice := settingsData[MyClusterSettings](t, env.do(t, http.MethodGet, "/api/v1/me/clusters", "alice", ""))
	shop := alice.Clusters["arn:aws:eks:eu-west-1:1:cluster/shop"]
	if alice.Storage != "server" || alice.User != "alice" || shop.DisplayName != "Shop EU" || shop.Production == nil || !*shop.Production ||
		strings.Join(shop.AllowedNamespaces, ",") != "api,shop" || len(alice.Clusters) != 1 {
		t.Errorf("alice = %+v", alice)
	}
	bob := settingsData[MyClusterSettings](t, env.do(t, http.MethodGet, "/api/v1/me/clusters", "bob", ""))
	if !bob.Clusters["prod"].ReadOnly || len(bob.Clusters) != 1 {
		t.Errorf("bob = %+v", bob)
	}

	// An empty object takes the cluster's settings away.
	if rec := env.do(t, http.MethodPut, "/api/v1/me/clusters/prod", "bob", `{}`); rec.Code != http.StatusOK {
		t.Fatal(rec.Code)
	}
	if bob := settingsData[MyClusterSettings](t, env.do(t, http.MethodGet, "/api/v1/me/clusters", "bob", "")); len(bob.Clusters) != 0 {
		t.Errorf("after clearing, bob = %+v", bob)
	}
}

func TestMyClusterSettings_Validation(t *testing.T) {
	env := newClusterSettingsEnv(t, true)
	for _, body := range []string{
		`{"defaultNamespace":"Not_A_Namespace"}`,
		`{"color":"#ff0000"}`,
		`{"displayName":"two\nlines"}`,
		`{"displayName":"` + strings.Repeat("x", 101) + `"}`,
		`{"allowedNamespaces":["ok","no way"]}`,
		`not json`,
	} {
		if rec := env.do(t, http.MethodPut, "/api/v1/me/clusters/prod", "alice", body); rec.Code != http.StatusBadRequest {
			t.Errorf("PUT %s = %d, want 400", body, rec.Code)
		}
	}
	if rec := env.do(t, http.MethodPut, "/api/v1/me/clusters/"+url.PathEscape("bad\nname"), "alice", `{}`); rec.Code != http.StatusBadRequest {
		t.Errorf("a bad context name = %d, want 400", rec.Code)
	}
}

// localNamespacesEnv is local mode: the browser keeps the settings and
// tells the server the namespaces the user works in. changed are the
// clusters the handler said changed.
func localNamespacesEnv(t *testing.T) (*clusterSettingsEnv, *[]string) {
	t.Helper()
	env := &clusterSettingsEnv{router: http.NewServeMux(), server: config.NewClusterSettingsStore(t.TempDir()), admin: true, canEdit: true}
	s, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	var changed []string
	NewClusterSettingsHandler(env.server, nil, nil, nil, nil).
		WithLocalNamespaces(s, func(cluster string) { changed = append(changed, cluster) }).
		RegisterRoutes(env.router)
	return env, &changed
}

func TestMyNamespaces_KeptInLocalMode(t *testing.T) {
	env, changed := localNamespacesEnv(t)
	rec := env.do(t, http.MethodGet, "/api/v1/me/clusters", "", "")
	if !strings.Contains(rec.Body.String(), `"namespaces":{}`) {
		t.Fatalf("GET says the server takes them: %s", rec.Body)
	}
	path := "/api/v1/me/clusters/" + url.PathEscape("arn:aws:eks:eu-west-1:1:cluster/shop") + "/namespaces"
	rec = env.do(t, http.MethodPut, path, "", `{"namespaces":["shop","pay","shop"]}`)
	if got := settingsData[MyNamespaces](t, rec); rec.Code != http.StatusOK || strings.Join(got.Namespaces, ",") != "shop,pay" {
		t.Fatalf("PUT = %d %+v", rec.Code, got)
	}
	got := settingsData[MyClusterSettings](t, env.do(t, http.MethodGet, "/api/v1/me/clusters", "", ""))
	if got.Storage != "browser" || len(got.Clusters) != 0 || strings.Join(got.Namespaces["arn:aws:eks:eu-west-1:1:cluster/shop"], ",") != "shop,pay" {
		t.Errorf("GET = %+v", got)
	}
	if strings.Join(*changed, " ") != "arn:aws:eks:eu-west-1:1:cluster/shop" {
		t.Errorf("told %v", *changed)
	}

	// The same again tells the recorder nothing; an empty list removes them.
	env.do(t, http.MethodPut, path, "", `{"namespaces":["shop","pay"]}`)
	if len(*changed) != 1 {
		t.Errorf("the same namespaces again told %v", *changed)
	}
	if rec := env.do(t, http.MethodPut, path, "", `{"namespaces":[]}`); rec.Code != http.StatusOK || len(*changed) != 2 {
		t.Fatalf("remove = %d, told %v", rec.Code, *changed)
	}
	if got := settingsData[MyClusterSettings](t, env.do(t, http.MethodGet, "/api/v1/me/clusters", "", "")); len(got.Namespaces) != 0 {
		t.Errorf("after removing, GET = %+v", got)
	}
}

// Garbage and long lists are refused, and nothing is kept or told.
func TestMyNamespaces_Validation(t *testing.T) {
	env, changed := localNamespacesEnv(t)
	many := make([]string, store.MaxLocalNamespaces+1)
	for i := range many {
		many[i] = fmt.Sprintf(`"ns%d"`, i)
	}
	for _, body := range []string{
		`{"namespaces":["ok","Not_A_Namespace"]}`,
		`{"namespaces":["ok",""]}`,
		`{"namespaces":["` + strings.Repeat("a", 64) + `"]}`,
		`{"namespaces":[` + strings.Join(many, ",") + `]}`,
		`{"namespaces":"shop"}`,
		`not json`,
	} {
		if rec := env.do(t, http.MethodPut, "/api/v1/me/clusters/prod/namespaces", "", body); rec.Code != http.StatusBadRequest {
			t.Errorf("PUT %.60s = %d, want 400", body, rec.Code)
		}
	}
	if rec := env.do(t, http.MethodPut, "/api/v1/me/clusters/"+url.PathEscape("bad\nname")+"/namespaces", "", `{"namespaces":["a"]}`); rec.Code != http.StatusBadRequest {
		t.Errorf("a bad context name = %d, want 400", rec.Code)
	}
	if got := settingsData[MyClusterSettings](t, env.do(t, http.MethodGet, "/api/v1/me/clusters", "", "")); len(got.Namespaces) != 0 || len(*changed) != 0 {
		t.Errorf("kept %v, told %v", got.Namespaces, *changed)
	}
}

// Where several people sign in, the server doesn't take them, and no
// user's GET carries namespaces another named.
func TestMyNamespaces_OnlyInLocalMode(t *testing.T) {
	for _, perUser := range []bool{true, false} {
		env := newClusterSettingsEnv(t, perUser)
		if rec := env.do(t, http.MethodPut, "/api/v1/me/clusters/prod/namespaces", "alice", `{"namespaces":["shop"]}`); rec.Code != http.StatusConflict {
			t.Errorf("perUser %v: PUT = %d, want 409", perUser, rec.Code)
		}
		if rec := env.do(t, http.MethodGet, "/api/v1/me/clusters", "bob", ""); strings.Contains(rec.Body.String(), `"namespaces"`) {
			t.Errorf("perUser %v: GET = %s", perUser, rec.Body)
		}
	}
}

func TestServerClusterSettings_AdminsSetPrometheus(t *testing.T) {
	env := newClusterSettingsEnv(t, false)
	env.admin = false
	if rec := env.do(t, http.MethodPut, "/api/v1/settings/clusters/prod", "bob", `{"prometheus_url":"http://prom:9090"}`); rec.Code != http.StatusForbidden {
		t.Errorf("a non-admin's PUT = %d, want 403", rec.Code)
	}
	if got := settingsData[ServerClusterSettings](t, env.do(t, http.MethodGet, "/api/v1/settings/clusters", "bob", "")); got.Editable {
		t.Error("a non-admin can't edit")
	}

	env.admin = true
	env.canEdit = false
	if rec := env.do(t, http.MethodPut, "/api/v1/settings/clusters/prod", "admin", `{"prometheus_url":"http://prom:9090"}`); rec.Code != http.StatusForbidden {
		t.Errorf("a PUT the operator doesn't allow = %d, want 403", rec.Code)
	}

	env.canEdit = true
	if rec := env.do(t, http.MethodPut, "/api/v1/settings/clusters/prod", "admin", `{"prometheus_url":"gopher://x"}`); rec.Code != http.StatusBadRequest {
		t.Errorf("a bad URL = %d, want 400", rec.Code)
	}
	rec := env.do(t, http.MethodPut, "/api/v1/settings/clusters/prod", "admin", `{"prometheus_url":"http://prom:9090/"}`)
	got := settingsData[ServerClusterSettings](t, rec)
	if rec.Code != http.StatusOK || !got.Editable || got.Clusters["prod"].PrometheusURL != "http://prom:9090" {
		t.Fatalf("PUT = %d %+v", rec.Code, got)
	}
	if prom, info := env.prom.For("prod"); prom == nil || info.Location != "http://prom:9090" {
		t.Errorf("the new URL should be used at once, got %v %+v", prom, info)
	}
}

// A cluster with a Prometheus URL of its own answers PromQL from it, even
// when it isn't the cluster KubeGlass started on.
func TestPromQuery_ClusterOwnPrometheus(t *testing.T) {
	prom := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/query" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"vector","result":[{"metric":{"job":"own"},"value":[1700000000,"1"]}]}}`))
	}))
	defer prom.Close()

	env := newClusterSettingsEnv(t, false)
	if err := env.server.Set("other", config.ClusterServerSettings{PrometheusURL: prom.URL}); err != nil {
		t.Fatal(err)
	}
	h, router := testAPIRouter(t)
	NewPromQueryHandler(stubMetricsProvider{}).WithCurrentContext(h.kubeManager.CurrentContext).WithClusterPrometheus(env.prom).RegisterRoutes(router)

	query := func(cluster string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/metrics/query", strings.NewReader(`{"query":"up"}`))
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: cluster}))
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}
	if rec := query("other"); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"own"`) {
		t.Errorf("PromQL on a cluster with its own Prometheus: %d %s", rec.Code, rec.Body)
	}
	if rec := query("third"); rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "prometheus_other_cluster") {
		t.Errorf("PromQL on a cluster without one: %d %s", rec.Code, rec.Body)
	}

	// clusterPrometheus, which usage history reads, finds it too.
	h.clusterProm = env.prom
	ctx := k8s.WithClients(t.Context(), &k8s.Clients{Context: "other"})
	if pc, info := h.clusterPrometheus(ctx); pc == nil || info.Location != prom.URL {
		t.Errorf("clusterPrometheus = %v %+v", pc, info)
	}
}
