// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"k8s.io/client-go/tools/clientcmd"
)

const pastedKubeconfig = `apiVersion: v1
kind: Config
clusters:
- name: kind-dev
  cluster: {server: "https://127.0.0.1:6443", insecure-skip-tls-verify: true}
users:
- name: kind-dev
  user: {token: abc}
contexts:
- name: kind-dev
  context: {cluster: kind-dev, user: kind-dev}
`

func kubeconfigAt(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config")
	if content != "" {
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("KUBECONFIG", path)
	return path
}

func TestMergeKubeconfig_IntoMissingFile(t *testing.T) {
	path := kubeconfigAt(t, "")

	ctx, err := mergeKubeconfig(clientcmd.NewDefaultPathOptions(), []byte(pastedKubeconfig))
	if err != nil {
		t.Fatalf("merge: %v", err)
	}
	if ctx != "kind-dev" {
		t.Errorf("context = %q, want kind-dev (the only context)", ctx)
	}
	saved, err := clientcmd.LoadFromFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if saved.CurrentContext != "kind-dev" || saved.Clusters["kind-dev"] == nil {
		t.Errorf("saved config = %+v", saved)
	}
}

func TestMergeKubeconfig_KeepsExistingEntriesAndCurrentContext(t *testing.T) {
	existing := strings.NewReplacer("kind-dev", "prod").Replace(pastedKubeconfig) + "current-context: prod\n"
	path := kubeconfigAt(t, existing)

	ctx, err := mergeKubeconfig(clientcmd.NewDefaultPathOptions(), []byte(pastedKubeconfig))
	if err != nil {
		t.Fatalf("merge: %v", err)
	}
	if ctx != "prod" {
		t.Errorf("context = %q, want the existing current context", ctx)
	}
	saved, _ := clientcmd.LoadFromFile(path)
	if len(saved.Contexts) != 2 {
		t.Errorf("contexts = %d, want both", len(saved.Contexts))
	}
}

func TestMergeKubeconfig_Rejects(t *testing.T) {
	tests := map[string]struct{ existing, pasted, want string }{
		"not yaml":        {"", "{{{", "not a valid kubeconfig"},
		"no context":      {"", "apiVersion: v1\nkind: Config\n", "no current-context"},
		"name clash":      {pastedKubeconfig, pastedKubeconfig, `a cluster named "kind-dev"`},
		"missing cluster": {"", strings.Replace(pastedKubeconfig, "{cluster: kind-dev,", "{cluster: nope,", 1), "nope"},
	}
	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			path := kubeconfigAt(t, tt.existing)
			_, err := mergeKubeconfig(clientcmd.NewDefaultPathOptions(), []byte(tt.pasted))
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("error = %v, want one mentioning %q", err, tt.want)
			}
			if data, _ := os.ReadFile(path); string(data) != tt.existing {
				t.Error("a rejected kubeconfig changed the file")
			}
		})
	}
}

func TestHandleAddKubeconfig_OnlyLocalJSONRequests(t *testing.T) {
	kubeconfigAt(t, "")
	payload, _ := json.Marshal(map[string]string{"kubeconfig": pastedKubeconfig})
	body := string(payload)

	tests := []struct {
		name, remote, contentType string
		want                      int
	}{
		{"remote client", "192.168.1.20:5000", "application/json", http.StatusForbidden},
		{"form post", "127.0.0.1:5000", "text/plain", http.StatusUnsupportedMediaType},
		{"local JSON", "127.0.0.1:5000", "application/json", http.StatusOK},
	}
	for _, tt := range tests {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/setup/kubeconfig", strings.NewReader(body))
		req.RemoteAddr = tt.remote
		req.Header.Set("Content-Type", tt.contentType)
		rec := httptest.NewRecorder()
		added := make(chan struct{}, 1)
		handleAddKubeconfig(rec, req, added)
		if rec.Code != tt.want {
			t.Errorf("%s: status = %d, want %d (%s)", tt.name, rec.Code, tt.want, rec.Body.String())
		}
		if (len(added) == 1) != (tt.want == http.StatusOK) {
			t.Errorf("%s: added signal = %d", tt.name, len(added))
		}
	}
}

