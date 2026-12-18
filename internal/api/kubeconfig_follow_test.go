// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/session"
)

const followedKubeconfig = `apiVersion: v1
kind: Config
current-context: ctx-one
clusters:
- cluster:
    server: https://127.0.0.1:59201
  name: one
- cluster:
    server: https://127.0.0.1:59202
  name: two
contexts:
- context: {cluster: one, user: one}
  name: ctx-one
- context: {cluster: two, user: two}
  name: ctx-two
users:
- name: one
  user: {token: token-one}
- name: two
  user: {token: token-two}
`

// A context removed with kubectl while a tab showed it: the tab's
// requests went on with its cached clients, and its credentials, until
// KubeGlass restarted. The next request moves the session to the default
// context, and the tab, which names the removed one, is told to follow it.
func TestClientsMiddleware_SessionOnARemovedContextFallsBack(t *testing.T) {
	t.Cleanup(k8s.FollowKubeconfigAtOnceForTest())
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	path := filepath.Join(t.TempDir(), "config")
	t.Setenv("KUBECONFIG", path)
	if err := os.WriteFile(path, []byte(followedKubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	km, err := k8s.NewKubeManager()
	if err != nil {
		t.Fatal(err)
	}
	reg := session.NewRegistry(km, km.CurrentContext())
	seen := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Test-Clients-For", k8s.ClientsFrom(r.Context()).Context)
	})
	router := middleware.Chain(seen, session.Middleware(reg), ClientsMiddleware(km, reg))
	send := func(tab string) *httptest.ResponseRecorder {
		req := namedRequest(http.MethodGet, "/api/v1/namespaces", "tab-1", "")
		req.Header.Set(middleware.HeaderContext, tab)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	requireStatus(t, send(""), http.StatusOK)
	if _, err := reg.SwitchContext("tab-1", "ctx-two"); err != nil {
		t.Fatal(err)
	}
	if rec := send("ctx-two"); rec.Header().Get("X-Test-Clients-For") != "ctx-two" {
		t.Fatalf("before the removal: clients for %q, want ctx-two", rec.Header().Get("X-Test-Clients-For"))
	}

	removed := `apiVersion: v1
kind: Config
current-context: ctx-one
clusters:
- cluster:
    server: https://127.0.0.1:59201
  name: one
contexts:
- context: {cluster: one, user: one}
  name: ctx-one
users:
- name: one
  user: {token: token-one}
`
	if err := os.WriteFile(path+".new", []byte(removed), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".new", path); err != nil {
		t.Fatal(err)
	}
	km.FollowKubeconfig() // as the follower does, every second
	rec := send("ctx-two")
	requireStatus(t, rec, http.StatusConflict)
	var body contextMismatchResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body.Context != "ctx-one" {
		t.Errorf("409 body %s, want the session's new cluster ctx-one", rec.Body)
	}
	if sc, _ := reg.GetSession("tab-1"); sc == nil || sc.Context() != "ctx-one" {
		t.Errorf("the session is on %v, want ctx-one", sc)
	}
	if rec := send("ctx-one"); rec.Header().Get("X-Test-Clients-For") != "ctx-one" {
		t.Errorf("after following: clients for %q, want ctx-one", rec.Header().Get("X-Test-Clients-For"))
	}
}
