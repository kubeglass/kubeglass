// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package frontend

import (
	"bytes"
	"compress/gzip"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"os"
	"path"
	"strings"
	"time"
)

// compressible are the extensions Precompress compresses. Fonts and images
// are compressed already.
var compressible = map[string]bool{
	".js": true, ".mjs": true, ".css": true, ".html": true, ".svg": true,
	".json": true, ".map": true, ".txt": true, ".wasm": true,
}

// Precompress replaces each compressible file under dir with a gzip copy
// named name.gz, when that saves at least a tenth, so the binary embeds
// about a third of the bytes. index.html stays as it is: the server edits
// it at startup. It returns the bytes before and after, and is safe to run
// twice.
func Precompress(dir string) (before, after int64, err error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return 0, 0, err
	}
	defer root.Close()
	err = fs.WalkDir(root.FS(), ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := root.ReadFile(p)
		if err != nil {
			return err
		}
		before += int64(len(data))
		if !compressible[path.Ext(p)] || d.Name() == "index.html" {
			after += int64(len(data))
			return nil
		}
		var buf bytes.Buffer
		zw, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
		if _, err := zw.Write(data); err != nil {
			return err
		}
		if err := zw.Close(); err != nil {
			return err
		}
		if buf.Len() > len(data)*9/10 {
			after += int64(len(data))
			return nil
		}
		if err := root.WriteFile(p+".gz", buf.Bytes(), 0o600); err != nil {
			return err
		}
		after += int64(buf.Len())
		return root.Remove(p)
	})
	return before, after, err
}

// Files serves the UI's files. A file Precompress replaced is sent
// gzip-encoded to clients that accept that, and decompressed for the rest.
type Files struct{ fsys fs.FS }

// NewFiles serves the files in fsys.
func NewFiles(fsys fs.FS) *Files { return &Files{fsys: fsys} }

// Serve writes the file at name, a slash-separated path in the file
// system, and reports false when there is no such file. Directories count
// as missing, so they are never listed.
func (f *Files) Serve(w http.ResponseWriter, r *http.Request, name string) bool {
	if name == "" {
		return false
	}
	if st, err := fs.Stat(f.fsys, name); err == nil {
		if st.IsDir() {
			return false
		}
		if path.Ext(name) == ".webmanifest" {
			w.Header().Set("Content-Type", contentType(name))
		}
		http.ServeFileFS(w, r, f.fsys, name) //nolint:gosec // G703: an fs.FS opens nothing outside it (fs.ValidPath), and ServeFileFS refuses ".." in the request
		return true
	}
	gz, err := fs.ReadFile(f.fsys, name+".gz")
	if err != nil {
		return false
	}
	w.Header().Set("Vary", "Accept-Encoding")
	if ct := contentType(name); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	body := gz
	if acceptsGzip(r) {
		w.Header().Set("Content-Encoding", "gzip")
	} else {
		zr, err := gzip.NewReader(bytes.NewReader(gz))
		if err == nil {
			body, err = io.ReadAll(zr)
		}
		if err != nil {
			http.Error(w, "unreadable file", http.StatusInternalServerError)
			return true
		}
	}
	http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(body))
	return true
}

// acceptsGzip reports whether the request's Accept-Encoding allows gzip.
func acceptsGzip(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		coding, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		if coding != "gzip" && coding != "*" {
			continue
		}
		q := strings.ReplaceAll(params, " ", "")
		return q != "q=0" && q != "q=0.0" && q != "q=0.00" && q != "q=0.000"
	}
	return false
}

// contentType is the type for a file of the UI. The web app manifest's
// extension isn't in every system's MIME table.
func contentType(name string) string {
	if path.Ext(name) == ".webmanifest" {
		return "application/manifest+json"
	}
	return mime.TypeByExtension(path.Ext(name))
}
