// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package frontend

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeFile(t *testing.T, dir, name, body string) {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestPrecompressAndServe(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	js := "console.log('kubeglass');\n" + strings.Repeat("export const x = 1;\n", 200)
	writeFile(t, dir, "index.html", "<html><head></head></html>"+strings.Repeat(" ", 2000))
	writeFile(t, dir, "assets/app-abc.js", js)
	writeFile(t, dir, "assets/font.woff2", strings.Repeat("w", 2000))
	writeFile(t, dir, "assets/tiny.css", "a{}")

	before, after, err := Precompress(dir)
	if err != nil {
		t.Fatal(err)
	}
	if after >= before {
		t.Errorf("before %d, after %d", before, after)
	}
	for name, want := range map[string]bool{
		"assets/app-abc.js.gz": true, "assets/app-abc.js": false,
		"index.html": true, "assets/font.woff2": true, "assets/font.woff2.gz": false,
		"assets/tiny.css": true, "assets/tiny.css.gz": false, // too small to gain
	} {
		if _, err := os.Stat(filepath.Join(dir, name)); (err == nil) != want {
			t.Errorf("%s exists = %v, want %v", name, err == nil, want)
		}
	}
	// A second run changes nothing.
	if b2, a2, err := Precompress(dir); err != nil || b2 != a2 || a2 != after {
		t.Errorf("second run = %d, %d, %v", b2, a2, err)
	}

	files := NewFiles(os.DirFS(dir))
	serve := func(name, acceptEncoding string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/"+name, nil)
		if acceptEncoding != "" {
			req.Header.Set("Accept-Encoding", acceptEncoding)
		}
		if !files.Serve(rec, req, name) {
			rec.Code = http.StatusNotFound
		}
		return rec
	}

	rec := serve("assets/app-abc.js", "gzip, deflate, br")
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Encoding") != "gzip" || !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/javascript") || rec.Header().Get("Vary") != "Accept-Encoding" {
		t.Errorf("gzip client: %d %v", rec.Code, rec.Header())
	}
	zr, err := gzip.NewReader(bytes.NewReader(rec.Body.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := io.ReadAll(zr); string(got) != js {
		t.Error("gzip body doesn't decompress to the file")
	}

	for _, ae := range []string{"", "identity", "gzip;q=0"} {
		rec = serve("assets/app-abc.js", ae)
		if rec.Code != http.StatusOK || rec.Header().Get("Content-Encoding") != "" || rec.Body.String() != js {
			t.Errorf("Accept-Encoding %q: %d %v", ae, rec.Code, rec.Header())
		}
	}

	if rec = serve("assets/font.woff2", "gzip"); rec.Code != http.StatusOK || rec.Header().Get("Content-Encoding") != "" || rec.Body.Len() != 2000 {
		t.Errorf("uncompressed file: %d %v", rec.Code, rec.Header())
	}
	if rec = serve("assets", ""); rec.Code != http.StatusNotFound {
		t.Errorf("directory: %d, want it treated as missing", rec.Code)
	}
	if rec = serve("assets/missing.js", "gzip"); rec.Code != http.StatusNotFound {
		t.Errorf("missing: %d", rec.Code)
	}
}

func TestManifestHasItsContentType(t *testing.T) {
	if got := contentType("manifest.webmanifest"); got != "application/manifest+json" {
		t.Errorf("content type = %q", got)
	}
}
