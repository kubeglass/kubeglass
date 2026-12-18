// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kubeglass/kubeglass/internal/extensions"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

func extensionsServer(t *testing.T, local bool) (*http.ServeMux, *ExtensionsHandler, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "extensions.yaml")
	h := NewExtensionsHandler(extensions.NewStore(path), func(user string, _ []string) bool { return user == "admin" }, local, false)
	// Never the user's own k9s folder.
	h.k9sDirs = func() []string { return nil }
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	return mux, h, path
}

func call(t *testing.T, mux *http.ServeMux, user, method, target string, body any) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	var reader *strings.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = strings.NewReader(string(b))
	} else {
		reader = strings.NewReader("")
	}
	req := httptest.NewRequest(method, target, reader)
	req = req.WithContext(context.WithValue(req.Context(), middleware.ContextKeyUserID, user))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if data, ok := out["data"].(map[string]any); ok {
		return rec, data
	}
	return rec, out
}

func TestExtensionsFileSaysWhoCanSave(t *testing.T) {
	mux, _, path := extensionsServer(t, true)
	if err := os.WriteFile(path, []byte("aliases:\n  dp: deployments\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	rec, data := call(t, mux, "admin", http.MethodGet, "/api/v1/extensions/file", nil)
	if rec.Code != http.StatusOK || data["content"] != "aliases:\n  dp: deployments\n" || data["hash"] == "" || data["canSave"] != true || data["canImport"] != true || data["inCluster"] != false {
		t.Errorf("admin: %d %v", rec.Code, data)
	}
	_, data = call(t, mux, "bob", http.MethodGet, "/api/v1/extensions/file", nil)
	if data["canSave"] != false || data["saveBlocked"] != "admin" || data["canImport"] != false {
		t.Errorf("not an admin: %v", data)
	}

	inCluster, _, _ := extensionsServer(t, false)
	_, data = call(t, inCluster, "admin", http.MethodGet, "/api/v1/extensions/file", nil)
	if data["canSave"] != true || data["canImport"] != false || data["inCluster"] != true {
		t.Errorf("in a cluster: %v", data)
	}
}

func TestExtensionsValidateNamesProblemsAndLines(t *testing.T) {
	mux, _, _ := extensionsServer(t, true)
	rec, data := call(t, mux, "bob", http.MethodPost, "/api/v1/extensions/validate", map[string]string{"content": "links:\n  - label: Docs\n    url: https://docs.example.com\n  - label: Bad\n    url: ftp://x\n"})
	if rec.Code != http.StatusOK {
		t.Fatalf("validate: %d %s", rec.Code, rec.Body)
	}
	problems, _ := data["problems"].([]any)
	if len(problems) != 1 {
		t.Fatalf("problems: %v", data)
	}
	p := problems[0].(map[string]any)
	if p["line"] != float64(5) || !strings.Contains(p["text"].(string), `link "Bad"`) {
		t.Errorf("problem: %v", p)
	}
	links := data["file"].(map[string]any)["links"].([]any)
	if len(links) != 1 {
		t.Errorf("links: %v", links)
	}
	// A file with no problems has an empty list, not null.
	_, data = call(t, mux, "bob", http.MethodPost, "/api/v1/extensions/validate", map[string]string{"content": ""})
	if problems, ok := data["problems"].([]any); !ok || len(problems) != 0 {
		t.Errorf("no problems: %v", data)
	}
}

func TestExtensionsSave(t *testing.T) {
	mux, h, path := extensionsServer(t, true)
	content := "hotkeys:\n  shift-1: dp\n"
	rec, data := call(t, mux, "admin", http.MethodPut, "/api/v1/extensions/file", map[string]string{"content": content, "baseHash": ""})
	if rec.Code != http.StatusOK {
		t.Fatalf("save: %d %s", rec.Code, rec.Body)
	}
	loaded := data["loaded"].(map[string]any)
	if loaded["hotkeys"].(map[string]any)["Shift-1"].(map[string]any)["command"] != ":dp" {
		t.Errorf("the saved file at once: %v", loaded)
	}
	if b, _ := os.ReadFile(path); string(b) != content {
		t.Errorf("file holds %q", b)
	}
	if got := h.store.Get(); got.Hotkeys["Shift-1"].Command != ":dp" {
		t.Errorf("GET after the save: %+v", got)
	}

	// From a version the file no longer has.
	rec, _ = call(t, mux, "admin", http.MethodPut, "/api/v1/extensions/file", map[string]string{"content": "aliases: {}\n", "baseHash": ""})
	if rec.Code != http.StatusConflict {
		t.Errorf("stale save: %d %s", rec.Code, rec.Body)
	}
	// With mistakes.
	rec, data = call(t, mux, "admin", http.MethodPut, "/api/v1/extensions/file", map[string]any{"content": "actoins: []\n", "force": true})
	if rec.Code != http.StatusUnprocessableEntity || data["error"] != ErrCodeInvalidExtensions || len(data["problems"].([]any)) != 1 {
		t.Errorf("invalid save: %d %v", rec.Code, data)
	}
	// Forced over the newer version, with the old one backed up.
	rec, data = call(t, mux, "admin", http.MethodPut, "/api/v1/extensions/file", map[string]any{"content": "aliases:\n  po: pods\n", "force": true})
	if rec.Code != http.StatusOK || data["backup"] == "" {
		t.Errorf("forced save: %d %v", rec.Code, data)
	}
	if b, err := os.ReadFile(data["backup"].(string)); err != nil || string(b) != content {
		t.Errorf("backup holds %q, %v", b, err)
	}

	readOnly := NewExtensionsHandler(extensions.NewStore(path), nil, true, true)
	ro := http.NewServeMux()
	readOnly.RegisterRoutes(ro)
	if rec, _ := call(t, ro, "admin", http.MethodPut, "/api/v1/extensions/file", map[string]any{"content": "", "force": true}); rec.Code != http.StatusForbidden {
		t.Errorf("read-only server saved: %d", rec.Code)
	}
}

func TestExtensionsImportK9s(t *testing.T) {
	mux, h, path := extensionsServer(t, true)
	k9s := t.TempDir()
	for _, name := range []string{"plugins.yaml", "hotkeys.yaml", "aliases.yaml"} {
		b, err := os.ReadFile(filepath.Join("..", "extensions", "testdata", "k9s", name))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(k9s, name), b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	h.k9sDirs = func() []string { return []string{filepath.Join(k9s, "missing"), k9s} }
	if err := os.WriteFile(path, []byte("# mine\naliases:\n  pp: pods\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	rec, data := call(t, mux, "admin", http.MethodGet, "/api/v1/extensions/k9s", nil)
	if rec.Code != http.StatusOK || data["dir"] != k9s || len(data["looked"].([]any)) != 2 {
		t.Fatalf("import: %d %v", rec.Code, data)
	}
	content := data["content"].(string)
	if !strings.HasPrefix(content, "# mine\n") || !strings.Contains(content, "Pod logs") || !strings.Contains(content, "crb: clusterrolebindings.rbac.authorization.k8s.io") {
		t.Errorf("merged file:\n%s", content)
	}
	var exists bool
	for _, e := range data["entries"].([]any) {
		e := e.(map[string]any)
		if e["source"] == "aliases.yaml" && e["name"] == "pp" {
			exists = e["status"] == extensions.K9sExists
		}
	}
	if !exists {
		t.Errorf("pp is in the file already: %v", data["entries"])
	}
	// The preview saves as it is.
	rec, _ = call(t, mux, "admin", http.MethodPut, "/api/v1/extensions/file", map[string]string{"content": content, "baseHash": data["baseHash"].(string)})
	if rec.Code != http.StatusOK {
		t.Errorf("saving the import: %d %s", rec.Code, rec.Body)
	}

	// No k9s files: the folders it looked in.
	h.k9sDirs = func() []string { return []string{filepath.Join(k9s, "missing")} }
	_, data = call(t, mux, "admin", http.MethodGet, "/api/v1/extensions/k9s", nil)
	if data["dir"] != "" || len(data["looked"].([]any)) != 1 || len(data["entries"].([]any)) != 0 {
		t.Errorf("nothing to import: %v", data)
	}

	inCluster, _, _ := extensionsServer(t, false)
	if rec, _ := call(t, inCluster, "admin", http.MethodGet, "/api/v1/extensions/k9s", nil); rec.Code != http.StatusForbidden {
		t.Errorf("in a cluster: %d", rec.Code)
	}
}
