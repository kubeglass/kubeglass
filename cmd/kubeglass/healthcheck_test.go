// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// healthCheckHome gives the health check a home, data and working
// directory of its own, and none of the settings of the machine running
// the test. It returns the data directory.
func healthCheckHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	for _, k := range []string{"KUBEGLASS_PORT", "KUBEGLASS_BIND_ADDRESS", "KUBEGLASS_TLS_ENABLED", "KUBEGLASS_TLS_CERT", "KUBEGLASS_TLS_KEY", "KUBEGLASS_BASE_PATH"} {
		t.Setenv(k, "")
		_ = os.Unsetenv(k)
	}
	data := filepath.Join(home, "data")
	t.Setenv("KUBEGLASS_DATA_DIR", data)
	t.Setenv("KUBEGLASS_CONFIG", "")
	t.Chdir(home)
	return data
}

// writeConfigFile writes ~/.kubeglass/kubeglass.yaml in the home
// healthCheckHome made.
func writeConfigFile(t *testing.T, content string) {
	t.Helper()
	dir := filepath.Join(os.Getenv("HOME"), ".kubeglass")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "kubeglass.yaml"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// healthz starts a server that answers /healthz, with TLS when cert is
// set, and returns its port.
func healthz(t *testing.T, cert *tls.Certificate) string {
	t.Helper()
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" {
			http.NotFound(w, r)
		}
	}))
	if cert != nil {
		srv.TLS = &tls.Config{Certificates: []tls.Certificate{*cert}}
		srv.StartTLS()
	} else {
		srv.Start()
	}
	t.Cleanup(srv.Close)
	u, _ := url.Parse(srv.URL)
	return u.Port()
}

// certFor makes a self-signed certificate for name only, and writes it and
// its key to files.
func certFor(t *testing.T, name string) (tls.Certificate, string, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: name}, DNSNames: []string{name},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	dir := t.TempDir()
	certFile, keyFile := filepath.Join(dir, name+".crt"), filepath.Join(dir, name+".key")
	if err := os.WriteFile(certFile, certPEM, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyFile, keyPEM, 0o600); err != nil {
		t.Fatal(err)
	}
	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		t.Fatal(err)
	}
	return pair, certFile, keyFile
}

