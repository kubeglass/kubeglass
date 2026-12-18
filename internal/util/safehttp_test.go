// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package util

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestIsPublicAddr(t *testing.T) {
	t.Parallel()
	for addr, want := range map[string]bool{
		"8.8.8.8":         true,
		"2606:4700::1111": true,
		"127.0.0.1":       false,
		"10.1.2.3":        false,
		"172.16.0.1":      false,
		"192.168.1.1":     false,
		"169.254.169.254": false, // cloud metadata
		"100.64.0.1":      false, // carrier-grade NAT
		"0.0.0.0":         false,
		"::1":             false,
		"fd00:ec2::254":   false, // AWS IPv6 metadata
		"fe80::1":         false,
		"::ffff:10.0.0.1": false, // IPv4-mapped private address
		"224.0.0.1":       false,
	} {
		if got := IsPublicAddr(netip.MustParseAddr(addr)); got != want {
			t.Errorf("IsPublicAddr(%s) = %v, want %v", addr, got, want)
		}
	}
}

func TestPublicHTTPClient_RefusesLoopback(t *testing.T) {
	t.Setenv("HTTP_PROXY", "")
	t.Setenv("HTTPS_PROXY", "")
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer srv.Close()

	_, err := PublicHTTPClient(2 * time.Second).Get(srv.URL)
	if err == nil || !strings.Contains(err.Error(), "not allowed") {
		t.Fatalf("error = %v, want a refusal to connect to loopback", err)
	}
}

// With a proxy configured, the proxy may be on a private address, but
// what it is asked for is checked, and so are the hosts NO_PROXY sends
// direct.
func TestPublicHTTPClient_ChecksBehindAProxy(t *testing.T) {
	var asked []string
	var mu sync.Mutex
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		asked = append(asked, r.URL.Host)
		mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	}))
	defer proxy.Close()
	t.Setenv("HTTP_PROXY", proxy.URL)
	t.Setenv("HTTPS_PROXY", proxy.URL)
	t.Setenv("NO_PROXY", "10.255.255.1")
	lookupNetIP = func(_ context.Context, _, host string) ([]netip.Addr, error) {
		if host == "db.internal" {
			return []netip.Addr{netip.MustParseAddr("8.8.8.8"), netip.MustParseAddr("10.0.0.5")}, nil
		}
		return nil, errors.New("no such host")
	}
	defer func() { lookupNetIP = net.DefaultResolver.LookupNetIP }()

	client := PublicHTTPClient(2 * time.Second)
	for _, target := range []string{
		"http://169.254.169.254/latest/meta-data/", // through the proxy, to cloud metadata
		"http://db.internal/",                      // a name that resolves here to a private address
		"http://localhost:8080/",                   // loopback, which never goes through a proxy
		"http://10.255.255.1/",                     // NO_PROXY: direct
	} {
		_, err := client.Get(target)
		if err == nil || !strings.Contains(err.Error(), "not allowed") {
			t.Errorf("%s: error = %v, want a refusal", target, err)
		}
	}
	// A public address, and a name only the proxy can resolve, go to it.
	for _, target := range []string{"http://8.8.8.8/", "http://hooks.example/"} {
		resp, err := client.Get(target)
		if err != nil {
			t.Fatalf("%s through the proxy: %v", target, err)
		}
		_ = resp.Body.Close()
	}
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(asked, " ") != "8.8.8.8 hooks.example" {
		t.Fatalf("the proxy was asked for %v, want only 8.8.8.8 and hooks.example", asked)
	}
}

func TestProxyAddr(t *testing.T) {
	t.Parallel()
	for raw, want := range map[string]string{
		"":                         "",
		"http://proxy.corp:3128":   "proxy.corp:3128",
		"proxy.corp:3128":          "proxy.corp:3128",
		"http://proxy.corp":        "proxy.corp:80",
		"https://user:pw@10.0.0.1": "10.0.0.1:443",
		"socks5://[fd00::1]":       "[fd00::1]:1080",
	} {
		if got := proxyAddr(raw); got != want {
			t.Errorf("proxyAddr(%q) = %q, want %q", raw, got, want)
		}
	}
}
