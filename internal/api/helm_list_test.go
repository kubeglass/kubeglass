// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"

	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// listHelmReleases asks a Helm handler for its releases, as clients of the
// API server at host.
func listHelmReleases(t *testing.T, host, query string) (int, string) {
	t.Helper()
	router := http.NewServeMux()
	NewHelmHandler(k8s.NewTestKubeManager(fake.NewClientset(), nil)).RegisterRoutes(router)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/helm/releases"+query, nil)
	req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: "helm-list", User: "dev", Config: &rest.Config{Host: host}}))
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	var body struct{ Error string }
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	return rec.Code, body.Error
}

// A user who may list Secrets in one namespace lists that namespace's
// releases, which Helm keeps there; across all namespaces they are told
// they may not.
func TestHelmReleasesInANamespace(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	var listed []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/version":
			_, _ = io.WriteString(w, `{"major":"1","minor":"37","gitVersion":"v1.37.0"}`)
		case "/api/v1/namespaces/shop/secrets":
			mu.Lock()
			listed = append(listed, r.URL.Path)
			mu.Unlock()
			_, _ = io.WriteString(w, `{"kind":"SecretList","apiVersion":"v1","metadata":{},"items":[]}`)
		default:
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","metadata":{},"status":"Failure","message":"secrets is forbidden: User \"dev\" cannot list resource \"secrets\" in API group \"\" at the cluster scope","reason":"Forbidden","code":403}`)
		}
	}))
	t.Cleanup(srv.Close)

	if code, _ := listHelmReleases(t, srv.URL, "?namespace=shop"); code != http.StatusOK || !slices.Equal(listed, []string{"/api/v1/namespaces/shop/secrets"}) {
		t.Errorf("in shop: %d, listed %v", code, listed)
	}
	if code, errCode := listHelmReleases(t, srv.URL, ""); code != http.StatusForbidden || errCode != ErrCodeForbidden {
		t.Errorf("in all namespaces: %d %s", code, errCode)
	}
	if code, _ := listHelmReleases(t, srv.URL, "?namespace=Bad_NS"); code != http.StatusBadRequest {
		t.Errorf("a bad namespace: %d", code)
	}
}

// A cluster that doesn't answer is one, not a Helm error.
func TestHelmReleasesOfAClusterThatDoesNotAnswer(t *testing.T) {
	t.Parallel()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	host := "http://" + l.Addr().String()
	_ = l.Close()
	if code, errCode := listHelmReleases(t, host, ""); code != http.StatusBadGateway || errCode != ErrCodeAPIUnreachable {
		t.Errorf("%d %s, want 502 %s", code, errCode, ErrCodeAPIUnreachable)
	}
	if code, errCode := listHelmReleases(t, host, "?namespace=shop"); code != http.StatusBadGateway || errCode != ErrCodeAPIUnreachable {
		t.Errorf("in a namespace: %d %s", code, errCode)
	}
}