// The health check asks the address the server recorded, which has the
// port it found free or was given in its arguments, which the image's
// HEALTHCHECK doesn't pass.
func TestHealthCheck_AsksTheRecordedAddress(t *testing.T) {
	data := healthCheckHome(t)
	port := healthz(t, nil)
	if err := os.MkdirAll(data, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(data, "url"), []byte("http://localhost:"+port+"/kubeglass/\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := runDockerHealthCheck(); err != nil {
		t.Errorf("server on %s, recorded: %v", port, err)
	}
}

// Without a recorded address, it asks where kubeglass.yaml says the
// server listens.
func TestHealthCheck_ReadsTheConfigFile(t *testing.T) {
	healthCheckHome(t)
	port := healthz(t, nil)
	writeConfigFile(t, "port: "+port+"\n")
	if err := runDockerHealthCheck(); err != nil {
		t.Errorf("port %s in kubeglass.yaml: %v", port, err)
	}
}

// A container gets its config file with -e KUBEGLASS_CONFIG, which the
// image's health check sees too: it asks the port that file gives.
func TestHealthCheck_ReadsTheNamedConfigFile(t *testing.T) {
	healthCheckHome(t)
	port := healthz(t, nil)
	file := filepath.Join(t.TempDir(), "kubeglass.yaml")
	if err := os.WriteFile(file, []byte("port: "+port+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBEGLASS_CONFIG", file)
	if err := runDockerHealthCheck(); err != nil {
		t.Errorf("port %s in KUBEGLASS_CONFIG's file: %v", port, err)
	}
}

// Over TLS it trusts the certificate the server is configured with,
// whatever name that is for: the check dials localhost. Another
// certificate fails it.
func TestHealthCheck_TLSWithTheServersCertificate(t *testing.T) {
	healthCheckHome(t)
	cert, certFile, keyFile := certFor(t, "kubeglass.example.com")
	port := healthz(t, &cert)
	t.Setenv("KUBEGLASS_PORT", port)
	t.Setenv("KUBEGLASS_TLS_ENABLED", "true")
	t.Setenv("KUBEGLASS_TLS_CERT", certFile)
	t.Setenv("KUBEGLASS_TLS_KEY", keyFile)
	if err := runDockerHealthCheck(); err != nil {
		t.Errorf("a certificate for kubeglass.example.com: %v", err)
	}
	_, otherCert, otherKey := certFor(t, "other.example.com")
	t.Setenv("KUBEGLASS_TLS_CERT", otherCert)
	t.Setenv("KUBEGLASS_TLS_KEY", otherKey)
	if err := runDockerHealthCheck(); err == nil {
		t.Error("the server's certificate isn't the configured one; want an error")
	}
}

// kubeglass --healthcheck --port N asks port N.
func TestHealthCheck_TakesThePortFlag(t *testing.T) {
	if os.Getenv("KUBEGLASS_TEST_MAIN") != "" {
		os.Args = append([]string{"kubeglass"}, strings.Fields(os.Getenv("KUBEGLASS_TEST_MAIN"))...)
		main()
		return
	}
	healthCheckHome(t)
	port := healthz(t, nil)
	cmd := exec.Command(os.Args[0], "-test.run=^TestHealthCheck_TakesThePortFlag$") //nolint:gosec // the test binary itself
	cmd.Env = append(os.Environ(), "KUBEGLASS_TEST_MAIN=--healthcheck --port "+port)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Errorf("--healthcheck --port %s: %v\n%s", port, err, out)
	}
}

// recordURLFile writes url as the address the server recorded in data.
func recordURLFile(t *testing.T, data, url string) {
	t.Helper()
	if err := os.MkdirAll(data, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(data, "url"), []byte(url+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

// A port given to the check, with --healthcheck --port or KUBEGLASS_PORT,
// is the one it asks, whatever an earlier server recorded. Without one,
// the recorded address comes before kubeglass.yaml's port.
func TestHealthCheck_GivenPortBeatsTheRecordedAddress(t *testing.T) {
	data := healthCheckHome(t)
	port := healthz(t, nil)
	recordURLFile(t, data, "http://localhost:1/")
	t.Setenv("KUBEGLASS_PORT", port)
	if err := runDockerHealthCheck(); err != nil {
		t.Errorf("recorded :1, port %s given: %v", port, err)
	}

	_ = os.Unsetenv("KUBEGLASS_PORT")
	recordURLFile(t, data, "http://localhost:"+port+"/")
	writeConfigFile(t, "port: 1\n")
	if err := runDockerHealthCheck(); err != nil {
		t.Errorf("recorded :%s, port 1 in kubeglass.yaml: %v", port, err)
	}
}

// A kubeglass.yaml that no longer validates, edited since the server
// started, doesn't fail the check while the server answers at the address
// it recorded. With nothing there, the check fails and says why.
func TestHealthCheck_InvalidConfigAsksTheRecordedAddress(t *testing.T) {
	data := healthCheckHome(t)
	port := healthz(t, nil)
	writeConfigFile(t, "rate_limit: -1\n")
	recordURLFile(t, data, "http://localhost:"+port+"/")
	if err := runDockerHealthCheck(); err != nil {
		t.Errorf("server on the recorded :%s, invalid kubeglass.yaml: %v", port, err)
	}
	recordURLFile(t, data, "http://localhost:1/")
	if err := runDockerHealthCheck(); err == nil || !strings.Contains(err.Error(), "configuration") {
		t.Errorf("nothing on the recorded :1, invalid kubeglass.yaml: %v; want an error about the configuration", err)
	}
}
