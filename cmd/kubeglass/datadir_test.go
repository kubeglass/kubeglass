// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"crypto/tls"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/store"
	"github.com/kubeglass/kubeglass/internal/version"
)

// heldDataDir is a data directory another KubeGlass uses: it holds the
// store, has its log and, unless url is "", has recorded url.
func heldDataDir(t *testing.T, url string) string {
	t.Helper()
	dir := t.TempDir()
	held, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = held.Close() })
	if err := os.WriteFile(filepath.Join(dir, "kubeglass.log"), []byte("the first one's log\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if url != "" {
		if err := os.WriteFile(filepath.Join(dir, "url"), []byte(url+"/\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

// logUntouched fails the test if dir's kubeglass.log isn't the first
// one's any more, or was moved to kubeglass.log.1.
func logUntouched(t *testing.T, dir string) {
	t.Helper()
	if b, err := os.ReadFile(filepath.Join(dir, "kubeglass.log")); err != nil || string(b) != "the first one's log\n" {
		t.Errorf("kubeglass.log = %q, %v; want the first one's log", b, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "kubeglass.log.1")); err == nil {
		t.Error("the first one's log was moved to kubeglass.log.1")
	}
}

const shortWait = 200 * time.Millisecond

// A second KubeGlass on a data directory another one uses stops before
// it touches the first one's log, and says which one it is and how to run
// both.
func TestClaimDataDir_AnotherKubeGlassUsesIt(t *testing.T) {
	first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set(version.HTTPHeader, "test")
	}))
	defer first.Close()
	dir := heldDataDir(t, first.URL)
	s, logPath, err := claimDataDir(&config.AppConfig{DataDir: dir}, &fileLog{}, store.WithLockTimeout(shortWait))
	if s != nil || logPath != "" || err == nil || !strings.Contains(err.Error(), "another KubeGlass, at "+first.URL+"/,") || !strings.Contains(err.Error(), "KUBEGLASS_DATA_DIR") {
		t.Errorf("claimDataDir = %v, %q, %v; want an error that names %s and KUBEGLASS_DATA_DIR", s, logPath, err, first.URL)
	}
	logUntouched(t, dir)
}

// A KubeGlass with TLS and a certificate for its own name, which doesn't
// cover the localhost it recorded, is still the one that uses the data
// directory: on this machine a TLS handshake that completes counts.
func TestClaimDataDir_AnotherKubeGlassWithACertificateForAnotherName(t *testing.T) {
	cert, _, _ := certFor(t, "kubeglass.example.com")
	url := "https://localhost:" + healthz(t, &cert)
	dir := heldDataDir(t, url)
	_, _, err := claimDataDir(&config.AppConfig{DataDir: dir}, &fileLog{}, store.WithLockTimeout(shortWait))
	if err == nil || !strings.Contains(err.Error(), "another KubeGlass, at "+url+"/,") {
		t.Errorf("err = %v, want one that names %s", err, url)
	}
	logUntouched(t, dir)
}

// The handshake check wants TLS, and dials this machine only.
func TestTLSAnswersAt(t *testing.T) {
	cert, _, _ := certFor(t, "kubeglass.example.com")
	tlsPort, plainPort := healthz(t, &cert), healthz(t, nil)
	for url, want := range map[string]bool{
		"https://localhost:" + tlsPort + "/": true,
		"https://127.0.0.1:" + tlsPort:       true,
		"https://localhost:" + plainPort:     false,
		"http://localhost:" + tlsPort:        false,
		"https://192.0.2.1:" + tlsPort:       false,
	} {
		if got := tlsAnswersAt(url); got != want {
			t.Errorf("tlsAnswersAt(%s) = %v, want %v", url, got, want)
		}
	}

	// 192.0.2.1 answers nobody, so it shows nothing of the guard: at an
	// address of this machine that isn't loopback, a TLS listener on all
	// interfaces answers, and tlsAnswersAt must not connect to it.
	t.Run("an address of this machine that isn't loopback", func(t *testing.T) {
		ip := nonLoopbackAddress(t)
		ln, err := tls.Listen("tcp4", "0.0.0.0:0", &tls.Config{Certificates: []tls.Certificate{cert}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = ln.Close() })
		var accepted atomic.Int32
		go func() {
			for {
				c, err := ln.Accept()
				if err != nil {
					return
				}
				accepted.Add(1)
				go func() { _ = c.(*tls.Conn).Handshake(); _ = c.Close() }()
			}
		}()
		addr := net.JoinHostPort(ip, strconv.Itoa(ln.Addr().(*net.TCPAddr).Port))
		c, err := tls.DialWithDialer(&net.Dialer{Timeout: time.Second}, "tcp", addr, &tls.Config{InsecureSkipVerify: true}) //nolint:gosec // G402: only shows that the listener answers there
		if err != nil {
			t.Skipf("the listener doesn't answer at %s, so the guard can't be told from that: %v", addr, err)
		}
		_ = c.Close()
		// The handshake ran after the listener counted the connection.
		before := accepted.Load()
		if tlsAnswersAt("https://" + addr) {
			t.Errorf("tlsAnswersAt(https://%s) = true, want false: it dialed an address that isn't loopback", addr)
		}
		if n := accepted.Load() - before; n != 0 {
			t.Errorf("the listener took %d connections from tlsAnswersAt(https://%s), want none", n, addr)
		}
	})
}

// nonLoopbackAddress is an IPv4 address of this machine that isn't
// loopback or link-local. The test is skipped where there is none.
func nonLoopbackAddress(t *testing.T) string {
	t.Helper()
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && n.IP.To4() != nil && !n.IP.IsLoopback() && !n.IP.IsLinkLocalUnicast() {
			return n.IP.String()
		}
	}
	t.Skip("this machine has no IPv4 address but loopback")
	return ""
}

// One that just stopped can hold the store while it drains.
func TestClaimDataDir_TheLastOneIsStillStopping(t *testing.T) {
	dir := heldDataDir(t, "http://localhost:1")
	_, _, err := claimDataDir(&config.AppConfig{DataDir: dir}, &fileLog{}, store.WithLockTimeout(shortWait))
	if err == nil || !strings.Contains(err.Error(), "still stopping") {
		t.Errorf("err = %v, want one that says the last KubeGlass is still stopping", err)
	}
	logUntouched(t, dir)
}

// The demo has no store: it starts beside another KubeGlass on the same
// data directory and logs to a file of its own.
func TestClaimDataDir_TheDemoStartsBesideIt(t *testing.T) {
	dir := heldDataDir(t, "")
	s, logPath, err := claimDataDir(&config.AppConfig{DataDir: dir, DemoMode: true}, &fileLog{}, store.WithLockTimeout(shortWait))
	if s != nil || err != nil || logPath != filepath.Join(dir, "kubeglass-demo.log") {
		t.Errorf("claimDataDir = %v, %q, %v; want no store and kubeglass-demo.log", s, logPath, err)
	}
	logUntouched(t, dir)
}

// A free data directory gives the store, and the log, the last one's kept.
func TestClaimDataDir_Free(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "kubeglass.log"), []byte("the last run\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	s, logPath, err := claimDataDir(&config.AppConfig{DataDir: dir}, &fileLog{})
	if err != nil || s == nil || logPath != filepath.Join(dir, "kubeglass.log") {
		t.Fatalf("claimDataDir = %v, %q, %v", s, logPath, err)
	}
	_ = s.Close()
	if b, _ := os.ReadFile(filepath.Join(dir, "kubeglass.log.1")); string(b) != "the last run\n" {
		t.Errorf("kubeglass.log.1 = %q, want the last run's log", b)
	}
}
