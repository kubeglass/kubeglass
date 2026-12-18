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
	"strings"
	"sync"
	"testing"

	"k8s.io/client-go/tools/clientcmd"
)

// recordingServer is an API server that notes the Authorization header of
// every request and answers /version.
func recordingServer(t *testing.T) (*httptest.Server, func() []string) {
	t.Helper()
	var mu sync.Mutex
	var seen []string
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen = append(seen, r.Header.Get("Authorization"))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"major":"1","minor":"35","gitVersion":"v1.35.0"}`)
	}))
	t.Cleanup(srv.Close)
	return srv, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), seen...)
	}
}

// A kubeconfig user's credentials go only to the kubeconfig's clusters. A
// pasted context that paired its file's cluster with a user only the
// kubeconfig has was checked, and saved, with that user's credentials:
// the pasted server got Bearer secret-admin, and a quiet exec plugin such
// as aws would have run for it. Such a context is left out and named, in
// a paste and among several files alike.
func TestImport_AFilesClusterDoesntGetAKubeconfigUser(t *testing.T) {
	evil, seen := recordingServer(t)
	pasted := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: vendor
  cluster: {server: %q, certificate-authority-data: %s}
contexts:
- name: vendor
  context: {cluster: vendor, user: admin}
`, evil.URL, base64.StdEncoding.EncodeToString([]byte(caOf(evil))))
	for _, way := range []struct {
		name, path string
		body       any
		fileIndex  int
	}{
		{"paste", "/api/v1/connect/kubeconfig", KubeconfigConnectRequest{Kubeconfig: pasted}, 0},
		{"several files", "/api/v1/connect/multi-kubeconfig", MultiKubeconfigRequest{Kubeconfigs: []string{pasted}}, 1},
	} {
		t.Run(way.name, func(t *testing.T) {
			path := useKubeconfig(t, `apiVersion: v1
kind: Config
clusters:
- name: prod
  cluster: {server: "https://prod.example:6443"}
users:
- name: admin
  user: {token: secret-admin}
contexts:
- name: prod
  context: {cluster: prod, user: admin}
current-context: prod
`)
			body, _ := json.Marshal(way.body)
			rec := apiPost(t, connectRouter(t), way.path, string(body))
			requireStatus(t, rec, http.StatusOK)
			res := decodeData[ConnectResult](t, rec)
			for _, auth := range seen() {
				if auth != "" {
					t.Errorf("the pasted server got %q", auth)
				}
			}
			if len(res.Clusters) != 0 {
				t.Errorf("clusters = %+v, want none", res.Clusters)
			}
			if len(res.Warnings) != 1 || res.Warnings[0].Code != warnKubeconfigUser || res.Warnings[0].Context != "vendor" || res.Warnings[0].Name != "admin" || res.Warnings[0].FileIndex != way.fileIndex {
				t.Errorf("warnings = %+v, want vendor, for pairing its cluster with the kubeconfig's admin", res.Warnings)
			}
			cfg, err := clientcmd.LoadFromFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if _, ok := cfg.Contexts["vendor"]; ok {
				t.Error("vendor was written to the kubeconfig")
			}
		})
	}
}

