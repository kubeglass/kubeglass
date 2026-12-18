// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package util

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"syscall"
	"time"

	"golang.org/x/net/http/httpproxy"
)

// nonPublicPrefixes are ranges that are global unicast by the standard
// library's definition but are not reachable public addresses.
var nonPublicPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),      // "this network"
	netip.MustParsePrefix("100.64.0.0/10"),  // carrier-grade NAT
	netip.MustParsePrefix("192.0.0.0/24"),   // IETF protocol assignments
	netip.MustParsePrefix("198.18.0.0/15"),  // benchmarking
	netip.MustParsePrefix("240.0.0.0/4"),    // reserved
	netip.MustParsePrefix("64:ff9b:1::/48"), // local-use NAT64
	netip.MustParsePrefix("2001:db8::/32"),  // documentation
}

// IsPublicAddr reports whether addr is a public unicast address, that is,
// not loopback, private, link-local (which includes cloud metadata
// services), multicast or reserved.
func IsPublicAddr(addr netip.Addr) bool {
	addr = addr.Unmap()
	if !addr.IsGlobalUnicast() || addr.IsPrivate() {
		return false
	}
	for _, p := range nonPublicPrefixes {
		if p.Contains(addr) {
			return false
		}
	}
	return true
}

// PublicHTTPClient returns an HTTP client that only connects to public
// addresses. The check runs when connecting, after DNS resolution, so a
// hostname cannot be pointed at an internal service after it was validated.
// Use it for URLs that users supply, such as alert webhooks.
//
// With HTTP_PROXY or HTTPS_PROXY set, the proxy itself may be anywhere, but
// what it is asked to reach is checked first (see PublicTransport), and
// hosts that NO_PROXY sends direct are checked as they connect.
func PublicHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout:   timeout,
		Transport: PublicTransport(),
		// A redirect is a new connection and passes through the same check.
	}
}

// PublicTransport returns a new transport of the kind PublicHTTPClient
// uses, for clients that need their own settings.
//
// A request that goes through a proxy is refused when its host is an
// address that isn't public or a name that resolves here to one. A name
// that doesn't resolve here is left to the proxy, which resolves it on its
// own network. Every other connection, NO_PROXY's direct ones included, is
// checked as it opens.
func PublicTransport() *http.Transport {
	conf := httpproxy.FromEnvironment()
	proxyFor := conf.ProxyFunc()
	proxies := map[string]bool{}
	for _, raw := range []string{conf.HTTPProxy, conf.HTTPSProxy} {
		if addr := proxyAddr(raw); addr != "" {
			proxies[addr] = true
		}
	}
	checked := &net.Dialer{
		Timeout:   5 * time.Second,
		KeepAlive: 30 * time.Second,
		Control: func(_, address string, _ syscall.RawConn) error {
			host, _, err := net.SplitHostPort(address)
			if err != nil {
				return err
			}
			addr, err := netip.ParseAddr(host)
			if err != nil || !IsPublicAddr(addr) {
				return notAllowed(host)
			}
			return nil
		},
	}
	toProxy := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}
	return &http.Transport{
		Proxy: func(r *http.Request) (*url.URL, error) {
			u, err := proxyFor(r.URL)
			if err != nil || u == nil {
				return u, err
			}
			if err := checkProxiedHost(r.Context(), r.URL.Hostname()); err != nil {
				return nil, err
			}
			return u, nil
		},
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			if proxies[address] {
				return toProxy.DialContext(ctx, network, address)
			}
			return checked.DialContext(ctx, network, address)
		},
		MaxIdleConns:        10,
		MaxIdleConnsPerHost: 5,
		IdleConnTimeout:     90 * time.Second,
		TLSHandshakeTimeout: 10 * time.Second,
	}
}

func notAllowed(host string) error {
	return fmt.Errorf("connecting to %s is not allowed: only public addresses can be reached", host)
}

// lookupNetIP resolves names; tests replace it.
var lookupNetIP = net.DefaultResolver.LookupNetIP

// checkProxiedHost refuses host, which a proxy is about to be asked for,
// when it is an address that isn't public or resolves to one.
func checkProxiedHost(ctx context.Context, host string) error {
	if addr, err := netip.ParseAddr(host); err == nil {
		if !IsPublicAddr(addr) {
			return notAllowed(host)
		}
		return nil
	}
	// A name that doesn't resolve here gives no addresses: only the proxy
	// can resolve it.
	addrs, _ := lookupNetIP(ctx, "ip", host)
	for _, addr := range addrs {
		if !IsPublicAddr(addr) {
			return notAllowed(host)
		}
	}
	return nil
}

// proxyAddr is the host:port a transport dials for the proxy that raw (an
// HTTP_PROXY value) names, or "" when it names none.
func proxyAddr(raw string) string {
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		// As httpproxy reads it: a proxy without a scheme is http.
		if u, err = url.Parse("http://" + raw); err != nil {
			return ""
		}
	}
	port := u.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443", "socks5": "1080", "socks5h": "1080"}[u.Scheme]
	}
	if u.Hostname() == "" || port == "" {
		return ""
	}
	return net.JoinHostPort(u.Hostname(), port)
}
