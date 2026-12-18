// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"net"
	"net/http"
	"strings"
)

// HostGuard rejects requests whose Host header names something other than
// this machine (localhost, a name under .localhost, an IP address) or a
// name in allowed ("*.example.com" matches its subdomains). A server with
// no login is otherwise open to DNS rebinding: a page on another site,
// whose name the attacker then points at 127.0.0.1, can call it as if it
// were same-origin, and neither origin checks nor CORS see a difference.
func HostGuard(allowed []string) func(http.Handler) http.Handler {
	names := make([]string, 0, len(allowed))
	for _, a := range allowed {
		if a = strings.ToLower(strings.TrimSpace(a)); a != "" {
			names = append(names, a)
		}
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !hostAllowed(r.Host, names) {
				http.Error(w, "This host name isn't allowed. KubeGlass without a login answers only to localhost and IP addresses; "+
					"add the name to allowed_hosts (KUBEGLASS_ALLOWED_HOSTS) to use it.", http.StatusForbidden)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

func hostAllowed(hostport string, allowed []string) bool {
	host := HostName(hostport)
	if host == "" {
		return false
	}
	if host == "localhost" || strings.HasSuffix(host, ".localhost") || net.ParseIP(host) != nil {
		return true
	}
	for _, a := range allowed {
		if a == host || (strings.HasPrefix(a, "*.") && strings.HasSuffix(host, a[1:])) {
			return true
		}
	}
	return false
}

// APIContentSecurityPolicy is sent with API responses: they are data, so a
// browser that opens one directly runs nothing and frames nothing.
const APIContentSecurityPolicy = "default-src 'none'; frame-ancestors 'none'"

// APISecurityHeaders sets APIContentSecurityPolicy on every response.
func APISecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", APIContentSecurityPolicy)
		next.ServeHTTP(w, r)
	})
}
