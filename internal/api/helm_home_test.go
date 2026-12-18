// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"helm.sh/helm/v4/pkg/cli"
	"helm.sh/helm/v4/pkg/helmpath"
)

// clearHelmHome unsets the variables that say where Helm lives, for this
// test only.
func clearHelmHome(t *testing.T) {
	t.Helper()
	for _, v := range []string{
		"HELM_CACHE_HOME", "HELM_CONFIG_HOME", "HELM_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
		"HELM_REPOSITORY_CONFIG", "HELM_REPOSITORY_CACHE", "HELM_CONTENT_CACHE",
	} {
		t.Setenv(v, "")
		_ = os.Unsetenv(v)
	}
}

// With a home that can't be written, as on the chart's read-only root
// filesystem, Helm keeps its files in the data directory.
func TestUseHelmHomeInAReadOnlyHome(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root writes to read-only folders")
	}
	clearHelmHome(t)
	home := t.TempDir()
	if err := os.Chmod(home, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(home, 0o755) })
	t.Setenv("HOME", home)
	data := t.TempDir()

	set, kept := UseHelmHomeIn(data)
	if len(set) != 3 || set["HELM_CACHE_HOME"] != filepath.Join(data, "helm", "cache") || kept != "" {
		t.Fatalf("set %v, kept %q", set, kept)
	}
	settings := cli.New()
	for name, path := range map[string]string{"repositories file": settings.RepositoryConfig, "index cache": settings.RepositoryCache, "chart cache": settings.ContentCache} {
		if !strings.HasPrefix(path, filepath.Join(data, "helm")+string(filepath.Separator)) {
			t.Errorf("%s at %s, not in the data directory", name, path)
		}
	}
	if err := os.MkdirAll(settings.ContentCache, 0o700); err != nil {
		t.Errorf("the chart cache can't be made: %v", err)
	}
}

// A home that can be written, or a Helm home set on purpose, stays.
func TestUseHelmHomeInLeavesAWritableHome(t *testing.T) {
	clearHelmHome(t)
	t.Setenv("HOME", t.TempDir())
	if set, _ := UseHelmHomeIn(t.TempDir()); len(set) != 0 {
		t.Errorf("set %v for a writable home", set)
	}

	if os.Geteuid() == 0 {
		return
	}
	home := t.TempDir()
	if err := os.Chmod(home, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(home, 0o755) })
	t.Setenv("HOME", home)
	t.Setenv("HELM_CONFIG_HOME", "/etc/helm")
	t.Setenv("XDG_DATA_HOME", "/srv/data")
	if set, _ := UseHelmHomeIn(t.TempDir()); len(set) != 1 || set["HELM_CACHE_HOME"] == "" {
		t.Errorf("set %v, want only the cache", set)
	}
}

// A repositories file where Helm looks for it, as one mounted from a
// ConfigMap on a read-only filesystem, stays what Helm reads.
func TestUseHelmHomeInKeepsAMountedRepositoriesFile(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root writes to read-only folders")
	}
	clearHelmHome(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	repos := helmpath.ConfigPath("repositories.yaml")
	if err := os.MkdirAll(filepath.Dir(repos), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(repos, []byte("repositories: []\n"), 0o444); err != nil {
		t.Fatal(err)
	}
	// Read-only from the home down to the file's folder.
	var dirs []string
	for d := filepath.Dir(repos); strings.HasPrefix(d, home); d = filepath.Dir(d) {
		dirs = append(dirs, d)
	}
	for _, d := range dirs {
		if err := os.Chmod(d, 0o555); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		for _, d := range dirs {
			_ = os.Chmod(d, 0o755)
		}
	})

	set, kept := UseHelmHomeIn(t.TempDir())
	if _, moved := set["HELM_CONFIG_HOME"]; moved || kept != repos || set["HELM_CACHE_HOME"] == "" {
		t.Errorf("set %v, kept %q; want the cache moved and the configuration kept for %s", set, kept, repos)
	}
	if got := cli.New().RepositoryConfig; got != repos {
		t.Errorf("Helm reads %s, want the mounted %s", got, repos)
	}
}
