// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"os"
	"path/filepath"
	"testing"
)

// TestMain points KUBECONFIG at a throwaway file so tests that load or merge
// kubeconfigs never read or modify the developer's ~/.kube/config.
func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "kubeglass-server-test-")
	if err != nil {
		panic(err)
	}
	_ = os.Setenv("KUBECONFIG", filepath.Join(dir, "config"))
	code := m.Run()
	_ = os.RemoveAll(dir)
	os.Exit(code)
}