// A reverse proxy on the same machine connects from 127.0.0.1 for every
// visitor; the headers it adds say the request came from elsewhere.
func TestSetup_RefusesRequestsThroughAProxy(t *testing.T) {
	kubeconfigAt(t, pastedKubeconfig)
	payload, _ := json.Marshal(map[string]string{"kubeconfig": pastedKubeconfig})
	for _, header := range []string{"X-Forwarded-For", "X-Real-Ip", "Forwarded", "X-Forwarded-Host", "X-Forwarded-Proto", "Via"} {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/setup/kubeconfig", strings.NewReader(string(payload)))
		req.RemoteAddr = "127.0.0.1:5000"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(header, "203.0.113.9")
		rec := httptest.NewRecorder()
		added := make(chan struct{}, 1)
		handleAddKubeconfig(rec, req, added)
		if rec.Code != http.StatusForbidden || len(added) != 0 {
			t.Errorf("kubeconfig with %s: status %d, want 403", header, rec.Code)
		}

		req = httptest.NewRequest(http.MethodPost, "/api/v1/setup/use-context", strings.NewReader(`{"context":"kind-dev"}`))
		req.RemoteAddr = "127.0.0.1:5000"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(header, "203.0.113.9")
		rec = httptest.NewRecorder()
		handleUseContext(rec, req, added)
		if rec.Code != http.StatusForbidden || len(added) != 0 {
			t.Errorf("use-context with %s: status %d, want 403", header, rec.Code)
		}
	}
}

func TestIsLoopback(t *testing.T) {
	t.Parallel()
	for addr, want := range map[string]bool{
		"127.0.0.1:80": true, "[::1]:80": true, "10.0.0.5:80": false, "example.com:80": false, "garbage": false,
	} {
		if got := isLoopback(addr); got != want {
			t.Errorf("isLoopback(%q) = %v, want %v", addr, got, want)
		}
	}
}

