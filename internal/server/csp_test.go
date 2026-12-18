// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/extensions"
)

// The page may frame exactly the origins the extensions file allows, and
// sees a change to them on the next load, without a restart.
func TestUIFramesTheExtensionsFilesOrigins(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "extensions.yaml")
	router := http.NewServeMux()
	s := &Server{mux: router, router: router, config: &config.AppConfig{AuthMode: "local"}, stopCh: make(chan struct{}), extensions: extensions.NewStore(path)}
	s.serveFrontend()
	csp := func() string {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/resources/pods", nil))
		return rec.Header().Get("Content-Security-Policy")
	}
	if got := csp(); !strings.Contains(got, "frame-src 'none'") {
		t.Errorf("no file: %q", got)
	}
	if err := os.WriteFile(path, []byte("allowedOrigins:\n  - https://Grafana.example.com\n  - http://localhost:3000\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// The store looks at the file again after a moment.
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(csp(), "frame-src https://grafana.example.com http://localhost:3000") {
		if time.Now().After(deadline) {
			t.Fatalf("frame-src after writing the file: %q", csp())
		}
		time.Sleep(100 * time.Millisecond)
	}
}
