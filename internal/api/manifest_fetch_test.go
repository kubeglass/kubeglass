// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const fetchedManifest = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: from-url\n"

// The real client refuses this machine and private networks, so a URL
// can't reach the API server, cloud metadata or anything else inside.
func TestFetchManifest_PublicAddressesOnly(t *testing.T) {
	t.Setenv("HTTP_PROXY", "")
	t.Setenv("HTTPS_PROXY", "")
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(fetchedManifest))
	}))
	defer srv.Close()

	_, router := newApplyFake(t)
	body, _ := json.Marshal(ManifestFetchRequest{URL: srv.URL + "/app.yaml"})
	rec := apiPost(t, router, "/api/v1/manifests/fetch", string(body))
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "only fetches from public addresses") {
		t.Errorf("loopback URL: %d %s", rec.Code, rec.Body.String())
	}

	for _, u := range []string{"http://example.com/app.yaml", "ftp://example.com/app.yaml", "example.com/app.yaml", "https://user:pw@example.com/app.yaml"} {
		body, _ := json.Marshal(ManifestFetchRequest{URL: u})
		if rec := apiPost(t, router, "/api/v1/manifests/fetch", string(body)); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: %d %s", u, rec.Code, rec.Body.String())
		}
	}
}

// Past the address check (a test client trusts the test server), the
// file must be YAML or JSON objects of at most 2 MiB.
func TestFetchManifest_Content(t *testing.T) {
	t.Parallel()
	big := fetchedManifest + "data:\n  blob: " + strings.Repeat("x", maxManifestFetchSize) + "\n"
	mux := http.NewServeMux()
	serve := func(path, contentType, text string) {
		mux.HandleFunc(path, func(w http.ResponseWriter, _ *http.Request) {
			if contentType != "" {
				w.Header().Set("Content-Type", contentType)
			}
			_, _ = w.Write([]byte(text))
		})
	}
	serve("/raw.yaml", "text/plain; charset=utf-8", fetchedManifest)
	serve("/app.json", "application/json", `{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"j"}}`)
	serve("/page", "text/html; charset=utf-8", "<html><body>apiVersion: v1</body></html>")
	serve("/page-as-text", "text/plain", "<!doctype html><html><body>Sign in</body></html>")
	serve("/big", "application/yaml", big)
	mux.HandleFunc("/big-chunked", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/yaml")
		w.(http.Flusher).Flush() // no Content-Length
		_, _ = w.Write([]byte(big))
	})
	mux.HandleFunc("/binary", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write([]byte{0x1f, 0x8b, 0, 0, 0xff})
	})
	mux.HandleFunc("/missing", http.NotFound)
	srv := httptest.NewTLSServer(mux)
	defer srv.Close()
	mux.HandleFunc("/to-http", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, strings.Replace(srv.URL, "https://", "http://", 1)+"/raw.yaml", http.StatusFound)
	})
	mux.HandleFunc("/to-raw", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/raw.yaml", http.StatusFound)
	})

	client := srv.Client()
	client.CheckRedirect = checkManifestRedirect
	for path, want := range map[string]string{
		"/raw.yaml":     "",
		"/app.json":     "",
		"/to-raw":       "",
		"/page":         "returned text/html",
		"/page-as-text": "no Kubernetes objects",
		"/big":          "larger than 2 MiB",
		"/big-chunked":  "larger than 2 MiB",
		"/binary":       "not text",
		"/missing":      "answered 404",
		"/to-http":      "isn't HTTPS",
	} {
		text, err := fetchManifest(context.Background(), client, srv.URL+path)
		var shown errManifestFetch
		switch {
		case want == "" && err != nil:
			t.Errorf("%s: %v", path, err)
		case want == "" && !strings.Contains(text, "apiVersion"):
			t.Errorf("%s: text %q", path, text)
		case want != "" && (!errors.As(err, &shown) || !strings.Contains(shown.msg, want)):
			t.Errorf("%s: error %v, want %q", path, err, want)
		}
	}
}
