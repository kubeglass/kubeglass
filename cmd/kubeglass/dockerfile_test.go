// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

var (
	// A web file's import of a file under internal/, by a path relative to it.
	webImportOfInternal = regexp.MustCompile(`["'](?:\.\./)+(internal/[^"']+)["']`)
	// A file the image's UI stage copies to where those imports point.
	dockerCopyToInternal = regexp.MustCompile(`(?m)^COPY (internal/\S+) /src/internal/`)
)

// The image's UI stage builds web/ with tsc, which checks the tests too, and
// some tests import the cases the Go tests use. Each such file has to be
// copied into that stage, or the image doesn't build: a test that read
// testdata/route-timeouts.json broke it.
func TestDockerfileCopiesTheServerFilesTheWebImports(t *testing.T) {
	t.Parallel()
	root := filepath.Join("..", "..")
	dockerfile, err := os.ReadFile(filepath.Join(root, "Dockerfile"))
	if err != nil {
		t.Fatal(err)
	}
	copied := map[string]bool{}
	for _, m := range dockerCopyToInternal.FindAllSubmatch(dockerfile, -1) {
		copied[string(m[1])] = true
	}

	imports := 0
	for _, dir := range []string{"src", "e2e"} {
		err := filepath.WalkDir(filepath.Join(root, "web", dir), func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				if d.Name() == "node_modules" {
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(path, ".ts") && !strings.HasSuffix(path, ".tsx") {
				return nil
			}
			src, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			for _, m := range webImportOfInternal.FindAllSubmatch(src, -1) {
				imports++
				if !copied[string(m[1])] {
					t.Errorf("%s imports %s, which the Dockerfile's UI stage doesn't copy", path, m[1])
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	// The web tests that read Go test cases (pod status, RBAC matrix, route timeouts).
	if imports < 3 {
		t.Errorf("found %d web imports of internal/ files, want at least 3: the pattern no longer matches them", imports)
	}
}
