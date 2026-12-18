// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"slices"
	"strings"
)

// RootPaths are the paths BasePath serves at the root of the host, outside
// the prefix.
type RootPaths struct {
	// Probes answer at the root and under the prefix: health checks, which
	// the kubelet asks of the pod itself and the web app asks under the
	// base path.
	Probes []string
	// RootOnly answer at the root only: metrics, which Prometheus scrapes
	// from the pod. Under the prefix they get the 404, so the ingress that
	// routes the prefix to KubeGlass doesn't reach them.
	RootOnly []string
}

// BasePath serves next under prefix, the base path KubeGlass is served
// under (config.AppConfig.BasePath: "/kubeglass", or "" for the root, where
// it does nothing).
//
// Handlers see and write paths without the prefix, as if KubeGlass were at
// the root: a request loses it here, and a redirect to a path on this
// server (a Location that starts with a single slash) gets it back, as a
// reverse proxy's proxy_redirect would. Outside the prefix:
//
//   - the paths in root are served as they are: health probes and metrics,
//     which the kubelet and Prometheus ask of the pod itself rather than
//     through the ingress;
//   - "/" redirects to the prefix, for someone who opens the pod's port
//     with kubectl port-forward;
//   - the prefix without its trailing slash redirects to it with one;
//   - anything else gets a 404 that says where KubeGlass is, so the UI and
//     the API answer at one address only.
//
// Under the prefix every path is served but root.RootOnly's. A path the
// inner ServeMux cleans to one of those ("/kubeglass//metrics") redirects
// to it under the prefix, which then gets the 404.
func BasePath(prefix string, root RootPaths) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		if prefix == "" {
			return next
		}
		under := http.StripPrefix(prefix, next)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			path := r.URL.Path
			switch {
			case strings.HasPrefix(path, prefix+"/"):
				if rest := path[len(prefix):]; slices.Contains(root.RootOnly, rest) {
					notFound(w, rest+" answers at the root of the pod only, not under "+prefix+"/")
					return
				}
				under.ServeHTTP(&prefixedRedirects{ResponseWriter: w, prefix: prefix}, r)
			case slices.Contains(root.Probes, path) || slices.Contains(root.RootOnly, path):
				next.ServeHTTP(w, r)
			case path == prefix || (path == "/" && (r.Method == http.MethodGet || r.Method == http.MethodHead)):
				to := prefix + "/"
				if r.URL.RawQuery != "" {
					to += "?" + r.URL.RawQuery
				}
				http.Redirect(w, r, to, http.StatusFound) //nolint:gosec // G710: the prefix, a path on this server; the query after "?" can't change that
			default:
				notFound(w, "KubeGlass is served under "+prefix+"/")
			}
		})
	}
}

// notFound answers 404 with the API's error body.
func notFound(w http.ResponseWriter, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusNotFound)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": "not_found", "message": message})
}

// prefixedRedirects puts prefix in front of a Location that is a path on
// this server. "//host" and "/\host" name another host, so they stay.
type prefixedRedirects struct {
	http.ResponseWriter
	prefix  string
	checked bool
}

func (w *prefixedRedirects) WriteHeader(code int) {
	if !w.checked {
		w.checked = true
		h := w.Header()
		if loc := h.Get("Location"); strings.HasPrefix(loc, "/") && !strings.HasPrefix(loc, "//") && !strings.HasPrefix(loc, `/\`) {
			h.Set("Location", w.prefix+loc)
		}
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *prefixedRedirects) Write(b []byte) (int, error) {
	if !w.checked {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(b)
}

// Flush implements http.Flusher, for streamed responses.
func (w *prefixedRedirects) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Hijack implements http.Hijacker, for WebSocket upgrades.
func (w *prefixedRedirects) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if h, ok := w.ResponseWriter.(http.Hijacker); ok {
		return h.Hijack()
	}
	return nil, nil, fmt.Errorf("hijack not supported by underlying writer")
}

// Unwrap lets http.ResponseController reach the server's writer.
func (w *prefixedRedirects) Unwrap() http.ResponseWriter { return w.ResponseWriter }
