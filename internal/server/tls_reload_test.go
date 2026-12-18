// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/config"
)

// tlsPair is a self-signed certificate for localhost and its key, in PEM.
func tlsPair(t *testing.T, name string) (certPEM, keyPEM []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: name},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		DNSNames: []string{"localhost"}, IPAddresses: []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})
}

// writePair writes cert and key over dir's tls.crt and tls.key as the
// kubelet updates a mounted Secret, new files renamed over the old, with
// a modification time later than any before.
func writePair(t *testing.T, dir string, cert, key []byte, at time.Time) {
	t.Helper()
	for name, b := range map[string][]byte{"tls.crt": cert, "tls.key": key} {
		tmp := filepath.Join(dir, name+".new")
		if err := os.WriteFile(tmp, b, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(tmp, at, at); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(tmp, filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
}

// served is the name of the certificate a new connection to addr gets.
func served(t *testing.T, addr string) string {
	t.Helper()
	conn, err := tls.Dial("tcp", addr, &tls.Config{InsecureSkipVerify: true}) //nolint:gosec // the test reads what is served
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	return conn.ConnectionState().PeerCertificates[0].Subject.CommonName
}

// A certificate renewed on disk, as cert-manager renews one in a mounted
// Secret, is served from the next check of the files on, without a
// restart. One that doesn't load keeps the last good one served.
func TestServe_TLSPicksUpARenewedCertificate(t *testing.T) {
	dir := t.TempDir()
	certA, keyA := tlsPair(t, "first")
	writePair(t, dir, certA, keyA, time.Now().Add(-time.Hour))
	cfg := &config.AppConfig{AuthMode: "local", TLSEnabled: true, TLSCert: filepath.Join(dir, "tls.crt"), TLSKey: filepath.Join(dir, "tls.key")}
	s, err := NewServer(cfg, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer s.cancel()
	s.router = http.NotFoundHandler()
	s.tlsReloadInterval = time.Nanosecond // every handshake checks the files
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- s.Serve(context.Background(), ln) }()
	defer func() {
		_ = s.httpServer.Close()
		<-done
	}()
	addr := ln.Addr().String()
	if got := served(t, addr); got != "first" {
		t.Fatalf("served %q, want first", got)
	}

	certB, keyB := tlsPair(t, "renewed")
	writePair(t, dir, certB, keyB, time.Now())
	if got := served(t, addr); got != "renewed" {
		t.Errorf("after renewal, served %q, want renewed", got)
	}

	// A certificate written before its key: the pair doesn't match yet.
	certC, _ := tlsPair(t, "half-written")
	writePair(t, dir, certC, keyB, time.Now().Add(time.Minute))
	if got := served(t, addr); got != "renewed" {
		t.Errorf("with a pair that doesn't match, served %q, want the last good one", got)
	}
}

// The files are checked at most once an interval, not on every handshake.
func TestCertReloader_ChecksOnceAnInterval(t *testing.T) {
	dir := t.TempDir()
	certA, keyA := tlsPair(t, "first")
	writePair(t, dir, certA, keyA, time.Now().Add(-time.Hour))
	now := time.Now()
	r, err := newCertReloader(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), 30*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	r.now = func() time.Time { return now }
	name := func() string {
		c, err := r.GetCertificate(nil)
		if err != nil {
			t.Fatal(err)
		}
		leaf, err := x509.ParseCertificate(c.Certificate[0])
		if err != nil {
			t.Fatal(err)
		}
		return leaf.Subject.CommonName
	}
	certB, keyB := tlsPair(t, "renewed")
	writePair(t, dir, certB, keyB, time.Now())
	now = now.Add(10 * time.Second)
	if got := name(); got != "first" {
		t.Errorf("10 s on, served %q, want first", got)
	}
	now = now.Add(25 * time.Second)
	if got := name(); got != "renewed" {
		t.Errorf("35 s on, served %q, want renewed", got)
	}

	if _, err := newCertReloader(filepath.Join(dir, "none.crt"), filepath.Join(dir, "tls.key"), time.Second); err == nil {
		t.Error("a certificate that isn't there should stop start-up")
	}
}
