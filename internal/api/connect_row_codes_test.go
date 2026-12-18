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
	"testing"
	"time"
)

// An import's rows say why a cluster wasn't checked or didn't answer as a
// code, with the cluster's, the plugin's or the network's own words apart,
// for the page to word in the user's language; statusMessage keeps the
// English. The rows were the server's English under translated headings.
func TestConnectKubeconfig_RowsSayWhyAsCodes(t *testing.T) {
	was := checkWait
	checkWait = time.Second
	t.Cleanup(func() { checkWait = was })
	srv := apiServerWanting(t, "good")
	slow := filepath.Join(t.TempDir(), "aws")
	if err := os.WriteFile(slow, []byte("#!/bin/sh\nsleep 3\n"), 0o700); err != nil { //nolint:gosec // a test's credential plugin
		t.Fatal(err)
	}
	useKubeconfig(t, "apiVersion: v1\nkind: Config\n")
	file := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: good
  cluster: {server: %q, certificate-authority-data: %s}
- name: down
  cluster: {server: "https://127.0.0.1:1"}
users:
- name: refused
  user: {token: bad}
- name: signin
  user:
    exec: {apiVersion: client.authentication.k8s.io/v1, command: kubelogin, interactiveMode: IfAvailable}
- name: slow
  user:
    exec: {apiVersion: client.authentication.k8s.io/v1, command: %s, interactiveMode: Never}
contexts:
- name: refused
  context: {cluster: good, user: refused}
- name: down
  context: {cluster: down, user: refused}
- name: signin
  context: {cluster: good, user: signin}
- name: slow
  context: {cluster: good, user: slow}
`, srv.URL, base64.StdEncoding.EncodeToString([]byte(caOf(srv))), slow)
	body, _ := json.Marshal(KubeconfigConnectRequest{Kubeconfig: file})
	rec := apiPost(t, connectRouter(t), "/api/v1/connect/kubeconfig", string(body))
	requireStatus(t, rec, http.StatusOK)
	rows := map[string]ConnectedCluster{}
	for _, c := range decodeData[ConnectResult](t, rec).Clusters {
		rows[c.Name] = c
	}
	for _, want := range []struct {
		name, status, code string
		detail             bool
		seconds            int
	}{
		{"refused", "error", "token_refused", false, 0},
		{"down", "error", "unreachable", true, 0},
		{"signin", "unknown", "not_checked_sign_in", false, 0},
		{"slow", "unknown", "not_checked_plugin", false, 1},
	} {
		c := rows[want.name]
		if c.Status != want.status || c.StatusCode != want.code || (c.StatusDetail != "") != want.detail || c.StatusSeconds != want.seconds || c.StatusMessage == "" {
			t.Errorf("%s: %s %q detail %q seconds %d (%q); want %s %s, detail %v, seconds %d, and the English",
				want.name, c.Status, c.StatusCode, c.StatusDetail, c.StatusSeconds, c.StatusMessage, want.status, want.code, want.detail, want.seconds)
		}
	}
}
