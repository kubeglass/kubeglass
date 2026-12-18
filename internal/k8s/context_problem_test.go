// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"os"
	"path/filepath"
	"testing"

	"k8s.io/client-go/tools/clientcmd/api"
)

func TestContextProblem(t *testing.T) {
	home, err := os.UserHomeDir()
	if err != nil {
		t.Skip("no home folder")
	}
	missing := filepath.Join(home, ".kube", "kubeglass-test-missing.crt")
	cfg := &api.Config{
		Clusters: map[string]*api.Cluster{
			"ok":       {Server: "https://127.0.0.1:1"},
			"noserver": {},
			"badca":    {Server: "https://127.0.0.1:1", CertificateAuthority: missing},
		},
		AuthInfos: map[string]*api.AuthInfo{
			"token": {Token: "x"},
			"cert":  {ClientCertificate: missing, ClientKeyData: []byte("key")},
		},
		Contexts: map[string]*api.Context{
			"fine":     {Cluster: "ok", AuthInfo: "token"},
			"cert":     {Cluster: "ok", AuthInfo: "cert"},
			"ca":       {Cluster: "badca", AuthInfo: "token"},
			"nocl":     {Cluster: "gone", AuthInfo: "token"},
			"nouser":   {Cluster: "ok", AuthInfo: "nobody"},
			"noserver": {Cluster: "noserver", AuthInfo: "token"},
		},
	}
	tests := map[string]string{
		"fine":     "",
		"cert":     "the client certificate ~/.kube/kubeglass-test-missing.crt doesn't exist",
		"ca":       "the CA certificate ~/.kube/kubeglass-test-missing.crt doesn't exist",
		"nocl":     `its cluster entry "gone" isn't in the kubeconfig`,
		"nouser":   `its user entry "nobody" isn't in the kubeconfig`,
		"noserver": `its cluster entry "noserver" has no server address`,
		"absent":   "it isn't in the kubeconfig",
		"":         "the kubeconfig has no current context",
	}
	for name, want := range tests {
		if got := ContextProblem(cfg, name); got != want {
			t.Errorf("ContextProblem(%q) = %q, want %q", name, got, want)
		}
	}
}

// A container whose UID isn't in /etc/passwd (OpenShift's random UIDs)
// gets HOME=/: every path was then under it, written "~/etc/…", and the
// file name only never came. A home of "/" is no home.
func TestAHomeOfSlashIsNoHome(t *testing.T) {
	t.Setenv("HOME", "/")
	if got := homePath("/etc/kubeglass/user.crt"); got != "/etc/kubeglass/user.crt" {
		t.Errorf("homePath = %q, want the path as it is", got)
	}
	if got := fileName("/etc/kubeglass/user.crt"); got != "user.crt" {
		t.Errorf("fileName = %q, want the file's name", got)
	}
}
