// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

// A folder scan leaves out a context that pairs its file's cluster with a
// kubeconfig user, as a paste and several files do, and names the file.
func TestConnectDirectory_LeavesOutAMixedContext(t *testing.T) {
	vendor, seen := recordingServer(t)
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
	dir := t.TempDir()
	file := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: vendor
  cluster: {server: %q, certificate-authority-data: %s}
contexts:
- name: vendor
  context: {cluster: vendor, user: admin}
`, vendor.URL, base64.StdEncoding.EncodeToString([]byte(caOf(vendor))))
	if err := os.WriteFile(filepath.Join(dir, "vendor.yaml"), []byte(file), 0o600); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(DirectoryScanRequest{Path: dir})
	rec := apiPost(t, connectRouter(t), "/api/v1/connect/directory", string(body))
	requireStatus(t, rec, http.StatusOK)
	res := decodeData[ConnectResult](t, rec)
	for _, auth := range seen() {
		if auth != "" {
			t.Errorf("vendor got %q", auth)
		}
	}
	if len(res.Warnings) != 1 || res.Warnings[0].Code != warnKubeconfigUser || res.Warnings[0].File != "vendor.yaml" {
		t.Errorf("warnings = %+v, want vendor.yaml's vendor left out as kubeconfig_user", res.Warnings)
	}
	if after, _ := os.ReadFile(path); !bytes.Equal(before, after) {
		t.Errorf("the kubeconfig changed:\n%s", after)
	}
}

// Scanning the folder the kubeconfig itself is in, the context KubeGlass
// made (and marked) among its contexts, changes nothing in it.
func TestConnectDirectory_OfTheKubeconfigsOwnFolderChangesNothing(t *testing.T) {
	srv := twoUserServer(t)
	path := useKubeconfig(t, "apiVersion: v1\nkind: Config\n")
	r := connectRouter(t)
	rec := apiPost(t, r, "/api/v1/connect/token", `{"server":"`+srv.URL+`","token":"tok-alice","name":"prod","caCert":`+jsonString(caOf(srv))+`}`)
	requireStatus(t, rec, http.StatusOK)
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(DirectoryScanRequest{Path: filepath.Dir(path)})
	rec = apiPost(t, r, "/api/v1/connect/directory", string(body))
	requireStatus(t, rec, http.StatusOK)
	res := decodeData[ConnectResult](t, rec)
	if after, _ := os.ReadFile(path); !bytes.Equal(before, after) {
		t.Errorf("the kubeconfig changed:\n%s\nto\n%s", before, after)
	}
	if len(res.Clusters) != 1 || res.Clusters[0].Name != "prod" || len(res.Renamed) != 0 {
		t.Errorf("clusters %+v, renamed %+v; want prod as it was", res.Clusters, res.Renamed)
	}
}
