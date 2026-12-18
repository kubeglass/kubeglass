// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"

	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// A release, its history and its values answer 404 only when Helm has no
// record of the release; a refusal is a 403, a cluster that doesn't
// answer a 502, and another failure a 500, as the release list says them.
func TestHelmReleaseReadErrors(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/version":
			_, _ = io.WriteString(w, `{"major":"1","minor":"37","gitVersion":"v1.37.0"}`)
		case "/api/v1/namespaces/gone/secrets", "/api/v1/namespaces/gone/secrets/sh.helm.release.v1.web.v2":
			if r.URL.Path == "/api/v1/namespaces/gone/secrets" {
				_, _ = io.WriteString(w, `{"kind":"SecretList","apiVersion":"v1","metadata":{},"items":[]}`)
				return
			}
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","metadata":{},"status":"Failure","reason":"NotFound","code":404}`)
		case "/api/v1/namespaces/locked/secrets", "/api/v1/namespaces/locked/secrets/sh.helm.release.v1.web.v2":
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","metadata":{},"status":"Failure","message":"secrets is forbidden: User \"dev\" cannot list resource \"secrets\"","reason":"Forbidden","code":403}`)
		default:
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","metadata":{},"status":"Failure","message":"etcdserver: request timed out","reason":"InternalError","code":500}`)
		}
	}))
	t.Cleanup(srv.Close)
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	down := "http://" + l.Addr().String()
	_ = l.Close()

	router := http.NewServeMux()
	NewHelmHandler(k8s.NewTestKubeManager(fake.NewClientset(), nil)).RegisterRoutes(router)
	get := func(host, path string) (int, string) {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: "helm-read", User: "dev", Config: &rest.Config{Host: host}}))
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		var body struct{ Error string }
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		return rec.Code, body.Error
	}
	for _, read := range []string{"", "/history", "/values", "?revision=2", "/values?revision=2"} {
		for _, tc := range []struct {
			host, namespace string
			code            int
			errCode         string
		}{
			{srv.URL, "gone", http.StatusNotFound, ErrCodeNotFound},
			{srv.URL, "locked", http.StatusForbidden, ErrCodeForbidden},
			{srv.URL, "broken", http.StatusInternalServerError, ErrCodeHelmError},
			{down, "shop", http.StatusBadGateway, ErrCodeAPIUnreachable},
		} {
			path := "/api/v1/helm/releases/" + tc.namespace + "/web" + read
			if code, errCode := get(tc.host, path); code != tc.code || errCode != tc.errCode {
				t.Errorf("%s: %d %s, want %d %s", path, code, errCode, tc.code, tc.errCode)
			}
		}
	}
}
