// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestServeFrontend_BackendPathsGetJSON404(t *testing.T) {
	t.Parallel()
	s := &Server{mux: http.NewServeMux()}
	// Same shape as registerAPIRoutes and registerWSRoutes, without middleware.
	api := http.NewServeMux()
	api.HandleFunc("GET /api/v1/things", func(http.ResponseWriter, *http.Request) {})
	api.HandleFunc("/api/", writeRouteNotFound)
	s.mux.Handle("/api/", api)
	wsMux := http.NewServeMux()
	wsMux.HandleFunc("/ws/", writeRouteNotFound)
	s.mux.Handle("/ws/", wsMux)
	s.serveFrontend()
	s.router = s.mux

	tests := []struct {
		method, path string
		wantStatus   int
		wantType     string
	}{
		{http.MethodGet, "/api/v1/nope", http.StatusNotFound, "application/json"},
		{http.MethodDelete, "/api/v1/things", http.StatusNotFound, "application/json"}, // wrong method
		{http.MethodGet, "/api", http.StatusTemporaryRedirect, ""},                     // to /api/
		{http.MethodGet, "/ws/unknown", http.StatusNotFound, "application/json"},
		{http.MethodGet, "/timeline", http.StatusOK, "text/html"}, // UI route
		{http.MethodGet, "/apiary", http.StatusOK, "text/html"},   // not the /api prefix
		{http.MethodGet, "/api/v1/things", http.StatusOK, ""},     // real route still works
	}
	for _, tt := range tests {
		rec := httptest.NewRecorder()
		s.router.ServeHTTP(rec, httptest.NewRequest(tt.method, tt.path, nil))
		if rec.Code != tt.wantStatus || !strings.HasPrefix(rec.Header().Get("Content-Type"), tt.wantType) {
			t.Errorf("%s %s = %d %q, want %d %q", tt.method, tt.path, rec.Code, rec.Header().Get("Content-Type"), tt.wantStatus, tt.wantType)
		}
	}
}
