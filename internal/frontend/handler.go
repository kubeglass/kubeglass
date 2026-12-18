// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package frontend

import (
	"io/fs"
	"net/http"
	"strings"
)

// UI serves the web UI: its files, and the page for every other path,
// which the app's router reads. The live, demo and setup servers all use
// it, so they send the same headers.
type UI struct {
	files *Files
	page  []byte
	csp   func() string
}

// NewUI serves the files in fsys, and page, index.html as the server sends
// it (Index), for the paths that aren't files. csp gives the page's
// Content-Security-Policy (ContentSecurityPolicy). A nil page answers 404:
// the UI wasn't built.
func NewUI(fsys fs.FS, page []byte, csp func() string) *UI {
	return &UI{files: NewFiles(fsys), page: page, csp: csp}
}

// ServeHTTP answers a request whose path is relative to the base path
// (middleware.BasePath strips it).
func (u *UI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, "/")

	// Vite puts a content hash in every file name under assets/, so
	// those never change; anything else is checked each time.
	hashed := strings.HasPrefix(name, "assets/")
	if hashed {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	if name != "index.html" && u.files.Serve(w, r, name) {
		return
	}

	// A hashed file this build doesn't have, such as one the page of an
	// older or newer build asks for during a rolling update: the page in
	// its place would pass for it with 200, and a cache could keep that.
	// Page routes have dots too (a ConfigMap named kube-root-ca.crt), so
	// this goes by the folder, not the extension.
	if hashed {
		w.Header().Set("Cache-Control", "no-store")
		http.NotFound(w, r)
		return
	}
	w.Header().Del("Cache-Control")
	if u.page == nil {
		http.Error(w, "Frontend not available. Run the frontend build first.", http.StatusNotFound)
		return
	}
	w.Header().Set("Content-Security-Policy", u.csp())
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// The page names the current asset files, so it must not be cached.
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(u.page)
}
