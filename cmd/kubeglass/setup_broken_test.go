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

// brokenKubeconfig has a mis-indented line 7, as a hand edit leaves one.
const brokenKubeconfig = "apiVersion: v1\nkind: Config\nclusters:\n- name: colima\n  cluster:\n    server: https://127.0.0.1:61102\n   certificate-authority-data: abc\ncontexts: [\n"

// A kubeconfig that isn't valid YAML got "The kubeconfig file could not be
// read: yaml: line 6: did not find expected key" run into "Start a local
// cluster...", whose tools fail on the same file. It says which file and
// line, that kubectl can't read it either, and how to move it aside.
func TestDescribeKubeconfigProblem_Unparsable(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(brokenKubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	got := describeKubeconfigProblem(path, errors.New("client-go detail"))
	for _, want := range []string{path, "line 6", "kubectl can't read it either", "mv " + path + " " + path + ".broken"} {
		if !strings.Contains(got, want) {
			t.Errorf("%q doesn't say %q", got, want)
		}
	}
	if !strings.HasSuffix(got, ".") {
		t.Errorf("%q doesn't end with a period", got)
	}
}

// Pasting a kubeconfig next to one that can't be read failed with
// "reading the existing kubeconfig: ... did not find expected key", and
// nothing offered a way on. Without moveAside it is refused with a code the
// screen offers to move the file aside for; with it, once the user agreed,
// the file is moved aside and the paste takes its place.
func TestHandleAddKubeconfig_MovesAnUnreadableFileAside(t *testing.T) {
	path := kubeconfigAt(t, brokenKubeconfig)
	post := func(body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/setup/kubeconfig", strings.NewReader(body))
		req.RemoteAddr = "127.0.0.1:4000"
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		handleAddKubeconfig(rec, req, make(chan struct{}, 1))
		return rec
	}
	paste, _ := json.Marshal(map[string]any{"kubeconfig": pastedKubeconfig})
	if rec := post(string(paste)); rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "unreadable_kubeconfig") {
		t.Fatalf("without moveAside: status %d, %s; want 409 unreadable_kubeconfig", rec.Code, rec.Body)
	}
	if data, _ := os.ReadFile(path); string(data) != brokenKubeconfig {
		t.Fatal("the unreadable file changed without moveAside")
	}

	moving, _ := json.Marshal(map[string]any{"kubeconfig": pastedKubeconfig, "moveAside": true})
	rec := post(string(moving))
	if rec.Code != http.StatusOK {
		t.Fatalf("with moveAside: status %d, %s", rec.Code, rec.Body)
	}
	var got struct{ Context, MovedTo string }
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || got.Context != "kind-dev" || !strings.HasPrefix(got.MovedTo, path+".broken") {
		t.Fatalf("answer %s, want the context and where the old file went", rec.Body)
	}
	if data, err := os.ReadFile(got.MovedTo); err != nil || string(data) != brokenKubeconfig {
		t.Errorf("the old file isn't at %s as it was: %v", got.MovedTo, err)
	}
	saved, err := clientcmd.LoadFromFile(path)
	if err != nil || saved.Contexts["kind-dev"] == nil {
		t.Errorf("the new kubeconfig: %v, %+v", err, saved)
	}

	// A file that reads is never moved, whatever the request says.
	if rec := post(string(moving)); rec.Code != http.StatusBadRequest || strings.Contains(rec.Body.String(), "movedTo") {
		t.Errorf("moveAside on a readable file: status %d, %s; want the clash refused and nothing moved", rec.Code, rec.Body)
	}
}
