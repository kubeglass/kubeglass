// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	api "k8s.io/client-go/tools/clientcmd/api"
)

// Not parallel: it changes the package-wide limits.
func TestSetClientRateLimits(t *testing.T) {
	if qps, burst := configuredQPS(), configuredBurst(); qps != defaultQPS || burst != defaultBurst {
		t.Fatalf("before = %v/%v, want the defaults %v/%v", qps, burst, defaultQPS, defaultBurst)
	}
	t.Cleanup(func() { clientQPS.Store(0); clientBurst.Store(0) })

	SetClientRateLimits(0, -1) // ignored
	if qps, burst := configuredQPS(), configuredBurst(); qps != defaultQPS || burst != defaultBurst {
		t.Errorf("after invalid values = %v/%v, want the defaults", qps, burst)
	}
	SetClientRateLimits(12.5, 30)
	if qps, burst := configuredQPS(), configuredBurst(); qps != 12.5 || burst != 30 {
		t.Errorf("after SetClientRateLimits(12.5, 30) = %v/%v", qps, burst)
	}
}

func TestKubeconfigDefaultPath_Fallback(t *testing.T) {
	t.Setenv("KUBECONFIG", "")

	p := kubeconfigDefaultPath()
	home, _ := os.UserHomeDir()
	expected := filepath.Join(home, ".kube", "config")
	if p != expected {
		t.Errorf("kubeconfigDefaultPath() = %q, want %q", p, expected)
	}
}

func TestKubeconfigDefaultPath_EnvVar(t *testing.T) {
	t.Setenv("KUBECONFIG", "/tmp/test-kubeconfig")

	p := kubeconfigDefaultPath()
	if p != "/tmp/test-kubeconfig" {
		t.Errorf("kubeconfigDefaultPath() = %q, want /tmp/test-kubeconfig", p)
	}
}

func TestDetectAuthInfoType(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name     string
		authInfo *api.AuthInfo
		want     string
	}{
		{"nil", nil, "unknown"},
		{"empty", &api.AuthInfo{}, "unknown"},
		{"token", &api.AuthInfo{Token: "abc"}, "token"},
		{"token file", &api.AuthInfo{TokenFile: "/path/to/token"}, "token"},
		{"certificate", &api.AuthInfo{ClientCertificate: "/path/to/cert"}, "certificate"},
		{"certificate data", &api.AuthInfo{ClientCertificateData: []byte("cert-data")}, "certificate"},
		{"basic auth", &api.AuthInfo{Username: "admin"}, "basic-auth"},
		{"exec generic", &api.AuthInfo{Exec: &api.ExecConfig{Command: "my-plugin"}}, "exec"},
		{"exec aws", &api.AuthInfo{Exec: &api.ExecConfig{Command: "aws-iam-authenticator"}}, "aws-exec"},
		{"exec eks", &api.AuthInfo{Exec: &api.ExecConfig{Command: "aws eks get-token"}}, "aws-exec"},
		{"exec gke", &api.AuthInfo{Exec: &api.ExecConfig{Command: "gke-gcloud-auth-plugin"}}, "gcp-exec"},
		{"exec gcloud", &api.AuthInfo{Exec: &api.ExecConfig{Command: "gcloud"}}, "gcp-exec"},
		{"exec kubelogin", &api.AuthInfo{Exec: &api.ExecConfig{Command: "kubelogin"}}, "azure-exec"},
		{"exec azure", &api.AuthInfo{Exec: &api.ExecConfig{Command: "azure-kubelogin"}}, "azure-exec"},
		{"exec openshift", &api.AuthInfo{Exec: &api.ExecConfig{Command: "oc"}}, "openshift-exec"},
		{"auth provider gcp", &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{Name: "gcp"}}, "gcp-auth-provider"},
		{"auth provider azure", &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{Name: "azure"}}, "azure-auth-provider"},
		{"auth provider oidc", &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{Name: "oidc"}}, "oidc"},
		{"auth provider other", &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{Name: "custom"}}, "auth-provider-custom"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := detectAuthInfoType(tt.authInfo)
			if got != tt.want {
				t.Errorf("detectAuthInfoType() = %q, want %q", got, tt.want)
			}
		})
	}
}