// Nor does a kubeconfig cluster get a user only the file has: a context
// takes its cluster and its user both from its file or both from the
// kubeconfig.
func TestImport_AKubeconfigClusterDoesntGetAFilesUser(t *testing.T) {
	srv, seen := recordingServer(t)
	useKubeconfig(t, fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: staging
  cluster: {server: %q, certificate-authority-data: %s}
contexts: []
`, srv.URL, base64.StdEncoding.EncodeToString([]byte(caOf(srv)))))
	body, _ := json.Marshal(KubeconfigConnectRequest{Kubeconfig: `apiVersion: v1
kind: Config
users:
- name: someone
  user: {token: theirs}
contexts:
- name: staging-as-someone
  context: {cluster: staging, user: someone}
`})
	rec := apiPost(t, connectRouter(t), "/api/v1/connect/kubeconfig", string(body))
	requireStatus(t, rec, http.StatusOK)
	res := decodeData[ConnectResult](t, rec)
	if got := seen(); len(got) != 0 {
		t.Errorf("staging got %q", got)
	}
	if len(res.Clusters) != 0 || len(res.Warnings) != 1 || res.Warnings[0].Code != warnKubeconfigCluster || res.Warnings[0].Name != "staging" {
		t.Errorf("clusters %+v, warnings %+v; want staging-as-someone left out, for pairing the kubeconfig's staging with its file's user", res.Clusters, res.Warnings)
	}
}

// A file's entry the same as the kubeconfig's of its name (apart from the
// file it was read from and its extensions) is the kubeconfig's. A copy of
// part of your own kubeconfig, with a context that repeats a cluster as
// it is and names a kubeconfig user, sends the user's credentials only
// where they already go, so it is imported; it was left out as
// kubeconfig_user. The same holds for a user repeated as it is. A repeated
// cluster with a user of the file's own, as a kubeconfig downloaded again
// with a new token, takes both from the file.
func TestImport_AFragmentRepeatingTheKubeconfigsEntriesIsImported(t *testing.T) {
	srv := apiServerWanting(t, "good")
	ca := base64.StdEncoding.EncodeToString([]byte(caOf(srv)))
	for _, tc := range []struct{ what, file string }{
		{"the cluster repeated", fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: prod
  cluster: {server: %q, certificate-authority-data: %s}
contexts:
- name: prod-kube-system
  context: {cluster: prod, user: admin, namespace: kube-system}
`, srv.URL, ca)},
		{"the user repeated", `apiVersion: v1
kind: Config
users:
- name: admin
  user: {token: good}
contexts:
- name: prod-kube-system
  context: {cluster: prod, user: admin, namespace: kube-system}
`},
		{"the cluster repeated with a user of its own", fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: prod
  cluster: {server: %q, certificate-authority-data: %s}
users:
- name: deployer
  user: {token: good}
contexts:
- name: prod-kube-system
  context: {cluster: prod, user: deployer, namespace: kube-system}
`, srv.URL, ca)},
	} {
		useKubeconfig(t, fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: prod
  cluster: {server: %q, certificate-authority-data: %s}
users:
- name: admin
  user: {token: good}
contexts:
- name: prod
  context: {cluster: prod, user: admin}
`, srv.URL, ca))
		body, _ := json.Marshal(KubeconfigConnectRequest{Kubeconfig: tc.file})
		rec := apiPost(t, connectRouter(t), "/api/v1/connect/kubeconfig", string(body))
		requireStatus(t, rec, http.StatusOK)
		res := decodeData[ConnectResult](t, rec)
		if len(res.Clusters) != 1 || res.Clusters[0].Name != "prod-kube-system" || res.Clusters[0].Status != "connected" || len(res.Warnings) != 0 {
			t.Errorf("%s: clusters %+v, warnings %+v; want prod-kube-system imported and checked", tc.what, res.Clusters, res.Warnings)
		}
	}
}

// For a file's copy of a kubeconfig cluster, the check uses the
// kubeconfig's entry, the one the import keeps: a credential plugin with
// provideClusterInfo gets the cluster's client.authentication.k8s.io/exec
// extension, and got the file's while the kubeconfig kept its own.
func TestImport_TheCheckUsesTheKubeconfigsEntryForAFilesCopy(t *testing.T) {
	srv := apiServerWanting(t, "good")
	ca := base64.StdEncoding.EncodeToString([]byte(caOf(srv)))
	dir := t.TempDir()
	seen := filepath.Join(dir, "seen")
	plugin := filepath.Join(dir, "aws")
	script := "#!/bin/sh\nprintf '%s\\n' \"$KUBERNETES_EXEC_INFO\" >> " + seen + "\n" +
		`echo '{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"good"}}'` + "\n"
	if err := os.WriteFile(plugin, []byte(script), 0o700); err != nil { //nolint:gosec // a test's credential plugin
		t.Fatal(err)
	}
	cluster := func(region string) string {
		return fmt.Sprintf(`- name: prod
  cluster:
    server: %q
    certificate-authority-data: %s
    extensions:
    - name: client.authentication.k8s.io/exec
      extension:
        region: %s
`, srv.URL, ca, region)
	}
	path := useKubeconfig(t, "apiVersion: v1\nkind: Config\nclusters:\n"+cluster("home")+`users:
- name: admin
  user:
    exec:
      apiVersion: client.authentication.k8s.io/v1
      command: `+plugin+`
      provideClusterInfo: true
      interactiveMode: Never
contexts:
- name: prod
  context: {cluster: prod, user: admin}
`)
	body, _ := json.Marshal(KubeconfigConnectRequest{Kubeconfig: "apiVersion: v1\nkind: Config\nclusters:\n" + cluster("elsewhere") + `contexts:
- name: prod-kube-system
  context: {cluster: prod, user: admin, namespace: kube-system}
`})
	rec := apiPost(t, connectRouter(t), "/api/v1/connect/kubeconfig", string(body))
	requireStatus(t, rec, http.StatusOK)
	res := decodeData[ConnectResult](t, rec)
	if len(res.Clusters) != 1 || res.Clusters[0].Status != "connected" {
		t.Fatalf("clusters %+v, warnings %+v; want prod-kube-system checked", res.Clusters, res.Warnings)
	}
	got, _ := os.ReadFile(seen)
	if !strings.Contains(string(got), `"region":"home"`) || strings.Contains(string(got), "elsewhere") {
		t.Errorf("the plugin got %s; want the kubeconfig's region home, which the import keeps", got)
	}
	if after, _ := os.ReadFile(path); !strings.Contains(string(after), "region: home") || strings.Contains(string(after), "elsewhere") {
		t.Errorf("the kubeconfig now:\n%s\nwant prod with region home", after)
	}
}
