// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// silentListener takes TCP connections and never says anything, as an
// address whose TLS handshake hangs.
func silentListener(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var conns []net.Conn
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			conns = append(conns, c)
			mu.Unlock()
		}
	}()
	t.Cleanup(func() {
		_ = ln.Close()
		mu.Lock()
		defer mu.Unlock()
		for _, c := range conns {
			_ = c.Close()
		}
	})
	return ln.Addr().String()
}

// hangingProxy is an HTTP proxy that takes CONNECT and never answers it.
func hangingProxy(t *testing.T) *url.URL {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() { _, _ = bufio.NewReader(c).ReadString('\n') }()
		}
	}()
	t.Cleanup(func() { _ = ln.Close() })
	return &url.URL{Scheme: "http", Host: ln.Addr().String()}
}

// A connection counts as made only once its TLS handshake is done: an
// address that takes the TCP connection and then says nothing, or a proxy
// that holds CONNECT, doesn't answer. Both were "slow", not counted as
// unreachable. An API server that took the request and doesn't answer it is
// still slow.
func TestAHandshakeThatDoesntFinishIsNoAnswer(t *testing.T) {
	oldProbe, oldAll := contextProbeTimeout, contextProblemsTimeout
	contextProbeTimeout, contextProblemsTimeout = 200*time.Millisecond, 600*time.Millisecond
	t.Cleanup(func() { contextProbeTimeout, contextProblemsTimeout = oldProbe, oldAll })
	release := make(chan struct{})
	busy := httptest.NewTLSServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(busy.Close)
	t.Cleanup(func() { close(release) })

	h := testAPIHandler(t)
	insecure := rest.TLSClientConfig{Insecure: true}
	for name, c := range map[string]struct {
		cfg    *rest.Config
		reason string
	}{
		"test-tls-hang":   {&rest.Config{Host: "https://" + silentListener(t), TLSClientConfig: insecure}, "noAnswer"},
		"test-proxy-hang": {&rest.Config{Host: "https://10.123.45.67:6443", Proxy: http.ProxyURL(hangingProxy(t)), TLSClientConfig: insecure}, "noAnswer"},
		"test-busy":       {&rest.Config{Host: busy.URL, TLSClientConfig: insecure}, "slow"},
	} {
		if err := k8s.RegisterTestCluster(h.kubeManager, name, c.cfg); err != nil {
			t.Fatal(err)
		}
		if why := whyOf(t, h.contextProblems(context.Background(), name)); why["reason"] != c.reason {
			t.Errorf("%s: why %v, want %s", name, why, c.reason)
		}
	}
}

// mTLSServer is an API server, or a proxy in front of one, that wants a
// client certificate its CA signed, and answers /healthz.
func mTLSServer(t *testing.T) string {
	t.Helper()
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("ok")) }))
	srv.TLS = &tls.Config{ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: x509.NewCertPool(), MinVersion: tls.VersionTLS12}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv.URL
}

// A front that refuses the client certificate in the TLS handshake (an
// mTLS proxy, a load balancer) sends an alert: that is an answer, which
// says the certificate was refused, and that it expired when it did. It
// was "the cluster didn't answer".
func TestARefusedHandshakeSaysTheClientCertificateWasRefused(t *testing.T) {
	host := mTLSServer(t)
	expiredCert, expiredKey := clientCertificate(t, time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC))
	validCert, validKey := clientCertificate(t, time.Now().AddDate(1, 0, 0))
	h := testAPIHandler(t)
	for name, c := range map[string]struct {
		tls     rest.TLSClientConfig
		reason  string
		message string
	}{
		"test-mtls-expired": {rest.TLSClientConfig{Insecure: true, CertData: expiredCert, KeyData: expiredKey}, "clientCertificateExpired", "the client certificate expired"},
		"test-mtls-refused": {rest.TLSClientConfig{Insecure: true, CertData: validCert, KeyData: validKey}, "clientCertificateRejected", "refused the client certificate"},
		"test-mtls-none":    {rest.TLSClientConfig{Insecure: true}, "clientCertificateRejected", "refused the client certificate"},
	} {
		if err := k8s.RegisterTestCluster(h.kubeManager, name, &rest.Config{Host: host, TLSClientConfig: c.tls}); err != nil {
			t.Fatal(err)
		}
		got := h.contextProblems(context.Background(), name)
		if why := whyOf(t, got); why["reason"] != c.reason || !strings.Contains(got.Error, c.message) {
			t.Errorf("%s: %q, why %v, want %s saying %q", name, got.Error, why, c.reason, c.message)
		}
	}
}
