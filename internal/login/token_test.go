// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package login

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/runtime"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

// fakeAPIServer accepts one bearer token and says it belongs to user.
type fakeAPIServer struct {
	token string
	user  string
	mu    sync.Mutex
	auths []string
}

func (f *fakeAPIServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.auths = append(f.auths, r.Header.Get("Authorization"))
	f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	if r.Header.Get("Authorization") != "Bearer "+f.token {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Unauthorized","code":401}`))
		return
	}
	_, _ = fmt.Fprintf(w, `{"kind":"SelfSubjectReview","apiVersion":"authentication.k8s.io/v1","status":{"userInfo":{"username":%q,"groups":["system:authenticated","team-a"]}}}`, f.user)
}

type tokenHarness struct {
	t      *testing.T
	api    *fakeAPIServer
	km     *k8s.KubeManager
	m      *Manager
	app    *httptest.Server
	client *http.Client
	clock  *clock
}

func newTokenHarness(t *testing.T, token string) *tokenHarness {
	t.Helper()
	th := &tokenHarness{t: t, api: &fakeAPIServer{token: token, user: "system:serviceaccount:team-a:viewer"}, clock: &clock{now: time.Now()}}
	srv := httptest.NewServer(th.api)
	t.Cleanup(srv.Close)
	th.km = k8s.NewTestKubeManager(fake.NewSimpleClientset(), fakedynamic.NewSimpleDynamicClient(runtime.NewScheme()))
	k8s.SetTestRESTConfig(th.km, &rest.Config{Host: srv.URL, BearerToken: "kubeglass-own-token", ContentConfig: rest.ContentConfig{ContentType: "application/json"}})
	var err error
	th.m, err = New(Config{Mode: ModeToken, Kube: th.km, Now: th.clock.Now})
	if err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()
	th.m.RegisterRoutes(mux)
	api := http.NewServeMux()
	api.HandleFunc("GET /api/me", func(w http.ResponseWriter, r *http.Request) {
		c, err := th.km.ClientsActingAs(r.Context(), "", middleware.GetUserID(r.Context()), middleware.GetUserGroups(r.Context()), "", nil)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"user": middleware.GetUserID(r.Context()), "bearer": c.Config.BearerToken, "impersonate": c.Config.Impersonate.UserName,
		})
	})
	mux.Handle("/api/", middleware.AuthMiddleware(context.Background(), middleware.AuthConfig{AuthMode: ModeToken, Sessions: th.m})(api))
	th.app = httptest.NewServer(mux)
	t.Cleanup(th.app.Close)
	jar, _ := cookiejar.New(nil)
	th.client = &http.Client{Jar: jar}
	return th
}

