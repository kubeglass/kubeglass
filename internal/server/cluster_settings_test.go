// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/store"
)

// settingsServer is a server in mode, with a store, on a kubeconfig whose
// context "dev" has namespace "dev-ns".
func settingsServer(t *testing.T, mode string) *Server {
	t.Helper()
	kubeconfig := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(kubeconfig, []byte(`apiVersion: v1
kind: Config
clusters: [{name: c, cluster: {server: "https://127.0.0.1:6443"}}]
users: [{name: u, user: {token: t}}]
contexts: [{name: dev, context: {cluster: c, user: u, namespace: dev-ns}}]
current-context: dev
`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", kubeconfig)
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return &Server{ctx: t.Context(), config: &config.AppConfig{AuthMode: mode, DataDir: t.TempDir()}, kubeManager: k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil), store: st}
}

// In local mode the namespaces the browser sent come first, then the
// context's; in other modes those of each user's settings, and never
// what a browser sent.
func TestChangeNamespaces(t *testing.T) {
	local := settingsServer(t, "local")
	if _, err := local.store.SetLocalNamespaces("dev", []string{"shop", "pay"}); err != nil {
		t.Fatal(err)
	}
	if got := local.changeNamespaces("dev"); !slices.Equal(got, []string{"shop", "pay", "dev-ns"}) {
		t.Errorf("local: %v", got)
	}
	if got := local.changeNamespaces("other"); len(got) != 0 {
		t.Errorf("local, another cluster: %v", got)
	}

	token := settingsServer(t, "token")
	if _, err := token.store.SetLocalNamespaces("dev", []string{"left-from-local-mode"}); err != nil {
		t.Fatal(err)
	}
	if err := token.store.SetUserClusterSettings("alice", "dev", store.UserClusterSettings{AllowedNamespaces: []string{"team-a"}}); err != nil {
		t.Fatal(err)
	}
	if got := token.changeNamespaces("dev"); !slices.Equal(got, []string{"team-a", "dev-ns"}) {
		t.Errorf("token: %v", got)
	}
}

// In local mode a PUT of the namespaces tells the recorders; in other modes
// the route answers 409 and tells nothing.
func TestRegisterClusterSettings_LocalNamespaces(t *testing.T) {
	for _, mode := range []string{"local", "oidc"} {
		s := settingsServer(t, mode)
		mux := http.NewServeMux()
		var told []string
		settings, prom := s.clusterSettings()
		s.registerClusterSettings(mux, settings, prom, nil, func(cluster string) { told = append(told, cluster) })
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/me/clusters/dev/namespaces", strings.NewReader(`{"namespaces":["shop"]}`)))
		switch {
		case mode == "local" && (rec.Code != http.StatusOK || !slices.Equal(told, []string{"dev"})):
			t.Errorf("local: %d %s, told %v", rec.Code, rec.Body, told)
		case mode != "local" && (rec.Code != http.StatusConflict || len(told) != 0):
			t.Errorf("%s: %d, told %v", mode, rec.Code, told)
		}
	}
}
