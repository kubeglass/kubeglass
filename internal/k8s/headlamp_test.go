// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"k8s.io/client-go/tools/clientcmd"
)

const headlampKubeconfig = `apiVersion: v1
kind: Config
current-context: shop
clusters:
- name: eks
  cluster:
    server: https://127.0.0.1:6443
contexts:
- name: arn:aws:eks:eu-west-1:123456789012:cluster/shop
  context:
    cluster: eks
    user: me
    extensions:
    - name: headlamp_info
      extension:
        customName: "  Shop (EU)  "
        source: kubeconfig
- name: plain
  context:
    cluster: eks
    user: me
- name: other-extension
  context:
    cluster: eks
    user: me
    extensions:
    - name: something_else
      extension:
        customName: not-ours
users:
- name: me
  user:
    token: t
`

func TestKubeconfigDisplayName(t *testing.T) {
	cfg, err := clientcmd.Load([]byte(headlampKubeconfig))
	if err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{
		"arn:aws:eks:eu-west-1:123456789012:cluster/shop": "Shop (EU)",
		"plain":           "",
		"other-extension": "",
	} {
		if got := KubeconfigDisplayName(cfg.Contexts[name]); got != want {
			t.Errorf("KubeconfigDisplayName(%s) = %q, want %q", name, got, want)
		}
	}
	if got := KubeconfigDisplayName(nil); got != "" {
		t.Errorf("KubeconfigDisplayName(nil) = %q", got)
	}
}

func TestKubeconfigDisplayName_SurvivesWrite(t *testing.T) {
	// An imported context is merged into KubeGlass's kubeconfig; the name
	// has to come back when that file is read again.
	cfg, err := clientcmd.Load([]byte(headlampKubeconfig))
	if err != nil {
		t.Fatal(err)
	}
	out, err := clientcmd.Write(*cfg)
	if err != nil {
		t.Fatal(err)
	}
	again, err := clientcmd.Load(out)
	if err != nil {
		t.Fatal(err)
	}
	if got := KubeconfigDisplayName(again.Contexts["arn:aws:eks:eu-west-1:123456789012:cluster/shop"]); got != "Shop (EU)" {
		t.Errorf("after a write the name is %q", got)
	}
}

func TestListContexts_HeadlampName(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(headlampKubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	km := kubeconfigKM(t, "https://127.0.0.1:6443")

	ctxs, err := km.ListContexts()
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, c := range ctxs {
		got[c.Name] = c.DisplayName
	}
	if got["arn:aws:eks:eu-west-1:123456789012:cluster/shop"] != "Shop (EU)" || got["plain"] != "" {
		t.Errorf("display names = %v", got)
	}
}

func TestCleanDisplayName(t *testing.T) {
	long := strings.Repeat("é", maxDisplayName+5)
	for in, want := range map[string]string{
		"  prod  ":        "prod",
		"two\nlines\tok":  "twolinesok",
		long:              strings.Repeat("é", maxDisplayName),
		"":                "",
		"\x00\x1b[31mred": "[31mred",
	} {
		if got := CleanDisplayName(in); got != want {
			t.Errorf("CleanDisplayName(%q) = %q, want %q", in, got, want)
		}
	}
}
