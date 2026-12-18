// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"net"
	"net/http"
	"net/url"
	"strings"
)

// proxyHeaders are the headers a proxy adds to say whom, or what, it
// forwards for. A request from this computer's own browser has none.
var proxyHeaders = []string{"Forwarded", "X-Forwarded-For", "X-Real-IP", "X-Forwarded-Host", "X-Forwarded-Proto", "Via"}

// ProxyHeader is the first of the headers a proxy adds that r has, or "".
func ProxyHeader(r *http.Request) string {
	for _, h := range proxyHeaders {
		if r.Header.Get(h) != "" {
			return h
		}
	}
	return ""
}

// HostName is the name in a Host header (or an origin's host): lower
// case, without the port, the brackets of an IPv6 address or a trailing
// dot. Brackets go around an IPv6 address only, once; a host with others
// is "".
func HostName(hostport string) string {
	host := hostport
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		host = h
	} else if len(host) > 1 && host[0] == '[' && host[len(host)-1] == ']' {
		host = host[1 : len(host)-1]
	}
	if strings.ContainsAny(host, "[]") || (strings.HasPrefix(hostport, "[") && !strings.Contains(host, ":")) {
		return ""
	}
	return strings.ToLower(strings.TrimSuffix(host, "."))
}

// IsLoopbackHost reports whether a Host header names this computer only:
// localhost, a name under .localhost or a loopback address.
func IsLoopbackHost(hostport string) bool {
	host := HostName(hostport)
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// IsLoopbackOrigin reports whether an Origin header is a page on this
// computer: an http or https origin whose host passes IsLoopbackHost.
func IsLoopbackOrigin(origin string) bool {
	u, err := url.Parse(origin)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != "" && IsLoopbackHost(u.Host)
}

// IsLoopbackAddr reports whether a remote address (host:port) is a
// loopback address.
func IsLoopbackAddr(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		host = addr
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}
