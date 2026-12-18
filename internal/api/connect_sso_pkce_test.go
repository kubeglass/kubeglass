// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// The Connect page's SSO flow comes back under the base path, and uses
// PKCE: the provider gets the S256 challenge, and the code is redeemed
// with the verifier only this server has.
func TestConnect_SSOUnderTheBasePathWithPKCE(t *testing.T) {
	kubeconfigPath := filepath.Join(t.TempDir(), "config")
	t.Setenv("KUBECONFIG", kubeconfigPath)
	if err := os.WriteFile(kubeconfigPath, []byte("apiVersion: v1\nkind: Config\nclusters: []\nusers: []\ncontexts: []\ncurrent-context: \"\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	r, ch := connectRouterAndHandler(t)
	ch.SetBasePath("/kubeglass")

	var mu sync.Mutex
	var tokenForm url.Values
	baseURL := ""
	idp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			_, _ = fmt.Fprintf(w, `{"authorization_endpoint":%q,"token_endpoint":%q,"issuer":%q}`, baseURL+"/authorize", baseURL+"/token", baseURL)
		case "/token":
			_ = r.ParseForm()
			mu.Lock()
			tokenForm = r.PostForm
			mu.Unlock()
			_, _ = w.Write([]byte(`{"id_token":"id-token","token_type":"Bearer","expires_in":3600}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer idp.Close()
	baseURL = idp.URL
	ch.ssoHTTPClient = idp.Client()

	body, _ := json.Marshal(map[string]any{"issuerURL": idp.URL, "clientID": "client-123", "clusterList": "https://127.0.0.1:1"})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/connect/sso", strings.NewReader(string(body)))
	req.Host = "tools.example.com"
	req.Header.Set("X-Forwarded-Proto", "https")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	requireStatus(t, rec, http.StatusOK)
	var init SSOInitResponse
	decodeAPIResponse(t, rec, &init)
	authURL, err := url.Parse(init.AuthURL)
	if err != nil {
		t.Fatal(err)
	}
	q := authURL.Query()
	const wantRedirect = "https://tools.example.com/kubeglass/api/v1/connect/sso/callback"
	if got := q.Get("redirect_uri"); got != wantRedirect {
		t.Errorf("redirect_uri = %q, want %q", got, wantRedirect)
	}
	if q.Get("code_challenge_method") != "S256" || len(q.Get("code_challenge")) != 43 {
		t.Fatalf("authorize request without PKCE S256: %v", q)
	}

	rec = apiPost(t, r, "/api/v1/connect/sso/callback", `{"code":"auth-code","state":"`+init.State+`"}`)
	requireStatus(t, rec, http.StatusOK)
	mu.Lock()
	defer mu.Unlock()
	verifier := tokenForm.Get("code_verifier")
	sum := sha256.Sum256([]byte(verifier))
	if verifier == "" || base64.RawURLEncoding.EncodeToString(sum[:]) != q.Get("code_challenge") {
		t.Errorf("the token request's code_verifier %q doesn't match the challenge %q", verifier, q.Get("code_challenge"))
	}
	if tokenForm.Get("redirect_uri") != wantRedirect || tokenForm.Get("code") != "auth-code" {
		t.Errorf("token form = %v", tokenForm)
	}
}

// The clusters an SSO sign-in connects are checked, as in a bulk connect,
// only while the request has time; the rest are added unchecked.
func TestConnect_SSOFitsItsDeadline(t *testing.T) {
	kubeconfigPath := filepath.Join(t.TempDir(), "config")
	t.Setenv("KUBECONFIG", kubeconfigPath)
	r, ch := connectRouterAndHandler(t)
	baseURL := ""
	idp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			_, _ = fmt.Fprintf(w, `{"authorization_endpoint":%q,"token_endpoint":%q,"issuer":%q}`, baseURL+"/authorize", baseURL+"/token", baseURL)
		case "/token":
			_, _ = w.Write([]byte(`{"id_token":"id-token","token_type":"Bearer","expires_in":3600}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer idp.Close()
	baseURL = idp.URL
	ch.ssoHTTPClient = idp.Client()

	body, _ := json.Marshal(map[string]any{"issuerURL": idp.URL, "clientID": "client-123", "clusterList": "https://127.0.0.1:1"})
	rec := apiPost(t, r, "/api/v1/connect/sso", string(body))
	requireStatus(t, rec, http.StatusOK)
	var init SSOInitResponse
	decodeAPIResponse(t, rec, &init)

	rec, got := postWithin(t, r, "/api/v1/connect/sso/callback", `{"code":"auth-code","state":"`+init.State+`"}`, answerMargin+probeTimeout-time.Second)
	requireStatus(t, rec, http.StatusOK)
	if len(got.Clusters) != 1 || got.Clusters[0].Status != "unknown" || got.Clusters[0].StatusMessage != notCheckedLate {
		t.Errorf("clusters %+v, want one unchecked", got.Clusters)
	}
	if !strings.Contains(got.Message, "1 wasn't checked in time") {
		t.Errorf("message %q", got.Message)
	}
}
