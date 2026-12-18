// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"testing"
)

// A kubeconfig from Headlamp names its contexts in the headlamp_info
// extension; an import shows that name.
func TestConnectImport_HeadlampCustomName(t *testing.T) {
	t.Setenv("KUBECONFIG", filepath.Join(t.TempDir(), "config"))
	r := connectRouter(t)
	kubeconfig := `apiVersion: v1
kind: Config
clusters:
- name: eks
  cluster:
    server: https://eks.example.com
users:
- name: me
  user:
    token: token
contexts:
- name: arn:aws:eks:eu-west-1:1:cluster/shop
  context:
    cluster: eks
    user: me
    extensions:
    - name: headlamp_info
      extension:
        customName: Shop EU
- name: plain
  context:
    cluster: eks
    user: me
`
	body, err := json.Marshal(map[string]any{"skipValidation": true, "kubeconfigs": []string{kubeconfig}})
	if err != nil {
		t.Fatal(err)
	}
	rec := apiPost(t, r, "/api/v1/connect/multi-kubeconfig", string(body))
	requireStatus(t, rec, http.StatusOK)
	var resp ConnectResult
	decodeAPIResponse(t, rec, &resp)
	names := map[string]string{}
	for _, c := range resp.Clusters {
		names[c.Name] = c.DisplayName
	}
	if names["arn:aws:eks:eu-west-1:1:cluster/shop"] != "Shop EU" || names["plain"] != "plain" {
		t.Errorf("display names = %v", names)
	}
}
