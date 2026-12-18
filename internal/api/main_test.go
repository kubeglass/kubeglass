// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestMain points KUBECONFIG at a throwaway file so tests that load or merge
// kubeconfigs never read or modify the developer's ~/.kube/config.
func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "kubeglass-api-test-")
	if err != nil {
		panic(err)
	}
	shared := filepath.Join(dir, "config")
	_ = os.Setenv("KUBECONFIG", shared)
	code := m.Run()
	// No test writes it: clientcmd rewrites the file in place, so a
	// parallel test listing contexts could read it half written (and
	// answer 500). A test that writes the kubeconfig uses ownKubeconfig.
	if _, err := os.Stat(shared); err == nil && code == 0 {
		fmt.Fprintln(os.Stderr, "a test wrote the kubeconfig the parallel tests read: give it its own with ownKubeconfig")
		code = 1
	}
	_ = os.RemoveAll(dir)
	os.Exit(code)
}

// ownKubeconfig points KUBECONFIG at a file of t's own, for a test that
// writes the kubeconfig (an import, a context's removal). clientcmd
// rewrites the file in place, so a parallel test reading the shared one
// meanwhile could find it half written. t runs with the sequential tests,
// as t.Setenv wants.
func ownKubeconfig(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config")
	t.Setenv("KUBECONFIG", path)
	return path
}

// offline is s with the made-up API server addresses tests use
// (10.0.0.1:6443, 10.0.0.2:6443, https://mk:6443, https://test:6443) at a
// local port nothing listens on: the test sends nothing to the network,
// asks the machine's DNS nothing, and its connections fail at once.
func offline(t *testing.T, s string) string {
	t.Helper()
	srv := httptest.NewServer(http.NotFoundHandler())
	addr := srv.Listener.Addr().String()
	srv.Close()
	return strings.NewReplacer("10.0.0.1:6443", addr, "10.0.0.2:6443", addr, "//mk:6443", "//"+addr, "//test:6443", "//"+addr).Replace(s)
}
