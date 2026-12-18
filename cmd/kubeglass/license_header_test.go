// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The license header every source file starts with (CONTRIBUTING.md,
// License headers), in its language's comments, after a shebang line.
const (
	licenseHeader      = "// Copyright 2026 The KubeGlass Authors\n// Use of this source code is governed by the license in the LICENSE file.\n"
	licenseHeaderCSS   = "/* Copyright 2026 The KubeGlass Authors */\n/* Use of this source code is governed by the license in the LICENSE file. */\n"
	licenseHeaderShell = "# Copyright 2026 The KubeGlass Authors\n# Use of this source code is governed by the license in the LICENSE file.\n"
)

// licenseHeaders are the source files that carry the header, by extension.
var licenseHeaders = map[string]string{
	".go": licenseHeader, ".ts": licenseHeader, ".tsx": licenseHeader, ".js": licenseHeader,
	".mjs": licenseHeader, ".cjs": licenseHeader,
	".css": licenseHeaderCSS, ".sh": licenseHeaderShell,
}

// Every source file says whose it is and under which license, so a file
// copied out of the repository still does.
func TestSourceFilesStartWithTheLicenseHeader(t *testing.T) {
	t.Parallel()
	root := filepath.Join("..", "..")
	checked := 0
	for _, dir := range []string{"cmd", "internal", "deploy", "scripts", "web"} {
		err := filepath.WalkDir(filepath.Join(root, dir), func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				// Installed packages, build output and test reports.
				switch d.Name() {
				case "node_modules", "dist", "test-results", "playwright-report", "coverage":
					return filepath.SkipDir
				}
				return nil
			}
			want, licensed := licenseHeaders[filepath.Ext(path)]
			if !d.Type().IsRegular() || !licensed {
				return nil
			}
			b, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			text := string(b)
			if strings.HasPrefix(text, "#!") {
				_, text, _ = strings.Cut(text, "\n")
			}
			checked++
			if !strings.HasPrefix(text, want) {
				rel, _ := filepath.Rel(root, path)
				t.Errorf("%s doesn't start with the license header", filepath.ToSlash(rel))
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	// A walk that finds next to nothing has missed the source, not passed.
	if checked < 1000 {
		t.Fatalf("checked %d files, want the whole source tree", checked)
	}
}
