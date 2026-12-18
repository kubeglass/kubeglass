// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"k8s.io/client-go/tools/clientcmd"
)

// apiServerFor is an API server that takes any token starting with "tok"
// and knows it as user, as a SelfSubjectReview says.
func apiServerFor(t *testing.T, user string) *httptest.Server {
	t.Helper()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer tok") {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Unauthorized","code":401}`)
			return
		}
		switch r.URL.Path {
		case "/version":
			_, _ = io.WriteString(w, `{"major":"1","minor":"35","gitVersion":"v1.35.0"}`)
		case "/apis/authentication.k8s.io/v1/selfsubjectreviews":
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, `{"kind":"SelfSubjectReview","apiVersion":"authentication.k8s.io/v1","status":{"userInfo":{"username":"`+user+`"}}}`)
		default:
			_, _ = io.WriteString(w, `{"kind":"NamespaceList","apiVersion":"v1","items":[]}`)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

// Adding a cluster again by token for the same user, as to rotate the
// token, replaces the token of the context the first time made and says
// so; it saved prod-2, then prod-3.
func TestConnectToken_AgainForTheSameUserReplacesTheToken(t *testing.T) {
	srv := apiServerFor(t, "system:serviceaccount:ci:deployer")
	path := useKubeconfig(t, "apiVersion: v1\nkind: Config\n")
	r := connectRouter(t)
	add := func(token string) ConnectResult {
		t.Helper()
		rec := apiPost(t, r, "/api/v1/connect/token", `{"server":"`+srv.URL+`","token":"`+token+`","name":"prod","caCert":`+jsonString(caOf(srv))+`}`)
		requireStatus(t, rec, http.StatusOK)
		return decodeData[ConnectResult](t, rec)
	}
	first := add("tok-1")
	if first.Clusters[0].User != "system:serviceaccount:ci:deployer" {
		t.Errorf("user = %q, want the one the cluster knows the token as", first.Clusters[0].User)
	}
	again := add("tok-2")
	if again.Clusters[0].Name != "prod" || !reflect.DeepEqual(again.Replaced, []string{"prod"}) {
		t.Errorf("clusters %+v, replaced %v; want prod, its token replaced", again.Clusters, again.Replaced)
	}
	cfg, err := clientcmd.LoadFromFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Contexts) != 1 {
		t.Errorf("contexts = %v, want prod alone", cfg.Contexts)
	}
	wantResolves(t, path, "prod", srv.URL, "tok-2")
}

// Adding it again without a namespace keeps the context's own, and the
// answer says which; one asked for is taken. The replace kept the old
// namespace while the answer showed default.
func TestConnectToken_AgainKeepsTheNamespaceUnlessOneIsAsked(t *testing.T) {
	srv := apiServerFor(t, "system:serviceaccount:ci:deployer")
	path := useKubeconfig(t, "apiVersion: v1\nkind: Config\n")
	r := connectRouter(t)
	add := func(token, namespace string) ConnectResult {
		t.Helper()
		rec := apiPost(t, r, "/api/v1/connect/token", `{"server":"`+srv.URL+`","token":"`+token+`","name":"prod","namespace":"`+namespace+`","caCert":`+jsonString(caOf(srv))+`}`)
		requireStatus(t, rec, http.StatusOK)
		return decodeData[ConnectResult](t, rec)
	}
	saved := func() string {
		t.Helper()
		cfg, err := clientcmd.LoadFromFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return cfg.Contexts["prod"].Namespace
	}
	add("tok-1", "team-a")
	if res := add("tok-2", ""); res.Clusters[0].Namespace != "team-a" || saved() != "team-a" {
		t.Errorf("again with none: answer %q, saved %q; want team-a kept", res.Clusters[0].Namespace, saved())
	}
	if res := add("tok-3", "ops"); res.Clusters[0].Namespace != "ops" || saved() != "ops" {
		t.Errorf("again with ops: answer %q, saved %q; want ops", res.Clusters[0].Namespace, saved())
	}
}