// In a cluster the one context's credentials are the service account's,
// for the namespace KubeGlass runs in.
func TestContextNamespace_InCluster(t *testing.T) {
	t.Parallel()
	km := &KubeManager{inCluster: true, currentContext: "in-cluster", podNamespace: "kubeglass"}
	if ns := km.ContextNamespace("in-cluster"); ns != "kubeglass" {
		t.Errorf("in-cluster context namespace %q, want kubeglass", ns)
	}
	if ns := km.ContextNamespace("some-ctx"); ns != "" {
		t.Errorf("expected empty namespace for a context that isn't there, got %q", ns)
	}
}

func TestInClusterNamespace(t *testing.T) {
	t.Parallel()
	file := func(content string) string {
		path := filepath.Join(t.TempDir(), "namespace")
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	env := func(v string) func(string) string {
		return func(key string) string {
			if key == "POD_NAMESPACE" {
				return v
			}
			return ""
		}
	}
	tests := []struct {
		name, env, file, want string
	}{
		{"the service account's file", "", file("kubeglass\n"), "kubeglass"},
		{"POD_NAMESPACE first", "team-a", file("kubeglass\n"), "team-a"},
		{"no file", "", filepath.Join(t.TempDir(), "missing"), ""},
		{"not a namespace", "", file("Not/A Namespace"), ""},
		{"an invalid POD_NAMESPACE", "BAD_NS", file("kubeglass\n"), ""},
	}
	for _, tt := range tests {
		if got := inClusterNamespace(env(tt.env), tt.file); got != tt.want {
			t.Errorf("%s: %q, want %q", tt.name, got, tt.want)
		}
	}
}

func TestContextNamespace_EmptyName(t *testing.T) {
	t.Parallel()
	km := &KubeManager{}
	if ns := km.ContextNamespace(""); ns != "" {
		t.Errorf("expected empty namespace for empty context name, got %q", ns)
	}
}

func TestStartCandidates(t *testing.T) {
	t.Parallel()
	contexts := map[string]*api.Context{"prod": {}, "dev": {}, "ci": {}}
	tests := []struct {
		name string
		cfg  api.Config
		want []string
	}{
		{"current context first", api.Config{CurrentContext: "prod", Contexts: contexts}, []string{"prod", "ci", "dev"}},
		{"no current context", api.Config{Contexts: contexts}, []string{"ci", "dev", "prod"}},
		{"current context missing", api.Config{CurrentContext: "gone", Contexts: contexts}, []string{"ci", "dev", "prod"}},
		{"no contexts", api.Config{}, []string{}},
	}
	for _, tt := range tests {
		if got := startCandidates(&tt.cfg); !slices.Equal(got, tt.want) {
			t.Errorf("%s: startCandidates() = %q, want %q", tt.name, got, tt.want)
		}
	}
}

func TestNewKubeManagerWithoutCurrentContext(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	kubeconfig := `apiVersion: v1
kind: Config
clusters:
- name: b
  cluster: {server: "https://127.0.0.1:1"}
- name: a
  cluster: {server: "https://127.0.0.1:2"}
users:
- name: u
  user: {token: x}
contexts:
- name: b
  context: {cluster: b, user: u}
- name: a
  context: {cluster: a, user: u}
`
	if err := os.WriteFile(path, []byte(kubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	t.Setenv("KUBERNETES_SERVICE_HOST", "")

	km, err := NewKubeManager()
	if err != nil {
		t.Fatalf("NewKubeManager: %v", err)
	}
	if km.CurrentContext() != "a" {
		t.Fatalf("CurrentContext() = %q, want %q", km.CurrentContext(), "a")
	}
	if km.RESTConfig().Host != "https://127.0.0.1:2" {
		t.Fatalf("Host = %q, want the server of context a", km.RESTConfig().Host)
	}
}
