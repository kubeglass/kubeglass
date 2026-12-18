// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// A user who may list pods only in namespace shop, the case allowed
// namespaces are for: the palette's search of every cluster said "you may
// not list these kinds here" for the cluster whose pods its search of
// that one cluster had just found. The search of every cluster now looks
// in the namespaces sent, as the search of one does, and says where.
func TestCrossClusterSearch_LooksInTheNamespacesSent(t *testing.T) {
	// Not parallel: the kubeconfig comes from $KUBECONFIG.
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(searchKubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/healthz":
			_, _ = io.WriteString(w, "ok")
		case "/api/v1/namespaces/shop/pods":
			_, _ = io.WriteString(w, `{"kind":"PodList","apiVersion":"v1","metadata":{"resourceVersion":"1"},"items":[{"metadata":{"name":"web-1","namespace":"shop","uid":"u1","resourceVersion":"1"}}]}`)
		default:
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403,"message":"pods is forbidden: list only in shop"}`)
		}
	}))
	t.Cleanup(srv.Close)

	h := testAPIHandler(t)
	k8s.DisableListCacheForTest(h.kubeManager)
	cs, dyn := realClients(t, srv.URL)
	k8s.RegisterTestClusterClient(h.kubeManager, "plain", cs, dyn)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)

	search := func(body string) CrossClusterSearchResponse {
		t.Helper()
		rec := apiPost(t, mux, "/api/v1/cross-cluster/search", body)
		requireStatus(t, rec, http.StatusOK)
		var res CrossClusterSearchResponse
		decodeAPIResponse(t, rec, &res)
		return res
	}

	// Without namespaces, nowhere it may list pods: said so, as before.
	res := search(`{"query":"web","contexts":["plain"],"resourceKinds":["Pod"]}`)
	if res.ClusterStatus["plain"] != searchStatusForbidden || len(res.Results) != 0 {
		t.Fatalf("without namespaces: %+v", res)
	}

	// With them, its pod, and where it looked.
	res = search(`{"query":"web","contexts":["plain"],"resourceKinds":["Pod"],"namespaces":["shop","other"]}`)
	if res.ClusterStatus["plain"] != "ok" || len(res.Results) != 1 || res.Results[0].Resource.Name != "web-1" {
		t.Fatalf("with namespaces: %+v", res)
	}
	if got := res.Namespaces["plain"]; !slices.Equal(got, []string{"shop"}) {
		t.Errorf("searched in %v, want [shop]", got)
	}
}

func TestCrossClusterSearch_ChecksTheNamespaces(t *testing.T) {
	h := testAPIHandler(t)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	rec := apiPost(t, mux, "/api/v1/cross-cluster/search", `{"query":"web","namespaces":["Bad_NS"]}`)
	requireStatus(t, rec, http.StatusBadRequest)
}
