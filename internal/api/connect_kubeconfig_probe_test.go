// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// execScript writes a credential plugin that prints an ExecCredential with
// token, or fails when token is "".
func execScript(t *testing.T, token string) string {
	t.Helper()
	body := "#!/bin/sh\necho 'login expired' >&2\nexit 1\n"
	if token != "" {
		body = fmt.Sprintf("#!/bin/sh\necho '{\"apiVersion\":\"client.authentication.k8s.io/v1\",\"kind\":\"ExecCredential\",\"status\":{\"token\":\"%s\"}}'\n", token)
	}
	path := filepath.Join(t.TempDir(), "aws")
	if err := os.WriteFile(path, []byte(body), 0o700); err != nil { //nolint:gosec // a test's credential plugin
		t.Fatal(err)
	}
	return path
}

func importOne(t *testing.T, kubeconfig string) ConnectedCluster {
	t.Helper()
	r := connectRouter(t)
	body, _ := json.Marshal(KubeconfigConnectRequest{Kubeconfig: kubeconfig})
	rec := apiPost(t, r, "/api/v1/connect/kubeconfig", string(body))
	requireStatus(t, rec, http.StatusOK)
	res := decodeData[ConnectResult](t, rec)
	if len(res.Clusters) != 1 {
		t.Fatalf("clusters = %+v, want one", res.Clusters)
	}
	return res.Clusters[0]
}

// An imported context is checked as it will be opened: with its
// credential plugin, its server name and its proxy, from the whole
// kubeconfig. A plugin that may start a login isn't run, and a failed check
// says why.
func TestConnectKubeconfig_ChecksTheContextAsItWillBeOpened(t *testing.T) {
	srv := apiServerWanting(t, "good")
	ca := base64.StdEncoding.EncodeToString([]byte(caOf(srv)))
	useKubeconfig(t, "apiVersion: v1\nkind: Config\n")
	kubeconfig := func(user string) string {
		return fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: c
  cluster: {server: %q, certificate-authority-data: %s}
users:
- name: u
  user:
%s
contexts:
- name: ctx
  context: {cluster: c, user: u}
`, srv.URL, ca, user)
	}
	execUser := func(cmd string) string {
		return fmt.Sprintf("    exec:\n      apiVersion: client.authentication.k8s.io/v1\n      command: %s\n      interactiveMode: Never", cmd)
	}

	if c := importOne(t, kubeconfig(execUser(execScript(t, "good")))); c.Status != "connected" {
		t.Errorf("exec plugin that gives a good token: %s %q, want connected", c.Status, c.StatusMessage)
	}
	if c := importOne(t, kubeconfig(execUser(execScript(t, "")))); c.Status != "error" || !strings.Contains(c.StatusMessage, "credential plugin") {
		t.Errorf("exec plugin that fails: %s %q, want an error naming the plugin", c.Status, c.StatusMessage)
	}
	if c := importOne(t, kubeconfig("    token: bad")); c.Status != "error" || !strings.Contains(c.StatusMessage, "refused") {
		t.Errorf("refused token: %s %q, want an error saying it was refused", c.Status, c.StatusMessage)
	}
	if c := importOne(t, kubeconfig(execUser("kubelogin"))); c.Status != "unknown" || !strings.Contains(c.StatusMessage, "signs in") {
		t.Errorf("kubelogin: %s %q, want it left unchecked until opened", c.Status, c.StatusMessage)
	}
}

// A server whose certificate names another host is reached by the name
// the kubeconfig gives for TLS, as client-go does.
func TestConnectKubeconfig_ChecksWithTheTLSServerName(t *testing.T) {
	srv := apiServerWanting(t, "good")
	ca := base64.StdEncoding.EncodeToString([]byte(caOf(srv)))
	useKubeconfig(t, "apiVersion: v1\nkind: Config\n")
	// httptest's certificate names example.com; reach it as localhost.
	server := strings.Replace(srv.URL, "127.0.0.1", "localhost", 1)
	c := importOne(t, fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: c
  cluster: {server: %q, certificate-authority-data: %s, tls-server-name: example.com}
users:
- name: u
  user: {token: good}
contexts:
- name: ctx
  context: {cluster: c, user: u}
`, server, ca))
	if c.Status != "connected" {
		t.Errorf("tls-server-name: %s %q, want connected", c.Status, c.StatusMessage)
	}
}
