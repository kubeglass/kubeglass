// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// podServer is an API server with one pod, named pod.
func podServer(t *testing.T, pod string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/healthz":
			_, _ = io.WriteString(w, "ok")
		case r.URL.Query().Get("watch") == "true":
			w.WriteHeader(http.StatusOK)
		case r.URL.Path == "/api/v1/pods":
			_, _ = fmt.Fprintf(w, `{"kind":"PodList","apiVersion":"v1","metadata":{"resourceVersion":"1"},"items":[{"metadata":{"name":%q,"namespace":"shop","uid":"u-%s","resourceVersion":"1"}}]}`, pod, pod)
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

// A search's answer was kept for 15 seconds by the contexts' names: with a
// context pointed at another cluster meanwhile, the old cluster's results
// came back. It is kept for the clients each context has.
func TestCrossClusterSearch_NewClientsSearchAgain(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	search := func() string {
		t.Helper()
		rec := apiPost(t, mux, "/api/v1/cross-cluster/search", `{"query":"web","contexts":["moved"],"resourceKinds":["Pod"]}`)
		requireStatus(t, rec, http.StatusOK)
		var res CrossClusterSearchResponse
		decodeAPIResponse(t, rec, &res)
		if len(res.Results) != 1 {
			t.Fatalf("results %+v, want one pod", res)
		}
		return res.Results[0].Resource.Name
	}
	cs, dyn := realClients(t, podServer(t, "web-old").URL)
	k8s.RegisterTestClusterClient(h.kubeManager, "moved", cs, dyn)
	if got := search(); got != "web-old" {
		t.Fatalf("found %s, want web-old", got)
	}
	// The context now names another cluster, and has new clients.
	k8s.UnregisterTestClusterClient(h.kubeManager, "moved")
	cs, dyn = realClients(t, podServer(t, "web-new").URL)
	k8s.RegisterTestClusterClient(h.kubeManager, "moved", cs, dyn)
	if got := search(); got != "web-new" {
		t.Errorf("found %s after the context moved, want the new cluster's web-new", got)
	}
}

// A health scan was kept for a minute by the context's name, so a context
// pointed at another cluster showed the old cluster's health. It is kept
// for the clients it ran with.
func TestHealthScan_NewClientsScanAgain(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset()
	var podLists int
	cs.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		podLists++
		return false, nil, nil
	})
	km := k8s.NewTestKubeManager(cs, nil)
	mux := http.NewServeMux()
	NewHealthScanHandler(km).RegisterRoutes(mux)
	scan := func() {
		t.Helper()
		requireStatus(t, apiGet(t, mux, "/api/v1/health-scan?namespace=shop-new-clients"), http.StatusOK)
	}
	scan()
	before := podLists
	scan()
	if podLists != before {
		t.Fatalf("a second scan listed pods again (%d, were %d), want it kept", podLists, before)
	}
	k8s.SetTestRESTConfig(km, &rest.Config{Host: "https://localhost:6443"}) // the context's clients built again
	scan()
	if podLists == before {
		t.Error("the scan after the clients were built again came from the cache")
	}
}

// The first repeat of a search always missed the cache: the key named a
// context with no clients yet by the kubeconfig's read count, the search
// then built its clients, and the next request named them by their ID. The
// clients are taken before the cache is asked, so the repeat finds it.
// A search that reads the cluster probes it first; the pod informer the
// first search started lists and watches again on its own meanwhile, so
// the test counts the probes.
func TestCrossClusterSearch_FirstRepeatHitsTheCache(t *testing.T) {
	// Not parallel: the kubeconfig comes from $KUBECONFIG.
	var hits, probes atomic.Int32
	srv := fakeAPIServerProbed(t, &hits, &probes)
	path := filepath.Join(t.TempDir(), "config")
	kubeconfig := "apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster: {server: \"" + srv.URL + "\"}\nusers:\n- name: u\n  user: {token: abc}\n" +
		"contexts:\n- name: fresh-search\n  context: {cluster: c, user: u}\ncurrent-context: fresh-search\n"
	if err := os.WriteFile(path, []byte(kubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	h := testAPIHandler(t) // its registry has no clients for fresh-search
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	search := func() {
		t.Helper()
		rec := apiPost(t, mux, "/api/v1/cross-cluster/search", `{"query":"web-first-repeat","contexts":["fresh-search"],"resourceKinds":["Pod"]}`)
		requireStatus(t, rec, http.StatusOK)
	}
	search()
	after := probes.Load()
	if after == 0 || hits.Load() == 0 {
		t.Fatal("the first search didn't reach the cluster")
	}
	search()
	if n := probes.Load(); n != after {
		t.Errorf("the first repeat reached the cluster again (%d probes, were %d), want the cached answer", n, after)
	}
}
