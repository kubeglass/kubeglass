// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// refusedWords is what tableServer's API server says when it refuses.
const refusedWords = `addons.k3s.cattle.io is forbidden: User \"jane\" cannot list resource \"addons\" in API group \"k3s.cattle.io\" in the namespace \"kube-system\"`

// tableServer answers the Table form of what it is asked, as an API server
// does, and refuses lists of addons, as RBAC with resourceNames does to a
// user who may get one Addon only; asked records the requests.
func tableServer(t *testing.T, asked *[]string) *httptest.Server {
	t.Helper()
	var mu sync.Mutex
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		*asked = append(*asked, r.Method+" "+r.URL.Path+"?"+r.URL.RawQuery+" "+r.Header.Get("Accept"))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/apis/k3s.cattle.io/v1/namespaces/kube-system/addons/coredns":
			_, _ = io.WriteString(w, `{"kind":"Table","apiVersion":"meta.k8s.io/v1","columnDefinitions":[{"name":"Name","type":"string"},{"name":"Source","type":"string"},{"name":"Age","type":"date"}],"rows":[{"cells":["coredns","/var/lib/rancher/k3s/server/manifests/coredns.yaml","235d"]}]}`)
		case "/apis/metrics.k8s.io/v1beta1/namespaces/shop/pods":
			// PodMetrics have no uid.
			_, _ = io.WriteString(w, `{"kind":"Table","apiVersion":"meta.k8s.io/v1","metadata":{"resourceVersion":"1"},"columnDefinitions":[{"name":"Name","type":"string"},{"name":"CPU","type":"string"}],"rows":[{"cells":["web-1","2m"],"object":{"kind":"PodMetrics","apiVersion":"metrics.k8s.io/v1beta1","metadata":{"name":"web-1","namespace":"shop"}}},{"cells":["web-2","5m"],"object":{"kind":"PodMetrics","apiVersion":"metrics.k8s.io/v1beta1","metadata":{"name":"web-2","namespace":"shop"}}}]}`)
		default:
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403,"message":"`+refusedWords+`"}`)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

// A custom resource's Details card listed its kind with a field selector to
// read one object, so a user who may get it but not list the kind saw no
// Details. The card reads the object itself, in Table form, as kubectl get
// NAME does.
func TestObjectTableReadsTheOneObject(t *testing.T) {
	t.Parallel()
	var asked []string
	srv := tableServer(t, &asked)
	cs, dyn := realClients(t, srv.URL)
	h := testAPIHandler(t)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/objects/k3s.cattle.io/v1/addons/coredns?namespace=kube-system", nil)
	req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Clientset: cs, Dynamic: dyn, Config: &rest.Config{Host: srv.URL}}))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	requireStatus(t, rec, http.StatusOK)
	var got struct {
		Columns []struct{ Name string } `json:"columns"`
		Cells   []any                   `json:"cells"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Columns) != 3 || got.Columns[1].Name != "Source" || len(got.Cells) != 3 || got.Cells[1] != "/var/lib/rancher/k3s/server/manifests/coredns.yaml" {
		t.Errorf("answer = %+v", got)
	}
	if len(asked) != 1 || !strings.HasPrefix(asked[0], "GET /apis/k3s.cattle.io/v1/namespaces/kube-system/addons/coredns?") || !strings.Contains(asked[0], "as=Table") {
		t.Errorf("asked %v, want one GET of the object in Table form", asked)
	}
}

// Objects without a uid, as PodMetrics are, all had their cells under "".
func TestObjectsTableKeysCellsByNameWithoutUID(t *testing.T) {
	t.Parallel()
	var asked []string
	srv := tableServer(t, &asked)
	cs, dyn := realClients(t, srv.URL)
	h := testAPIHandler(t)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/objects/metrics.k8s.io/v1beta1/pods?namespace=shop&table=1", nil)
	req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Clientset: cs, Dynamic: dyn, Config: &rest.Config{Host: srv.URL}}))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	requireStatus(t, rec, http.StatusOK)
	var got ObjectsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Cells) != 2 || got.Cells["shop/web-1"][1] != "2m" || got.Cells["shop/web-2"][1] != "5m" {
		t.Errorf("cells = %v, want them by namespace/name", got.Cells)
	}
}

// A refused Table read answered "detail":"unknown": the error of a raw read
// in Table form doesn't carry the API server's words, its body does.
func TestObjectTableRefusalSaysWhatTheAPIServerSaid(t *testing.T) {
	t.Parallel()
	var asked []string
	srv := tableServer(t, &asked)
	cs, dyn := realClients(t, srv.URL)
	h := testAPIHandler(t)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	for _, path := range []string{
		"/api/v1/objects/k3s.cattle.io/v1/addons/traefik?namespace=kube-system",
		"/api/v1/objects/k3s.cattle.io/v1/addons?namespace=kube-system&table=1",
	} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Clientset: cs, Dynamic: dyn, Config: &rest.Config{Host: srv.URL}}))
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), `cannot list resource \"addons\" in API group`) {
			t.Errorf("%s: %d %s, want 403 with the API server's words", path, rec.Code, rec.Body)
		}
	}
}
