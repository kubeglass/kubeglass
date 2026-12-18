// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package frontend

import (
	"embed"
	"fmt"
	"io/fs"
)

// DistFS embeds the compiled web UI assets.
//
// The "all:" prefix includes files starting with "." and "_" (e.g., .htaccess,
// _redirects) which are sometimes needed by frontend frameworks.
//
// During development, this directory contains only a placeholder index.html.
// After running the frontend build (e.g., npm run build), the dist/ directory
// is populated with the production assets, and the Go binary should be rebuilt
// to embed them.
//
//go:embed all:dist
var DistFS embed.FS

// Validate checks that the given filesystem contains the required index.html
// entry point under "dist/index.html". Call this at startup to surface
// build-order mistakes (e.g. "go build" without running "npm run build" first)
// immediately rather than discovering the issue on the first HTTP request.
//
// When fsys is nil, the package-level [DistFS] is used as the default. This
// allows callers to validate the embedded filesystem without parameters.
func Validate(fsys fs.FS) error {
	if fsys == nil {
		fsys = DistFS
	}

	f, err := fsys.Open("dist/index.html")
	if err != nil {
		return fmt.Errorf("embedded frontend missing dist/index.html: %w - run the frontend build before compiling the Go binary", err)
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return fmt.Errorf("embedded frontend dist/index.html: unable to stat: %w", err)
	}
	if info.Size() == 0 {
		return fmt.Errorf("embedded frontend dist/index.html is empty")
	}

	return nil
}
