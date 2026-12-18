// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"encoding/json"
	"net/http"

	mcpserver "github.com/kubeglass/kubeglass/internal/mcp"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

// Why KubeGlass doesn't serve MCP at /mcp, as cluster/info's mcpHttpOff
// says it, with the local shell's codes for the same reasons.
const (
	mcpHTTPOffAuthMode = localShellOffAuthMode
	mcpHTTPOffExposed  = localShellOffExposed
)

// mcpHTTPOff is why KubeGlass doesn't serve MCP over HTTP at /mcp, as a
// code and in words, or "" when it does. /mcp has no sign-in of its own,
// so it is served only where the one person who can reach KubeGlass is
// the one who started it: auth_mode local, listening on this computer
// only. Read-only mode and Windows are fine, since the tools change nothing.
// Elsewhere AI clients run kubeglass mcp with --url and --token.
func (s *Server) mcpHTTPOff() (code, why string) {
	switch {
	case s.config.AuthMode != "local":
		return mcpHTTPOffAuthMode, "MCP over HTTP is off: it needs auth_mode local, and KubeGlass runs with " + s.config.AuthMode +
			". Run kubeglass mcp with --url and --token instead."
	case s.config.ListensBeyondThisComputer():
		return mcpHTTPOffExposed, "MCP over HTTP is off: KubeGlass listens on " + s.config.ListenAddr() +
			" with no sign-in, where other computers can reach it. Set bind_address to 127.0.0.1, or run kubeglass mcp."
	}
	return "", ""
}

// mcpOnlyHere is why a request to /mcp is refused although MCP over HTTP
// is on, or "": the checks the shell on this computer makes
// (ws.Handlers.localShellOnlyHere), but that a request without an Origin
// is fine, as AI clients that aren't browsers send none. It must come
// from a loopback address, for localhost, a name under .localhost or a
// loopback address, with none of the headers a proxy adds, and an Origin,
// when it has one, that is a page on this computer. The Host and Origin
// checks keep out pages on other sites, and DNS rebinding.
func mcpOnlyHere(r *http.Request) string {
	if !middleware.IsLoopbackAddr(r.RemoteAddr) {
		return "MCP over HTTP answers only programs on this computer, not other computers."
	}
	if header := middleware.ProxyHeader(r); header != "" {
		return "MCP over HTTP answers only programs on this computer, not requests through a proxy (this one has " + header + ")."
	}
	if !middleware.IsLoopbackHost(r.Host) {
		return "MCP over HTTP answers only at localhost or a loopback address, not at " + r.Host + "."
	}
	if origin := r.Header.Get("Origin"); origin != "" && !middleware.IsLoopbackOrigin(origin) {
		return "MCP over HTTP answers only pages on this computer, not one from " + origin + "."
	}
	return ""
}

// registerMCPRoute serves MCP over Streamable HTTP at /mcp, under the base
// path, with the tools of kubeglass mcp. They call the whole router in
// this process, as kubeglass mcp calls KubeGlass over HTTP, so their
// requests pass through the same sign-in, CSRF, read-only and cluster
// middleware. When it is off (mcpHTTPOff) /mcp answers 404 saying why,
// and cluster/info's mcpHttp and mcpHttpOff say so for the Settings page.
func (s *Server) registerMCPRoute() {
	s.apiHandler.SetMCPHTTPChecker(func() (bool, string) {
		code, _ := s.mcpHTTPOff()
		return code == "", code
	})
	client := mcpserver.NewInProcessClient(func() http.Handler { return s.router }, s.config.BasePath)
	serve := mcpserver.HTTPHandler(client)
	s.mux.Handle("/mcp", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, why := s.mcpHTTPOff(); why != "" {
			writeMCPError(w, http.StatusNotFound, "mcp_http_off", why)
			return
		}
		if why := mcpOnlyHere(r); why != "" {
			writeMCPError(w, http.StatusForbidden, "mcp_http_refused", why)
			return
		}
		serve.ServeHTTP(w, r)
	}))
}

// writeMCPError answers a request to /mcp with an error in the API's
// shape: {"error": code, "message": msg}.
func writeMCPError(w http.ResponseWriter, status int, code, msg string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": code, "message": msg})
}
