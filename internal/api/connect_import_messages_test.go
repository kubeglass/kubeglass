// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"k8s.io/client-go/tools/clientcmd"
)

// A kubeconfig that isn't valid YAML is refused with the parser's words,
// which name the line.
func TestConnectKubeconfig_SaysWhereTheYAMLIsWrong(t *testing.T) {
	useKubeconfig(t, "apiVersion: v1\nkind: Config\n")
	body, _ := json.Marshal(KubeconfigConnectRequest{Kubeconfig: "apiVersion: v1\nkind: Config\nclusters:\n- name: a\n  cluster:\n server: x\ncontexts: []\n"})
	rec := apiPost(t, connectRouter(t), "/api/v1/connect/kubeconfig", string(body))
	requireStatus(t, rec, http.StatusBadRequest)
	var answer struct{ Error, Message string }
	_ = json.Unmarshal(rec.Body.Bytes(), &answer)
	if answer.Error != "invalid_kubeconfig" || !strings.Contains(answer.Message, "line") {
		t.Errorf("answer %s %q, want invalid_kubeconfig naming the line", answer.Error, answer.Message)
	}

	multi, _ := json.Marshal(MultiKubeconfigRequest{Kubeconfigs: []string{"apiVersion: v1\nclusters:\n- name: a\n  cluster:\n server: x\n"}, SkipValidation: true})
	rec = apiPost(t, connectRouter(t), "/api/v1/connect/multi-kubeconfig", string(multi))
	requireStatus(t, rec, http.StatusOK)
	if res := decodeData[ConnectResult](t, rec); len(res.Warnings) != 1 || res.Warnings[0].Code != warnUnreadable || res.Warnings[0].FileIndex != 1 || !strings.Contains(res.Warnings[0].Detail, "line") {
		t.Errorf("warnings = %+v, want file 1 unreadable with the YAML error", res.Warnings)
	}
}

// A context that names a cluster or user found neither in its file nor in
// the kubeconfig is left out and named; one that names a cluster already
// in the kubeconfig is a fragment, and is added and checked.
func TestConnectKubeconfig_ResolvesContextsAgainstTheKubeconfigToo(t *testing.T) {
	srv := apiServerWanting(t, "good")
	ca := base64.StdEncoding.EncodeToString([]byte(caOf(srv)))
	path := useKubeconfig(t, fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: staging
  cluster: {server: %q, certificate-authority-data: %s}
users:
- name: staging-admin
  user: {token: good}
contexts:
- name: staging
  context: {cluster: staging, user: staging-admin}
`, srv.URL, ca))
	body, _ := json.Marshal(KubeconfigConnectRequest{Kubeconfig: `apiVersion: v1
kind: Config
contexts:
- name: staging-kube-system
  context: {cluster: staging, user: staging-admin, namespace: kube-system}
- name: ghost
  context: {cluster: nope, user: staging-admin}
`})
	rec := apiPost(t, connectRouter(t), "/api/v1/connect/kubeconfig", string(body))
	requireStatus(t, rec, http.StatusOK)
	res := decodeData[ConnectResult](t, rec)
	if len(res.Clusters) != 1 || res.Clusters[0].Name != "staging-kube-system" || res.Clusters[0].Status != "connected" {
		t.Errorf("clusters = %+v, want the fragment's context, checked", res.Clusters)
	}
	if want := (ImportWarning{Code: warnMissingCluster, Context: "ghost", Name: "nope"}); len(res.Warnings) != 1 || res.Warnings[0].Code != want.Code || res.Warnings[0].Context != want.Context || res.Warnings[0].Name != want.Name {
		t.Errorf("warnings = %+v, want ghost with its missing cluster nope", res.Warnings)
	}
	cfg, err := clientcmd.LoadFromFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := cfg.Contexts["ghost"]; ok {
		t.Error("ghost was written to the kubeconfig")
	}
	if c, ok := cfg.Contexts["staging-kube-system"]; !ok || c.Cluster != "staging" || c.Namespace != "kube-system" {
		t.Errorf("staging-kube-system = %+v, want it on staging's cluster", c)
	}
}
