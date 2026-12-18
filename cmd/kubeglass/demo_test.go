// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/kubeglass/kubeglass/internal/middleware"
)

// The demo and setup servers serve the page under the base path too, and
// tell it the path. The page is a build's (with a <head>), not the embedded
// one: CI and a fresh checkout embed a stub page.
func TestEmbeddedUIUnderABasePath(t *testing.T) {
	t.Parallel()
	router := http.NewServeMux()
	page := fstest.MapFS{"index.html": {Data: []byte(`<!doctype html><html lang="en"><head><meta charset="UTF-8"><title>KubeGlass</title></head><body><div id="root"></div></body></html>`)}}
	serveUI(router, page, "/kubeglass")
	h := middleware.BasePath("/kubeglass", middleware.RootPaths{Probes: []string{"/healthz"}})(router)

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/kubeglass/resources/pods", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `<meta name="kubeglass-base-path" content="/kubeglass">`) {
		t.Errorf("HTTP %d, page without the base path:\n%s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/resources/pods", nil))
	if rec.Code != http.StatusNotFound {
		t.Errorf("outside the base path: HTTP %d, want 404", rec.Code)
	}
}

// serveEmbeddedUI serves the page the binary embeds, whatever build that is,
// under the base path.
func TestServeEmbeddedUIServesTheEmbeddedPage(t *testing.T) {
	t.Parallel()
	router := http.NewServeMux()
	serveEmbeddedUI(router, "/kubeglass")
	h := middleware.BasePath("/kubeglass", middleware.RootPaths{Probes: []string{"/healthz"}})(router)

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/kubeglass/resources/pods", nil))
	if rec.Code != http.StatusOK || !strings.Contains(strings.ToLower(rec.Body.String()), "<!doctype html>") {
		t.Errorf("HTTP %d, not the embedded page:\n%s", rec.Code, rec.Body.String())
	}
}

// The demo and setup servers send the UI's hashed files as the live
// server does: cached for good, and a 404 for one the build doesn't have.
func TestEmbeddedUICachesHashedAssets(t *testing.T) {
	t.Parallel()
	router := http.NewServeMux()
	serveUI(router, fstest.MapFS{"index.html": {Data: []byte("<html><head></head></html>")}, "assets/app-abc123.js": {Data: []byte("export {}")}}, "")
	get := func(path string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		return rec
	}
	if rec := get("/assets/app-abc123.js"); rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" {
		t.Errorf("asset: %d %v", rec.Code, rec.Header())
	}
	if rec := get("/assets/app-old456.js"); rec.Code != http.StatusNotFound || rec.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("missing asset: %d %v", rec.Code, rec.Header())
	}
	if rec := get("/"); rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-cache" {
		t.Errorf("page: %d %v", rec.Code, rec.Header())
	}
}

// The demo backend answers the API and WebSocket paths it doesn't serve
// with a 403 in the API's error shape, with a snake_case code like the
// others, and its probe and demo flag as the UI expects.
func TestDemoRoutes(t *testing.T) {
	router := demoRoutes()
	get := func(path string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		return rec
	}
	for _, path := range []string{"/api/v1/pods", "/api/v1/cluster/info", "/ws/v1/exec"} {
		rec := get(path)
		var body struct{ Error, Message string }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("%s: %v in %q", path, err, rec.Body.String())
		}
		if rec.Code != http.StatusForbidden || body.Error != "demo_mode" || body.Message == "" {
			t.Errorf("%s: %d %+v, want 403 demo_mode with a message", path, rec.Code, body)
		}
	}
	if rec := get("/api/v1/demo-config"); rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"demoMode":true}` {
		t.Errorf("demo-config: %d %q", rec.Code, rec.Body.String())
	}
	if rec := get("/healthz"); rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") == "" {
		t.Errorf("healthz: %d %v", rec.Code, rec.Header())
	}
}
