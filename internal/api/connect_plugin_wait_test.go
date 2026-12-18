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

// pluginContext is a kubeconfig whose one context gets its token from the
// credential plugin script, under the quiet name aws, so the check runs it.
func pluginContext(t *testing.T, script string) string {
	t.Helper()
	srv := apiServerWanting(t, "good")
	path := filepath.Join(t.TempDir(), "aws")
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil { //nolint:gosec // a test's credential plugin
		t.Fatal(err)
	}
	return fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: c
  cluster: {server: %q, certificate-authority-data: %s}
users:
- name: u
  user:
    exec:
      apiVersion: client.authentication.k8s.io/v1
      command: %s
      interactiveMode: Never
contexts:
- name: ctx
  context: {cluster: c, user: u}
`, srv.URL, base64.StdEncoding.EncodeToString([]byte(caOf(srv))), path)
}

// client-go runs a credential plugin with no deadline, so one that hangs
// held the import until it ended. The check gives up on it in time and
// says so.
func TestConnectKubeconfig_APluginThatDoesntAnswerIsLeftUnchecked(t *testing.T) {
	was := checkWait
	checkWait = time.Second
	t.Cleanup(func() { checkWait = was })
	useKubeconfig(t, "apiVersion: v1\nkind: Config\n")

	start := time.Now()
	c := importOne(t, pluginContext(t, "#!/bin/sh\nsleep 4\n"))
	if took := time.Since(start); took > 3*time.Second {
		t.Errorf("the import took %s, want about the 1s a check may take", took.Round(time.Millisecond))
	}
	if want := "not checked: the kubeconfig's credential plugin didn't answer in 1 s"; c.Status != "unknown" || c.StatusMessage != want {
		t.Errorf("row = %s %q, want unknown %q", c.Status, c.StatusMessage, want)
	}
}

// How many were added unchecked comes as a number, for the page to word.
func TestConnectKubeconfig_CountsTheUnchecked(t *testing.T) {
	was := checkWait
	checkWait = 300 * time.Millisecond
	t.Cleanup(func() { checkWait = was })
	useKubeconfig(t, "apiVersion: v1\nkind: Config\n")
	r := connectRouter(t)
	body, _ := json.Marshal(KubeconfigConnectRequest{Kubeconfig: pluginContext(t, "#!/bin/sh\nsleep 2\n")})
	rec := apiPost(t, r, "/api/v1/connect/kubeconfig", string(body))
	requireStatus(t, rec, http.StatusOK)
	if res := decodeData[ConnectResult](t, rec); res.Unchecked != 1 {
		t.Errorf("unchecked = %d, want 1", res.Unchecked)
	}
}

// A plugin that printed nothing made client-go say it "returned version
// client.authentication.k8s.io/__internal".
func TestConnectKubeconfig_APluginThatPrintsNothing(t *testing.T) {
	useKubeconfig(t, "apiVersion: v1\nkind: Config\n")
	c := importOne(t, pluginContext(t, "#!/bin/sh\nexit 0\n"))
	if want := "The kubeconfig's credential plugin failed: it printed no credentials"; c.Status != "error" || c.StatusMessage != want {
		t.Errorf("row = %s %q, want error %q", c.Status, c.StatusMessage, want)
	}
}
