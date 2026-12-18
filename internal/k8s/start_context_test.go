// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A current context whose client certificate file is gone sent KubeGlass
// to the setup screen, though another context worked. It starts on the
// first context that can be used, in the order a missing current context
// falls back in.
func TestNewKubeManager_BrokenCurrentContextStartsOnAnother(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	kubeconfig := `apiVersion: v1
kind: Config
current-context: work
clusters:
- name: work
  cluster: {server: "https://127.0.0.1:1"}
- name: colima
  cluster: {server: "https://127.0.0.1:2"}
users:
- name: work
  user: {client-certificate: ` + filepath.Join(dir, "missing.crt") + `, client-key: ` + filepath.Join(dir, "missing.key") + `}
- name: colima
  user: {token: x}
contexts:
- name: work
  context: {cluster: work, user: work}
- name: colima
  context: {cluster: colima, user: colima}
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
	if km.CurrentContext() != "colima" || km.RESTConfig().Host != "https://127.0.0.1:2" {
		t.Fatalf("started on %q (%s), want colima", km.CurrentContext(), km.RESTConfig().Host)
	}
	// The contexts list marks kubectl's current context, and says why
	// KubeGlass can't use it, for the page to say so.
	contexts, err := km.ListContexts()
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range contexts {
		switch c.Name {
		case "work":
			if !c.KubeconfigCurrent || !strings.Contains(c.Problem, "missing.crt doesn't exist") {
				t.Errorf("work = %+v, want the kubeconfig's current context with its problem", c)
			}
		case "colima":
			if c.KubeconfigCurrent || c.Problem != "" || !c.IsCurrent {
				t.Errorf("colima = %+v, want KubeGlass's current context, without a problem", c)
			}
		}
	}
}

// The note says which context couldn't be used and why, in plain words.
func TestNewKubeManager_StartNote(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	write := func(current string) {
		t.Helper()
		kubeconfig := `apiVersion: v1
kind: Config
current-context: ` + current + `
clusters:
- name: colima
  cluster: {server: "https://127.0.0.1:2"}
users:
- name: work
  user: {client-certificate: ` + filepath.Join(dir, "missing.crt") + `, client-key: ` + filepath.Join(dir, "missing.key") + `}
- name: colima
  user: {token: x}
contexts:
- name: work
  context: {cluster: colima, user: work}
- name: colima
  context: {cluster: colima, user: colima}
- name: lost
  context: {cluster: gone, user: colima}
`
		if err := os.WriteFile(path, []byte(kubeconfig), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("KUBECONFIG", path)
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	tests := []struct{ current, problem string }{
		{"work", "the client certificate " + filepath.Join(dir, "missing.crt") + " doesn't exist; the client key " + filepath.Join(dir, "missing.key") + " doesn't exist"},
		{"lost", `its cluster entry "gone" isn't in the kubeconfig`},
		{"prod-that-was-deleted", "it isn't in the kubeconfig"},
		{`""`, "the kubeconfig has no current context"},
	}
	for _, tt := range tests {
		write(tt.current)
		km, err := NewKubeManager()
		if err != nil {
			t.Fatalf("%s: NewKubeManager: %v", tt.current, err)
		}
		want := &StartNote{Context: strings.Trim(tt.current, `"`), Problem: tt.problem, Started: "colima"}
		if got := km.StartNote(); got == nil || *got != *want {
			t.Errorf("%s: StartNote() = %+v, want %+v", tt.current, got, want)
		}
	}
	write("colima")
	if km, err := NewKubeManager(); err != nil || km.StartNote() != nil {
		t.Errorf("on a current context that works: %v, note %+v; want none", err, km.StartNote())
	}
}

// With no context that can be used KubeGlass waits on the setup screen,
// which says why for the current one.
func TestNewKubeManager_NoContextCanBeUsed(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	if err := os.WriteFile(path, []byte("apiVersion: v1\nkind: Config\ncurrent-context: work\ncontexts:\n- name: work\n  context: {cluster: gone, user: gone}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	if _, err := NewKubeManager(); err == nil || !strings.Contains(err.Error(), `context "work"`) {
		t.Errorf("NewKubeManager: %v, want the current context's error", err)
	}
}
