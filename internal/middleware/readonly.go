// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	gopath "path"
	"strings"
)

// ErrCodeReadOnly is the error code for a change refused in read-only mode.
const ErrCodeReadOnly = "read_only"

// HeaderReadOnly is set to "1" by the UI on requests to a cluster the user
// marked read-only. It can only refuse more, so the server trusts it.
const HeaderReadOnly = "X-KubeGlass-Read-Only"

// QueryReadOnly is HeaderReadOnly on WebSocket URLs ("ro=1"), where
// browsers can't set headers. Only /ws/ requests read it.
const QueryReadOnly = "ro"

// WSCloseReadOnly is the close code of a WebSocket refused because
// KubeGlass or the cluster is read-only. The UI knows it.
const WSCloseReadOnly = 4423

// WSCloseCode is the close code of a WebSocket refused for the reason
// HTTP status gives: 4000 and the status, so 4403 for 403 and 4404 for 404.
func WSCloseCode(status int) int { return 4000 + status }

// WSRefuser answers a WebSocket upgrade by closing the connection at once
// with code and reason. A browser can read those; an HTTP error before the
// upgrade only shows up as a failed connection.
type WSRefuser func(w http.ResponseWriter, r *http.Request, code int, reason string)

type wsRefuserKey struct{}

// WithWSRefuser makes the refusals further down the chain answer WebSocket
// upgrades with refuse instead of an HTTP error.
func WithWSRefuser(refuse WSRefuser) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), wsRefuserKey{}, refuse)))
		})
	}
}

// RefuseWS refuses a WebSocket upgrade with code and reason when the chain
// has a WSRefuser, and reports whether it did.
func RefuseWS(w http.ResponseWriter, r *http.Request, code int, reason string) bool {
	refuse, _ := r.Context().Value(wsRefuserKey{}).(WSRefuser)
	if refuse == nil || !strings.HasPrefix(r.URL.Path, "/ws/") {
		return false
	}
	refuse(w, r, code, reason)
	return true
}

// readOnlyAllowed are the non-GET API requests that change nothing: they
// search, check permissions, simulate, scan or compare, or they only
// affect the caller's own view (switching cluster, stopping a forward).
var readOnlyAllowed = []struct {
	method, prefix string
	exact          bool
}{
	{"POST", "/api/v1/authz/can-i", true},
	{"POST", "/api/v1/search", true},
	{"POST", "/api/v1/diagnose", true},
	{"POST", "/api/v1/metrics/query", true},
	{"POST", "/api/v1/health-scan", true},
	{"POST", "/api/v1/drift/scan", true},
	{"POST", "/api/v1/manifests/fetch", true},
	{"POST", "/api/v1/extensions/validate", true},
	{"POST", "/api/v1/cross-cluster/", false},
	{"PUT", "/api/v1/contexts/", false}, // .../switch
	{"PUT", "/api/v1/me/", false},       // the caller's own settings
	{"DELETE", "/api/v1/portforward/", false},
}

// dryRunRoutes are the changes whose handlers send dryRun=true to the API
// server as a dry run, so read-only mode lets them through with it. Other
// handlers ignore the parameter and would make the change. "*" is one path
// segment. Helm installs and upgrades say dryRun in their JSON body.
var dryRunRoutes = []struct {
	method, path string
	inBody       bool
}{
	{"POST", "/api/v1/apply", false},
	{"POST", "/api/v1/projects/apply", false},
	{"PUT", "/api/v1/namespaces/*/*/*/yaml", false},
	{"PUT", "/api/v1/cluster/*/*/yaml", false},
	{"POST", "/api/v1/namespaces/*/*/*/revert", false},
	{"POST", "/api/v1/helm/releases", true},
	{"PUT", "/api/v1/helm/releases/*/*", true},
}

// maxDryRunBody is the most of a Helm request ReadOnly reads to find its
// dryRun field. The Helm handlers read no more than this either, so both
// decode the same bytes.
const maxDryRunBody = 1 << 20

