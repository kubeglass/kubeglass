// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"testing"
	"time"
)

// pemCert is a self-signed certificate for cn, a CA one when ca is set.
func pemCert(t *testing.T, cn string, notAfter time.Time, ca bool) []byte {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: cn},
		NotBefore: notAfter.Add(-365 * 24 * time.Hour), NotAfter: notAfter,
		IsCA: ca, BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

// The status is the leaf's: the certificate the Secret serves, not the
// first one in tls.crt, nor the one in the chain that expires first. An
// intermediate that expires sooner is named apart.
func TestParseTLSSecret_TheLeafAndItsChain(t *testing.T) {
	t.Parallel()
	h := NewCertHandler(nil, nil)
	now := time.Now()
	day := 24 * time.Hour

	// A bundle that starts with its CA.
	ci := h.parseTLSSecret("web-tls", "shop", bytes.Join([][]byte{
		pemCert(t, "Root CA", now.Add(3650*day), true),
		pemCert(t, "web.example.com", now.Add(10*day+time.Hour), false),
	}, nil), now)
	if ci.CommonName != "web.example.com" || ci.Status != "expiring-soon" || ci.DaysRemaining != 10 || ci.IsCA {
		t.Errorf("CA first: %s %s %d days (CA %v), want web.example.com expiring-soon in 10 days", ci.CommonName, ci.Status, ci.DaysRemaining, ci.IsCA)
	}
	if ci.ChainExpiresFirst != nil {
		t.Errorf("CA first: chain expires first %+v, want none", ci.ChainExpiresFirst)
	}

	// A valid leaf and an intermediate that expired a week ago.
	ci = h.parseTLSSecret("api-tls", "shop", bytes.Join([][]byte{
		pemCert(t, "api.example.com", now.Add(200*day), false),
		pemCert(t, "Intermediate R3", now.Add(-7*day), true),
	}, nil), now)
	if ci.CommonName != "api.example.com" || ci.Status != "valid" {
		t.Errorf("expired intermediate: %s %s, want api.example.com valid", ci.CommonName, ci.Status)
	}
	if c := ci.ChainExpiresFirst; c == nil || c.CommonName != "Intermediate R3" || !c.Expired {
		t.Errorf("expired intermediate: chain expires first %+v, want Intermediate R3, in the past", c)
	}

	// Expired two hours ago is past, not 0 days left.
	ci = h.parseTLSSecret("old-tls", "shop", pemCert(t, "old.example.com", now.Add(-2*time.Hour), false), now)
	if ci.Status != "expired" || ci.DaysRemaining != -1 {
		t.Errorf("expired 2h ago: %s, %d days, want expired, -1", ci.Status, ci.DaysRemaining)
	}
}
