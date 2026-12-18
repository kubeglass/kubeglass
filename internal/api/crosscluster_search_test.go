// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

const searchKubeconfig = `apiVersion: v1
kind: Config
clusters:
- name: c
  cluster: {server: "https://127.0.0.1:1"}
users:
- name: token
  user: {token: abc}
- name: sso
  user:
    exec:
      apiVersion: client.authentication.k8s.io/v1
      command: kubelogin
contexts:
- name: plain
  context: {cluster: c, user: token}
- name: dead
  context: {cluster: c, user: token}
- name: sso
  context: {cluster: c, user: sso}
current-context: plain
`

// fakeAPIServer answers /healthz, an empty watch and a pod list with one
// pod, web-1; hits counts its requests.
func fakeAPIServer(t *testing.T, hits *atomic.Int32) *httptest.Server {
	t.Helper()
	return fakeAPIServerProbed(t, hits, new(atomic.Int32))
}

// fakeAPIServerProbed is fakeAPIServer that also counts the /healthz
// probes a search sends before it reads a cluster, in probes: the
// informers it started go on listing and watching in the background.
func fakeAPIServerProbed(t *testing.T, hits, probes *atomic.Int32) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Path == "/healthz" {
			probes.Add(1)
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/healthz":
			_, _ = io.WriteString(w, "ok")
		case r.URL.Query().Get("watch") == "true":
			w.WriteHeader(http.StatusOK)
		case r.URL.Path == "/api/v1/pods":
			_, _ = io.WriteString(w, `{"kind":"PodList","apiVersion":"v1","metadata":{"resourceVersion":"1"},"items":[{"metadata":{"name":"web-1","namespace":"shop","uid":"u1","resourceVersion":"1"}}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(func() {
		srv.CloseClientConnections()
		srv.Close()
	})
	return srv
}

func realClients(t *testing.T, host string) (kubernetes.Interface, dynamic.Interface) {
	t.Helper()
	cfg := &rest.Config{Host: host}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return cs, dyn
}

// Each cluster's entry says why it has no results: it didn't answer, it
// waits for a sign-in (which a search must not start), or it isn't in the
// kubeconfig. The one that answers has its pod.
func TestCrossClusterSearch_SaysWhyAClusterHasNoResults(t *testing.T) {
	// Not parallel: the kubeconfig comes from $KUBECONFIG.
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(searchKubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)

	var plainHits, ssoHits atomic.Int32
	h := testAPIHandler(t)
	cs, dyn := realClients(t, fakeAPIServer(t, &plainHits).URL)
	k8s.RegisterTestClusterClient(h.kubeManager, "plain", cs, dyn)
	cs, dyn = realClients(t, fakeAPIServer(t, &ssoHits).URL)
	k8s.RegisterTestClusterClient(h.kubeManager, "sso", cs, dyn)
	closed := httptest.NewServer(http.NotFoundHandler())
	closed.Close()
	cs, dyn = realClients(t, closed.URL)
	k8s.RegisterTestClusterClient(h.kubeManager, "dead", cs, dyn)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)

	rec := apiPost(t, mux, "/api/v1/cross-cluster/search", `{"query":"web","contexts":["plain","dead","sso","missing"],"resourceKinds":["Pod"]}`)
	requireStatus(t, rec, http.StatusOK)
	var res CrossClusterSearchResponse
	decodeAPIResponse(t, rec, &res)

	want := map[string]string{
		"plain":   "ok",
		"dead":    searchStatusNoAnswer,
		"sso":     searchStatusNotSignedIn,
		"missing": searchStatusNotInKubeconfig,
	}
	for name, status := range want {
		if got := res.ClusterStatus[name]; got != status {
			t.Errorf("%s: status %q, want %q", name, got, status)
		}
	}
	if len(res.Results) != 1 || res.Results[0].Cluster != "plain" || res.Results[0].Resource.Name != "web-1" {
		t.Errorf("results = %+v, want plain's web-1 only", res.Results)
	}
	if ssoHits.Load() != 0 {
		t.Errorf("the search reached the cluster that needs a sign-in %d times, want none", ssoHits.Load())
	}

	// Once someone opens it, its sign-in has been done and it is searched.
	h.kubeManager.MarkOpened("sso")
	rec = apiPost(t, mux, "/api/v1/cross-cluster/search", `{"query":"web","contexts":["sso"],"resourceKinds":["Pod"]}`)
	decodeAPIResponse(t, rec, &res)
	if res.ClusterStatus["sso"] != "ok" || !strings.HasPrefix(res.Results[0].Resource.Name, "web") {
		t.Errorf("after opening sso: %+v, want its web-1", res)
	}
}

// Signed in with a pasted token, another cluster's entry says the token is
// for another cluster, rather than that the cluster is unreachable.
func TestCrossClusterSearch_TokenForOtherCluster(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	k8s.RegisterTestClusterClient(h.kubeManager, "other-context", fake.NewClientset(), nil)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/cross-cluster/search", strings.NewReader(`{"query":"web","contexts":["other-context"]}`))
	req.Header.Set("Content-Type", "application/json")
	req = req.WithContext(k8s.WithUserToken(req.Context(), "secret", "test-context"))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	requireStatus(t, rec, http.StatusOK)
	var res CrossClusterSearchResponse
	decodeAPIResponse(t, rec, &res)
	if got := res.ClusterStatus["other-context"]; got != searchStatusTokenOther {
		t.Errorf("status %q, want %q", got, searchStatusTokenOther)
	}
}

// A cluster whose identity may list none of the kinds in every namespace
// (a token limited to one namespace) says so, instead of "ok" with
// nothing found.
func TestCrossClusterSearch_SaysWhenNothingMayBeListed(t *testing.T) {
	// Not parallel: the kubeconfig comes from $KUBECONFIG.
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(searchKubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			_, _ = io.WriteString(w, "ok")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403,"message":"pods is forbidden"}`)
	}))
	t.Cleanup(func() {
		srv.CloseClientConnections()
		srv.Close()
	})
	h := testAPIHandler(t)
	cs, dyn := realClients(t, srv.URL)
	k8s.RegisterTestClusterClient(h.kubeManager, "plain", cs, dyn)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)

	rec := apiPost(t, mux, "/api/v1/cross-cluster/search", `{"query":"web","contexts":["plain"],"resourceKinds":["Pod","Node"]}`)
	requireStatus(t, rec, http.StatusOK)
	var res CrossClusterSearchResponse
	decodeAPIResponse(t, rec, &res)
	if got := res.ClusterStatus["plain"]; got != searchStatusForbidden {
		t.Errorf("status %q, want %q", got, searchStatusForbidden)
	}
}