// isDryRun reports whether r is a dry run on a route in dryRunRoutes.
func isDryRun(r *http.Request) bool {
	// Only plain paths, matched segment by segment as the router does.
	if r.URL.RawPath != "" || gopath.Clean(r.URL.Path) != r.URL.Path {
		return false
	}
	segments := strings.Split(r.URL.Path, "/")
	for _, route := range dryRunRoutes {
		if r.Method != route.method || !matchSegments(strings.Split(route.path, "/"), segments) {
			continue
		}
		if route.inBody {
			return bodyAsksDryRun(r)
		}
		return r.URL.Query().Get("dryRun") == "true"
	}
	return false
}

func matchSegments(pattern, segments []string) bool {
	if len(pattern) != len(segments) {
		return false
	}
	for i, p := range pattern {
		if (p == "*" && segments[i] == "") || (p != "*" && p != segments[i]) {
			return false
		}
	}
	return true
}

// bodyAsksDryRun reports whether r's JSON body has "dryRun": true, read as
// the Helm handlers read it, and leaves the body for them.
func bodyAsksDryRun(r *http.Request) bool {
	if r.Body == nil {
		return false
	}
	buf, err := io.ReadAll(io.LimitReader(r.Body, maxDryRunBody+1))
	r.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(buf), r.Body), r.Body}
	if err != nil || len(buf) > maxDryRunBody {
		return false
	}
	var req struct {
		DryRun bool `json:"dryRun"`
	}
	if err := json.NewDecoder(bytes.NewReader(buf)).Decode(&req); err != nil {
		return false
	}
	return req.DryRun
}

// readOnlyBlockedWS are the WebSocket endpoints that run commands.
var readOnlyBlockedWS = []string{"/ws/exec", "/ws/local-shell"}

// ReadOnlyAllows reports whether a request may run in read-only mode.
func ReadOnlyAllows(r *http.Request) bool {
	// Match what the router will see, so ".." can't reach past a prefix.
	path := gopath.Clean(r.URL.Path)
	if path != r.URL.Path && !strings.HasSuffix(r.URL.Path, "/") {
		return r.Method == http.MethodGet || r.Method == http.MethodHead
	}
	if strings.HasPrefix(path, "/ws/") {
		for _, p := range readOnlyBlockedWS {
			if path == p {
				return false
			}
		}
		return true
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return true
	}
	// A dry run validates a change without making it.
	if isDryRun(r) {
		return true
	}
	for _, a := range readOnlyAllowed {
		if r.Method != a.method {
			continue
		}
		if (a.exact && path == a.prefix) || (!a.exact && strings.HasPrefix(path, a.prefix)) {
			if a.method == "PUT" && a.prefix == "/api/v1/contexts/" && !strings.HasSuffix(path, "/switch") {
				return false
			}
			return true
		}
	}
	return false
}

// Why ReadOnly refuses. WebSocket close reasons hold at most 123 bytes, so
// these stay shorter.
const (
	readOnlyServerMessage = "KubeGlass is in read-only mode: changes, shells and port forwarding are turned off."
	readOnlyMarkedMessage = "You marked this cluster read-only in KubeGlass. To change it, turn that off on the Clusters page."
)

// ReadOnly refuses, with 403 read_only, every request that would change a
// cluster or KubeGlass's settings, and the WebSocket endpoints that run
// commands; behind WithWSRefuser those are closed with WSCloseReadOnly. When
// enabled is false it refuses only the requests that carry HeaderReadOnly
// (or, on /ws/, QueryReadOnly).
func ReadOnly(enabled bool) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			marked := r.Header.Get(HeaderReadOnly) == "1" ||
				(strings.HasPrefix(r.URL.Path, "/ws/") && r.URL.Query().Get(QueryReadOnly) == "1")
			if !enabled && !marked {
				next.ServeHTTP(w, r)
				return
			}
			message := readOnlyServerMessage
			if !enabled {
				message = readOnlyMarkedMessage
			}
			if ReadOnlyAllows(r) {
				next.ServeHTTP(w, r)
				return
			}
			if RefuseWS(w, r, WSCloseReadOnly, message) {
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_ = json.NewEncoder(w).Encode(map[string]string{
				"error":   ErrCodeReadOnly,
				"message": message,
			})
		})
	}
}