func (th *tokenHarness) post(body string, header map[string]string) (*http.Response, map[string]string) {
	th.t.Helper()
	req, _ := http.NewRequest(http.MethodPost, th.app.URL+"/auth/token", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	for k, v := range header {
		req.Header.Set(k, v)
	}
	resp, err := th.client.Do(req)
	if err != nil {
		th.t.Fatal(err)
	}
	defer resp.Body.Close()
	var out map[string]string
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp, out
}

func (th *tokenHarness) me(header map[string]string) (int, map[string]any) {
	th.t.Helper()
	req, _ := http.NewRequest(http.MethodGet, th.app.URL+"/api/me", nil)
	for k, v := range header {
		req.Header.Set(k, v)
	}
	resp, err := th.client.Do(req)
	if err != nil {
		th.t.Fatal(err)
	}
	defer resp.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

func TestTokenMode_SignIn(t *testing.T) {
	th := newTokenHarness(t, "sa-token")

	resp, body := th.post(`{"token":"Bearer sa-token\n"}`, nil)
	if resp.StatusCode != http.StatusOK || body["user"] != th.api.user {
		t.Fatalf("POST /auth/token = %d %v", resp.StatusCode, body)
	}
	c := setCookieNamed(resp, sessionCookie)
	if c == nil || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode {
		t.Fatalf("session cookie = %+v", c)
	}
	if strings.Contains(c.Value, "sa-token") {
		t.Fatal("the cookie must hold a session ID, not the token")
	}

	// Requests send the pasted token, not KubeGlass's, and don't impersonate.
	status, me := th.me(nil)
	if status != http.StatusOK || me["user"] != th.api.user || me["bearer"] != "sa-token" || me["impersonate"] != "" {
		t.Fatalf("/api/me = %d %v", status, me)
	}
	for _, a := range th.api.auths {
		if strings.Contains(a, "kubeglass-own-token") {
			t.Fatal("KubeGlass's own credentials were sent with a token sign-in")
		}
	}
}

func TestTokenMode_Refusals(t *testing.T) {
	th := newTokenHarness(t, "sa-token")
	for name, tc := range map[string]struct {
		body   string
		header map[string]string
		status int
		code   string
	}{
		"rejected by the cluster": {`{"token":"wrong"}`, nil, http.StatusUnauthorized, "token_rejected"},
		"malformed":               {`{"token":"two words"}`, nil, http.StatusBadRequest, "invalid_token"},
		"empty":                   {`{"token":""}`, nil, http.StatusBadRequest, "invalid_token"},
		"from another site":       {`{"token":"sa-token"}`, map[string]string{"Sec-Fetch-Site": "cross-site"}, http.StatusForbidden, "csrf_failed"},
		"a form post":             {`token=sa-token`, map[string]string{"Content-Type": "application/x-www-form-urlencoded"}, http.StatusUnsupportedMediaType, "unsupported_media_type"},
	} {
		resp, body := th.post(tc.body, tc.header)
		if resp.StatusCode != tc.status || body["error"] != tc.code {
			t.Errorf("%s: %d %v, want %d %s", name, resp.StatusCode, body, tc.status, tc.code)
		}
		if c := setCookieNamed(resp, sessionCookie); c != nil {
			t.Errorf("%s: a refused sign-in set a cookie", name)
		}
	}
	if status, me := th.me(nil); status != http.StatusUnauthorized || me["error"] != "sign_in_required" {
		t.Errorf("/api/me without a session = %d %v", status, me)
	}
}

func TestTokenMode_BearerHeader(t *testing.T) {
	th := newTokenHarness(t, "sa-token")
	status, me := th.me(map[string]string{"Authorization": "Bearer sa-token"})
	if status != http.StatusOK || me["bearer"] != "sa-token" {
		t.Fatalf("/api/me with a bearer token = %d %v", status, me)
	}
	if status, _ := th.me(map[string]string{"Authorization": "Bearer wrong"}); status != http.StatusUnauthorized {
		t.Errorf("a wrong bearer token: HTTP %d", status)
	}
}

func TestTokenMode_SessionEndsWithAJWT(t *testing.T) {
	exp := time.Now().Add(20 * time.Minute).Unix()
	payload := base64.RawURLEncoding.EncodeToString(fmt.Appendf(nil, `{"exp":%d}`, exp))
	jwt := "eyJhbGciOiJSUzI1NiJ9." + payload + ".c2ln"
	th := newTokenHarness(t, jwt)
	if resp, body := th.post(`{"token":"`+jwt+`"}`, nil); resp.StatusCode != http.StatusOK {
		t.Fatalf("sign-in: %d %v", resp.StatusCode, body)
	}
	th.clock.Advance(19 * time.Minute)
	if status, _ := th.me(nil); status != http.StatusOK {
		t.Fatalf("before the token expires: HTTP %d", status)
	}
	th.clock.Advance(2 * time.Minute)
	if status, _ := th.me(nil); status != http.StatusUnauthorized {
		t.Fatalf("after the token expired: HTTP %d, want 401", status)
	}
}

func TestLoadKey(t *testing.T) {
	dir := t.TempDir()
	key, err := LoadKey("", dir)
	if err != nil || len(key) != 32 {
		t.Fatalf("LoadKey = %d bytes, %v", len(key), err)
	}
	info, err := os.Stat(filepath.Join(dir, keyFileName))
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Errorf("key file mode = %o, want 600", perm)
	}
	again, err := LoadKey("", dir)
	if err != nil || !bytes.Equal(again, key) {
		t.Error("the generated key should be reused")
	}

	configured := base64.StdEncoding.EncodeToString(make([]byte, 32))
	fromSecret, err := LoadKey(configured, dir)
	if err != nil || bytes.Equal(fromSecret, key) {
		t.Errorf("a configured key should win: %v", err)
	}

	if err := os.WriteFile(filepath.Join(dir, keyFileName), []byte("garbage"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadKey("", dir); err == nil {
		t.Error("a damaged key file should be an error, not a new key")
	}
}