// Under Act As, another cluster is searched as the signed-in user, and
// what one user found there isn't what another acting as the same identity
// gets: alice may list its pods, bob may not.
func TestCrossClusterSearch_SearchesOtherClustersAsTheUser(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		as := r.Header.Get("Impersonate-User")
		switch {
		case as != "alice" && as != "bob":
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403}`)
		case r.URL.Path == "/healthz":
			_, _ = io.WriteString(w, "ok")
		case as == "bob":
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403,"message":"pods is forbidden"}`)
		case r.URL.Query().Get("watch") == "true":
			w.WriteHeader(http.StatusOK)
		case r.URL.Path == "/api/v1/pods":
			_, _ = io.WriteString(w, `{"kind":"PodList","apiVersion":"v1","metadata":{"resourceVersion":"1"},"items":[{"metadata":{"name":"web-1","namespace":"shop","uid":"u1","resourceVersion":"1"}}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(func() {
		srv.CloseClientConnections()
		srv.Close()
	})
	h := testAPIHandler(t)
	if err := k8s.RegisterTestCluster(h.kubeManager, "test-searched", &rest.Config{Host: srv.URL}); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	search := func(user string) CrossClusterSearchResponse {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/api/v1/cross-cluster/search", strings.NewReader(`{"query":"web","contexts":["test-searched"],"resourceKinds":["Pod"]}`))
		req.Header.Set("Content-Type", "application/json")
		req = req.WithContext(userActingAs(t, h.kubeManager, user, "system:serviceaccount:shop:viewer"))
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		requireStatus(t, rec, http.StatusOK)
		var res CrossClusterSearchResponse
		decodeAPIResponse(t, rec, &res)
		return res
	}
	if res := search("alice"); res.ClusterStatus["test-searched"] != "ok" || len(res.Results) != 1 {
		t.Fatalf("alice: %+v", res)
	}
	if res := search("bob"); res.ClusterStatus["test-searched"] != searchStatusForbidden || len(res.Results) != 0 {
		t.Fatalf("bob: %+v", res)
	}
}
