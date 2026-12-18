// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// diagnosisSteps runs GET /contexts/{name}/diagnose and returns its steps by name.
func diagnosisSteps(t *testing.T, mux http.Handler, name string) map[string]DiagnoseStep {
	t.Helper()
	rec := apiGet(t, mux, "/api/v1/contexts/"+name+"/diagnose")
	requireStatus(t, rec, http.StatusOK)
	var res DiagnoseResponse
	decodeAPIResponse(t, rec, &res)
	steps := map[string]DiagnoseStep{}
	for _, s := range res.Steps {
		steps[s.Name] = s
	}
	return steps
}

// The diagnosis's TLS step dialed with InsecureSkipVerify and no server
// name, so it passed for a certificate the client would refuse, and only
// the auth step then failed. It checks the certificate as client-go will,
// with the context's CA and tls-server-name, and says what failed.
func TestDiagnosisChecksTheCertificateAsTheClientWill(t *testing.T) {
	secure := healthyServer(t, true)
	ca := base64.StdEncoding.EncodeToString(caPEM(secure))
	var b strings.Builder
	b.WriteString("apiVersion: v1\nkind: Config\nclusters:\n")
	for name, extra := range map[string]string{
		"ok":        "certificate-authority-data: " + ca,
		"name":      "certificate-authority-data: " + ca + "\n    tls-server-name: wrong-name.example",
		"untrusted": "",
		"insecure":  "insecure-skip-tls-verify: true",
	} {
		fmt.Fprintf(&b, "- name: %s\n  cluster:\n    server: %s\n    %s\n", name, secure.URL, extra)
	}
	b.WriteString("users:\n- name: u\n  user: {token: abc}\ncontexts:\n")
	for _, name := range []string{"ok", "name", "untrusted", "insecure"} {
		fmt.Fprintf(&b, "- name: test-tls-%s\n  context: {cluster: %s, user: u}\n", name, name)
	}
	b.WriteString("current-context: test-tls-ok\n")
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(b.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)

	km := k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil)
	mux := http.NewServeMux()
	NewFleetHandler(km, nil, nil).RegisterRoutes(mux)
	for name, want := range map[string]struct {
		status string
		says   []string
	}{
		"test-tls-ok":        {"pass", []string{"valid until"}},
		"test-tls-name":      {"fail", []string{"is for example.com", "not wrong-name.example"}},
		"test-tls-untrusted": {"fail", []string{"isn't signed by a CA the kubeconfig trusts"}},
		"test-tls-insecure":  {"warning", []string{"insecure-skip-tls-verify"}},
	} {
		got := diagnosisSteps(t, mux, name)["tls"]
		for _, s := range want.says {
			if got.Status != want.status || !strings.Contains(got.Message, s) {
				t.Errorf("%s TLS step: %+v, want %s saying %q", name, got, want.status, s)
			}
		}
	}
}

// The TLS step read the CA and tls-server-name from the context's clients,
// so for an entry KubeGlass can't build clients for (a client certificate
// file that is gone, a token user's other cluster) it checked against the
// system's CAs and failed with "isn't signed by a CA the kubeconfig
// trusts". It reads them from the kubeconfig's cluster entry.
func TestDiagnosisReadsTheClusterEntryWithoutClients(t *testing.T) {
	secure := healthyServer(t, true)
	ca := base64.StdEncoding.EncodeToString(caPEM(secure))
	dir := t.TempDir()
	bundle := filepath.Join(dir, "bundle.crt")
	if err := os.WriteFile(bundle, append(caPEM(healthyServer(t, true)), caPEM(secure)...), 0o600); err != nil {
		t.Fatal(err)
	}
	gone := filepath.Join(dir, "gone.crt")
	kubeconfig := "apiVersion: v1\nkind: Config\nclusters:\n" +
		"- name: data\n  cluster: {server: \"" + secure.URL + "\", certificate-authority-data: " + ca + "}\n" +
		"- name: bundle\n  cluster: {server: \"" + secure.URL + "\", certificate-authority: \"" + bundle + "\", tls-server-name: example.com}\n" +
		"- name: ca-gone\n  cluster: {server: \"" + secure.URL + "\", certificate-authority: \"" + filepath.Join(dir, "gone-ca.crt") + "\"}\n" +
		"users:\n- name: u\n  user: {token: abc}\n- name: gone\n  user: {client-certificate: \"" + gone + "\", client-key: \"" + gone + "\"}\n" +
		"contexts:\n- name: test-diag-bad-entry\n  context: {cluster: data, user: gone}\n" +
		"- name: test-diag-bundle\n  context: {cluster: bundle, user: gone}\n" +
		"- name: test-diag-ca-gone\n  context: {cluster: ca-gone, user: u}\ncurrent-context: test-diag-bad-entry\n"
	path := filepath.Join(dir, "config")
	if err := os.WriteFile(path, []byte(kubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	km := k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil)
	mux := http.NewServeMux()
	NewFleetHandler(km, nil, nil).RegisterRoutes(mux)
	for name, want := range map[string]struct{ status, says string }{
		"test-diag-bad-entry": {"pass", "valid until"},
		"test-diag-bundle":    {"pass", "valid until"},
		"test-diag-ca-gone":   {"fail", "CA certificate"},
	} {
		got := diagnosisSteps(t, mux, name)["tls"]
		if got.Status != want.status || !strings.Contains(got.Message, want.says) {
			t.Errorf("%s TLS step: %+v, want %s saying %q", name, got, want.status, want.says)
		}
	}
}
