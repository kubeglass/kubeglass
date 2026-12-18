// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"k8s.io/client-go/tools/clientcmd"
)

// twoUserServer is an API server that knows tok-alice as alice and
// tok-bob as bob, and refuses any other token.
func twoUserServer(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		user := map[string]string{"Bearer tok-alice": "alice", "Bearer tok-bob": "bob"}[r.Header.Get("Authorization")]
		if user == "" {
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

// markedFile is a kubeconfig whose context prod carries KubeGlass's mark
// for alice and sends token: a copy of a kubeconfig KubeGlass wrote whose
// user was changed by hand, or any file that says so.
func markedFile(srv *httptest.Server, token string) string {
	return fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: prod-cluster
  cluster: {server: %q, certificate-authority-data: %s}
users:
- name: prod-user
  user: {token: %s}
contexts:
- name: prod
  context:
    cluster: prod-cluster
    user: prod-user
    extensions:
    - name: kubeglass
      extension: {user: alice}
`, srv.URL, base64.StdEncoding.EncodeToString([]byte(caOf(srv))), token)
}

// Only adding a cluster by token or SSO replaces the credentials of the
// context KubeGlass made, for the user the check found. A pasted file,
// a scanned folder or several files carry whatever mark they hold, so a
// file marked for alice replaced prod's working token with bob's, or with
// one the cluster refuses, and the answer didn't say so. Their contexts
// are saved beside it, and without the mark.
func TestImport_AMarkInTheImportedFileReplacesNothing(t *testing.T) {
	srv := twoUserServer(t)
	ways := []struct {
		name string
		post func(t *testing.T, r http.Handler, file string) ConnectResult
	}{
		{"paste", func(t *testing.T, r http.Handler, file string) ConnectResult {
			body, _ := json.Marshal(KubeconfigConnectRequest{Kubeconfig: file})
			rec := apiPost(t, r, "/api/v1/connect/kubeconfig", string(body))
			requireStatus(t, rec, http.StatusOK)
			return decodeData[ConnectResult](t, rec)
		}},
		{"folder", func(t *testing.T, r http.Handler, file string) ConnectResult {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "old.yaml"), []byte(file), 0o600); err != nil {
				t.Fatal(err)
			}
			body, _ := json.Marshal(DirectoryScanRequest{Path: dir})
			rec := apiPost(t, r, "/api/v1/connect/directory", string(body))
			requireStatus(t, rec, http.StatusOK)
			return decodeData[ConnectResult](t, rec)
		}},
		{"several files", func(t *testing.T, r http.Handler, file string) ConnectResult {
			body, _ := json.Marshal(MultiKubeconfigRequest{Kubeconfigs: []string{file}})
			rec := apiPost(t, r, "/api/v1/connect/multi-kubeconfig", string(body))
			requireStatus(t, rec, http.StatusOK)
			return decodeData[ConnectResult](t, rec)
		}},
	}
	for _, way := range ways {
		for _, token := range []string{"tok-bob", "tok-refused"} {
			t.Run(way.name+" with "+token, func(t *testing.T) {
				path := useKubeconfig(t, "apiVersion: v1\nkind: Config\n")
				r := connectRouter(t)
				rec := apiPost(t, r, "/api/v1/connect/token", `{"server":"`+srv.URL+`","token":"tok-alice","name":"prod","caCert":`+jsonString(caOf(srv))+`}`)
				requireStatus(t, rec, http.StatusOK)

				res := way.post(t, r, markedFile(srv, token))
				wantResolves(t, path, "prod", srv.URL, "tok-alice")
				if len(res.Replaced) != 0 || len(res.Clusters) != 1 || res.Clusters[0].Name != "prod-2" {
					t.Errorf("replaced %v, clusters %+v; want the file's prod saved as prod-2", res.Replaced, res.Clusters)
				}
				cfg, err := clientcmd.LoadFromFile(path)
				if err != nil {
					t.Fatal(err)
				}
				if ctx := cfg.Contexts["prod-2"]; ctx == nil || ctx.Extensions["kubeglass"] != nil {
					t.Errorf("prod-2 = %+v, want it saved without the file's mark", ctx)
				}
			})
		}
	}
}

// ssoSignIn signs in through an identity provider whose ID token is
// idToken, and connects the cluster at server as prod.
func ssoSignIn(t *testing.T, server, idToken string) ConnectResult {
	t.Helper()
	r, ch := connectRouterAndHandler(t)
	baseURL := ""
	idp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			_, _ = fmt.Fprintf(w, `{"authorization_endpoint":%q,"token_endpoint":%q,"issuer":%q}`, baseURL+"/authorize", baseURL+"/token", baseURL)
		case "/token":
			_, _ = fmt.Fprintf(w, `{"id_token":%q,"token_type":"Bearer","expires_in":3600}`, idToken)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(idp.Close)
	baseURL = idp.URL
	ch.ssoHTTPClient = idp.Client()
	body, _ := json.Marshal(map[string]any{
		"issuerURL": idp.URL, "clientID": "client-123", "skipTLSVerify": true,
		"clusters": []map[string]string{{"server": server, "name": "prod"}},
	})
	rec := apiPost(t, r, "/api/v1/connect/sso", string(body))
	requireStatus(t, rec, http.StatusOK)
	var init SSOInitResponse
	decodeAPIResponse(t, rec, &init)
	rec = apiPost(t, r, "/api/v1/connect/sso/callback", `{"code":"auth-code","state":"`+init.State+`"}`)
	requireStatus(t, rec, http.StatusOK)
	return decodeData[ConnectResult](t, rec)
}

// Signing in again for the same user replaces the tokens of the context
// the first sign-in made, and says so; a sign-in whose check failed
// replaces nothing, as nothing says whose token it is.
func TestConnectSSO_AgainForTheSameUserReplacesTheTokens(t *testing.T) {
	srv := apiServerFor(t, "alice@example.com")
	idToken := func(path, context string) string {
		t.Helper()
		cfg, err := clientcmd.LoadFromFile(path)
		if err != nil {
			t.Fatal(err)
		}
		ctx := cfg.Contexts[context]
		if ctx == nil || cfg.AuthInfos[ctx.AuthInfo] == nil || cfg.AuthInfos[ctx.AuthInfo].AuthProvider == nil {
			return ""
		}
		return cfg.AuthInfos[ctx.AuthInfo].AuthProvider.Config["id-token"]
	}

	path := useKubeconfig(t, "apiVersion: v1\nkind: Config\n")
	ssoSignIn(t, srv.URL, "tok-1")
	again := ssoSignIn(t, srv.URL, "tok-2")
	if !reflect.DeepEqual(again.Replaced, []string{"prod"}) || len(again.Clusters) != 1 || again.Clusters[0].Name != "prod" {
		t.Errorf("replaced %v, clusters %+v; want prod's tokens replaced", again.Replaced, again.Clusters)
	}
	if got := idToken(path, "prod"); got != "tok-2" {
		t.Errorf("prod sends %q, want tok-2", got)
	}

	refused := ssoSignIn(t, srv.URL, "refused")
	if len(refused.Replaced) != 0 || len(refused.Clusters) != 1 || refused.Clusters[0].Name != "prod-2" {
		t.Errorf("replaced %v, clusters %+v; want the refused sign-in saved as prod-2", refused.Replaced, refused.Clusters)
	}
	if got := idToken(path, "prod"); got != "tok-2" {
		t.Errorf("after a refused sign-in prod sends %q, want tok-2", got)
	}
}
