// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/config"
)

// The page's connection check asks /api/v1/cluster/reach every few
// seconds, on the setup screen too. A 503 there logged an error in the
// browser's console for each check; the setup server answers it, saying
// it waits for a cluster, as the page's check reads an answer: the server
// is up.
func TestSetup_ClusterReachAnswers(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	kubeconfigAt(t, "")
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	cfg := &config.AppConfig{AuthMode: "local", Port: ln.Addr().(*net.TCPAddr).Port, DataDir: filepath.Join(home, "data")}
	ui := newAnnouncer(cfg, runOptions{}, "", nil)
	ui.out = io.Discard
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := waitForCluster(ctx, cfg, ln, ui, errors.New("no kubeconfig"))
		done <- err
	}()
	t.Cleanup(func() { cancel(); <-done })

	url := "http://" + ln.Addr().String() + "/api/v1/cluster/reach"
	var resp *http.Response
	for range 50 {
		if resp, err = http.Get(url); err == nil { //nolint:gosec,noctx // the test's own server
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Errorf("GET /api/v1/cluster/reach in setup mode: HTTP %d, want 200", resp.StatusCode)
	}
}