func TestDescribeKubeconfigProblem(t *testing.T) {
	cause := errors.New("client-go detail")
	dir := t.TempDir()
	write := func(name, content string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	tests := map[string]struct{ path, want string }{
		"missing":          {filepath.Join(dir, "none"), "no kubeconfig file yet"},
		"no contexts":      {write("empty", "apiVersion: v1\nkind: Config\n"), "no contexts"},
		"no current":       {write("nocurrent", pastedKubeconfig), "no current context"},
		"dangling current": {write("dangling", pastedKubeconfig+"current-context: gone\n"), "current context, gone, isn't in it"},
		"broken current": {
			write("broken", strings.Replace(pastedKubeconfig, "user: {token: abc}", "user: {client-certificate: missing.crt, client-key-data: a2V5}", 1)+"current-context: kind-dev\n"),
			"Its current context, kind-dev, can't be used because the client certificate " + filepath.Join(dir, "missing.crt") + " doesn't exist.",
		},
	}
	for name, tt := range tests {
		if got := describeKubeconfigProblem(tt.path, cause); !strings.Contains(got, tt.want) {
			t.Errorf("%s: %q does not mention %q", name, got, tt.want)
		}
	}
}

func TestKubeconfigContexts(t *testing.T) {
	two := strings.Replace(pastedKubeconfig, "contexts:\n", "contexts:\n- name: prod\n  context: {cluster: kind-dev, user: kind-dev}\n", 1)
	two = strings.Replace(two, "users:\n", "users:\n- name: work\n  user: {client-certificate: missing.crt, client-key-data: a2V5}\n", 1)
	two = strings.Replace(two, "contexts:\n", "contexts:\n- name: work\n  context: {cluster: kind-dev, user: work}\n", 1) + "current-context: work\n"
	path := kubeconfigAt(t, two)
	got, current, problems := kubeconfigContexts(path)
	if strings.Join(got, ",") != "kind-dev,prod,work" || current != "work" {
		t.Errorf("contexts = %v, current %q; want kind-dev, prod and work, sorted, and work", got, current)
	}
	// A relative path in the file is relative to the file, as kubectl reads it.
	if want := "the client certificate " + filepath.Join(filepath.Dir(path), "missing.crt") + " doesn't exist"; len(problems) != 1 || problems["work"] != want {
		t.Errorf("problems = %v, want work: %q", problems, want)
	}
	if got, _, _ := kubeconfigContexts(filepath.Join(t.TempDir(), "missing")); got == nil || len(got) != 0 {
		t.Errorf("missing file: contexts = %#v, want an empty list", got)
	}
}

func TestHandleUseContext(t *testing.T) {
	path := kubeconfigAt(t, pastedKubeconfig)
	post := func(remote, body string) (*httptest.ResponseRecorder, int) {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/setup/use-context", strings.NewReader(body))
		req.RemoteAddr = remote
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		added := make(chan struct{}, 1)
		handleUseContext(rec, req, added)
		return rec, len(added)
	}

	if rec, n := post("10.0.0.5:4000", `{"context":"kind-dev"}`); rec.Code != http.StatusForbidden || n != 0 {
		t.Errorf("remote: status %d, signal %d", rec.Code, n)
	}
	if rec, n := post("127.0.0.1:4000", `{"context":"nope"}`); rec.Code != http.StatusBadRequest || n != 0 || !strings.Contains(rec.Body.String(), "nope") {
		t.Errorf("unknown context: status %d, signal %d, %s", rec.Code, n, rec.Body.String())
	}
	if rec, n := post("127.0.0.1:4000", `{"context":"kind-dev"}`); rec.Code != http.StatusOK || n != 1 {
		t.Fatalf("local: status %d, signal %d, %s", rec.Code, n, rec.Body.String())
	}
	saved, err := clientcmd.LoadFromFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if saved.CurrentContext != "kind-dev" {
		t.Errorf("current context = %q, want kind-dev", saved.CurrentContext)
	}
}

// Use on a context whose client certificate is gone made it kubectl's
// current context, and the setup screen said "Opening work…" for good. It
// is refused, with why, and the kubeconfig is left as it was.
func TestHandleUseContext_RefusesAContextThatCantBeUsed(t *testing.T) {
	broken := strings.Replace(pastedKubeconfig, "users:\n", "users:\n- name: work\n  user: {client-certificate: missing.crt, client-key-data: a2V5}\n", 1)
	broken = strings.Replace(broken, "contexts:\n", "contexts:\n- name: work\n  context: {cluster: kind-dev, user: work}\n", 1)
	path := kubeconfigAt(t, broken)
	req := httptest.NewRequest(http.MethodPost, "/api/v1/setup/use-context", strings.NewReader(`{"context":"work"}`))
	req.RemoteAddr = "127.0.0.1:4000"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	added := make(chan struct{}, 1)
	handleUseContext(rec, req, added)
	if rec.Code != http.StatusBadRequest || len(added) != 0 || !strings.Contains(rec.Body.String(), "unusable_context") || !strings.Contains(rec.Body.String(), "client certificate") {
		t.Errorf("status %d, signal %d, %s; want 400 unusable_context saying why", rec.Code, len(added), rec.Body.String())
	}
	saved, err := clientcmd.LoadFromFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if saved.CurrentContext != "" {
		t.Errorf("current context = %q, want the kubeconfig unchanged", saved.CurrentContext)
	}
}

func TestUseContext_Errors(t *testing.T) {
	kubeconfigAt(t, pastedKubeconfig)
	if err := useContext(clientcmd.NewDefaultPathOptions(), "prod"); err == nil || !strings.Contains(err.Error(), `"prod"`) {
		t.Errorf("error = %v, want one naming the missing context", err)
	}
}
