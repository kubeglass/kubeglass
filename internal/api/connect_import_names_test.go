// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"k8s.io/client-go/tools/clientcmd"
)

// k3sKubeconfig is a kubeconfig as k3s writes it: every entry is named
// default, whatever the cluster.
func k3sKubeconfig(context, server, token string) string {
	return fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: default
  cluster: {server: %q}
users:
- name: default
  user: {token: %q}
contexts:
- name: %s
  context: {cluster: default, user: default}
current-context: %s
`, server, token, context, context)
}

// useKubeconfig points KUBECONFIG at a new file holding content.
func useKubeconfig(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	return path
}

// resolves says what server and token a context of the kubeconfig at path
// reaches.
func resolves(t *testing.T, path, context string) (server, token string) {
	t.Helper()
	cfg, err := clientcmd.LoadFromFile(path)
	if err != nil {
		t.Fatal(err)
	}
	ctx, ok := cfg.Contexts[context]
	if !ok {
		t.Fatalf("no context %q in %v", context, cfg.Contexts)
	}
	if c, ok := cfg.Clusters[ctx.Cluster]; ok {
		server = c.Server
	}
	if u, ok := cfg.AuthInfos[ctx.AuthInfo]; ok {
		token = u.Token
	}
	return server, token
}

func wantResolves(t *testing.T, path, context, server, token string) {
	t.Helper()
	gotServer, gotToken := resolves(t, path, context)
	if gotServer != server || gotToken != token {
		t.Errorf("context %s reaches %s with token %s, want %s with %s", context, gotServer, gotToken, server, token)
	}
}

const stagingServer = "https://127.0.0.1:1"

func TestConnectKubeconfig_KeepsExistingContextsWithTheSameEntryNames(t *testing.T) {
	path := useKubeconfig(t, k3sKubeconfig("staging", stagingServer, "token-staging"))
	r := connectRouter(t)

	body, _ := json.Marshal(KubeconfigConnectRequest{Kubeconfig: k3sKubeconfig("prod", "https://127.0.0.1:2", "token-prod")})
	rec := apiPost(t, r, "/api/v1/connect/kubeconfig", string(body))
	requireStatus(t, rec, http.StatusOK)

	wantResolves(t, path, "staging", stagingServer, "token-staging")
	wantResolves(t, path, "prod", "https://127.0.0.1:2", "token-prod")
	res := decodeData[ConnectResult](t, rec)
	if len(res.Renamed) != 2 {
		t.Errorf("renamed = %+v, want the cluster and the user of prod", res.Renamed)
	}

	// Importing the same file again adds nothing.
	rec = apiPost(t, r, "/api/v1/connect/kubeconfig", string(body))
	requireStatus(t, rec, http.StatusOK)
	cfg, err := clientcmd.LoadFromFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Clusters) != 2 || len(cfg.AuthInfos) != 2 || len(cfg.Contexts) != 2 {
		t.Errorf("after importing again: %d clusters, %d users, %d contexts, want 2 of each", len(cfg.Clusters), len(cfg.AuthInfos), len(cfg.Contexts))
	}
	if again := decodeData[ConnectResult](t, rec); !reflect.DeepEqual(again.Renamed, res.Renamed) {
		t.Errorf("importing again says %+v were renamed, want %+v as the first time", again.Renamed, res.Renamed)
	}
}

func TestConnectKubeconfig_KeepsAWorkingContextOfTheSameName(t *testing.T) {
	path := useKubeconfig(t, k3sKubeconfig("staging", stagingServer, "token-staging"))
	r := connectRouter(t)

	body, _ := json.Marshal(KubeconfigConnectRequest{Kubeconfig: k3sKubeconfig("staging", "https://127.0.0.1:2", "token-other")})
	rec := apiPost(t, r, "/api/v1/connect/kubeconfig", string(body))
	requireStatus(t, rec, http.StatusOK)

	wantResolves(t, path, "staging", stagingServer, "token-staging")
	wantResolves(t, path, "staging-2", "https://127.0.0.1:2", "token-other")
	res := decodeData[ConnectResult](t, rec)
	if len(res.Clusters) != 1 || res.Clusters[0].Name != "staging-2" {
		t.Errorf("clusters = %+v, want the context as it is saved, staging-2", res.Clusters)
	}
}

func TestConnectMultiKubeconfig_FilesWithTheSameEntryNamesKeepTheirOwn(t *testing.T) {
	path := useKubeconfig(t, k3sKubeconfig("staging", stagingServer, "token-staging"))
	r := connectRouter(t)

	body, _ := json.Marshal(MultiKubeconfigRequest{
		Kubeconfigs:    []string{k3sKubeconfig("edge-a", "https://127.0.0.1:3", "token-a"), k3sKubeconfig("edge-b", "https://127.0.0.1:4", "token-b")},
		SkipValidation: true,
	})
	rec := apiPost(t, r, "/api/v1/connect/multi-kubeconfig", string(body))
	requireStatus(t, rec, http.StatusOK)

	wantResolves(t, path, "staging", stagingServer, "token-staging")
	wantResolves(t, path, "edge-a", "https://127.0.0.1:3", "token-a")
	wantResolves(t, path, "edge-b", "https://127.0.0.1:4", "token-b")
}

func TestConnectDirectory_FilesWithTheSameEntryNamesKeepTheirOwn(t *testing.T) {
	path := useKubeconfig(t, k3sKubeconfig("staging", stagingServer, "token-staging"))
	dir := t.TempDir()
	for name, content := range map[string]string{
		"a.yaml": k3sKubeconfig("edge-a", "https://127.0.0.1:3", "token-a"),
		"b.yaml": k3sKubeconfig("edge-b", "https://127.0.0.1:4", "token-b"),
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	r := connectRouter(t)

	body, _ := json.Marshal(DirectoryScanRequest{Path: dir, SkipValidation: true})
	rec := apiPost(t, r, "/api/v1/connect/directory", string(body))
	requireStatus(t, rec, http.StatusOK)

	wantResolves(t, path, "staging", stagingServer, "token-staging")
	wantResolves(t, path, "edge-a", "https://127.0.0.1:3", "token-a")
	wantResolves(t, path, "edge-b", "https://127.0.0.1:4", "token-b")
}
