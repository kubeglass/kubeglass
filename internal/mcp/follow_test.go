// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package mcp

import (
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

// closedURL is an address where nothing listens.
func closedURL(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	return "http://" + addr
}

// An MCP server started before KubeGlass, or one whose KubeGlass moved to
// another port, finds it: on a connection error the client asks where
// KubeGlass is now (the address it recorded) and tries once more there.
func TestClient_FollowsKubeGlassToItsNewAddress(t *testing.T) {
	kg := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(kg.Close)

	c := NewClient(closedURL(t), "")
	c.Locate(func() string { return kg.URL })
	if _, err := c.do(t.Context(), http.MethodGet, "/healthz", nil); err != nil {
		t.Fatalf("KubeGlass now at %s: %v", kg.URL, err)
	}
	if c.url() != kg.URL {
		t.Errorf("the client keeps %s, want %s", c.url(), kg.URL)
	}
}

// With --url, there is nothing to look up: the error says where it tried.
func TestClient_GivenURLStays(t *testing.T) {
	gone := closedURL(t)
	c := NewClient(gone, "")
	if _, err := c.do(t.Context(), http.MethodGet, "/healthz", nil); err == nil {
		t.Fatalf("nothing at %s, no error", gone)
	}
	if c.url() != gone {
		t.Errorf("the client moved to %s", c.url())
	}
}

// KubeGlass moves off 8090 when another program holds it. When that
// program answers HTTP, a client started earlier mustn't stay with it:
// with Locate, each call goes where KubeGlass recorded its address.
func TestClient_AsksWhereKubeGlassIsBeforeEachCall(t *testing.T) {
	other := httptest.NewServer(http.NotFoundHandler())
	t.Cleanup(other.Close)
	kg := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(kg.Close)

	c := NewClient(other.URL, "")
	c.Locate(func() string { return kg.URL })
	if _, err := c.do(t.Context(), http.MethodGet, "/api/v1/cluster/info", nil); err != nil {
		t.Fatalf("KubeGlass recorded %s, another program answers at %s: %v", kg.URL, other.URL, err)
	}
}
