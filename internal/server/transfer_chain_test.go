// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/tools/remotecommand"

	"github.com/kubeglass/kubeglass/internal/api"
	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
)

// podExec stands in for a pod's commands: the upload check answers cat,
// and a write reads its stdin to the end.
type podExec struct{ received atomic.Int64 }

func (p *podExec) executor(_, _ string, opts *corev1.PodExecOptions) (remotecommand.Executor, error) {
	return execFunc(func(_ context.Context, o remotecommand.StreamOptions) error {
		if strings.Contains(opts.Command[2], "command -v tar") {
			_, err := io.WriteString(o.Stdout, "cat\n")
			return err
		}
		n, err := io.Copy(io.Discard, o.Stdin)
		p.received.Add(n)
		return err
	}), nil
}

type execFunc func(context.Context, remotecommand.StreamOptions) error

func (f execFunc) Stream(o remotecommand.StreamOptions) error { return f(context.Background(), o) }
func (f execFunc) StreamWithContext(ctx context.Context, o remotecommand.StreamOptions) error {
	return f(ctx, o)
}

// chainServer is the server as NewServer builds it, with every API
// middleware, behind an HTTP server with its read timeouts.
func chainServer(t *testing.T) (*Server, *httptest.Server, *podExec) {
	t.Helper()
	cs := fake.NewSimpleClientset()
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.RegisterTestClusterClient(km, "", cs, nil)
	cfg := &config.AppConfig{
		AuthMode:           "local",
		Environment:        "development",
		DataDir:            t.TempDir(),
		RateLimit:          100,
		RateBurst:          200,
		MaxRequestBodySize: 1 << 20,
		MaxDynamicBodySize: 5 << 20,
	}
	s, err := NewServer(cfg, km, nil, nil)
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = s.Shutdown(ctx)
	})
	s.RegisterRoutes()
	pods := &podExec{}
	s.apiHandler.SetPodExecutor(pods.executor)
	srv := httptest.NewUnstartedServer(s.router)
	srv.Config.ReadTimeout = s.httpServer.ReadTimeout
	srv.Config.ReadHeaderTimeout = s.httpServer.ReadHeaderTimeout
	srv.Start()
	t.Cleanup(srv.Close)
	return s, srv, pods
}

// trickle sends size bytes over about d.
type trickle struct {
	left  int
	chunk int
	pause time.Duration
}

func (tr *trickle) Read(p []byte) (int, error) {
	if tr.left == 0 {
		return 0, io.EOF
	}
	time.Sleep(tr.pause)
	n := min(len(p), tr.chunk, tr.left)
	tr.left -= n
	return n, nil
}

// An upload larger than the API's body limit, whose body takes longer than
// the server's read timeout to arrive, gets through auth, CSRF, the audit
// log and the rest of the real chain, and is written whole.
func TestFileUpload_ThroughTheWholeChain(t *testing.T) {
	if testing.Short() {
		t.Skip("takes longer than the server's read timeout")
	}
	t.Parallel()
	_, srv, pods := chainServer(t)
	const size = 2 << 20
	steps := 40
	body := &trickle{left: size, chunk: size / steps, pause: (serverReadTimeout + 2*time.Second) / time.Duration(steps)}
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/namespaces/default/pods/web-1/files/upload?container=app&path=/tmp&name=big.bin", body)
	req.ContentLength = size
	req.Header.Set("X-Requested-With", "XMLHttpRequest")
	start := time.Now()
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	defer resp.Body.Close()
	answer, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("upload: status %d, %s", resp.StatusCode, answer)
	}
	if took := time.Since(start); took < serverReadTimeout {
		t.Fatalf("the upload took %v, not past the read timeout", took)
	}
	if got := pods.received.Load(); got != size {
		t.Errorf("the pod got %d bytes, want %d", got, size)
	}

	// The audit log has it.
	resp, err = srv.Client().Get(srv.URL + "/api/v1/audit/events")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var events struct {
		Events []struct {
			Action  string
			Details map[string]string
		} `json:"events"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&events); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, e := range events.Events {
		found = found || (e.Action == "upload" && e.Details["file"] == "/tmp/big.bin" && e.Details["sha256"] != "")
	}
	if !found {
		t.Errorf("no audited upload in %+v", events.Events)
	}
}

// Only the upload route itself skips the API's body limit and timeout,
// and only manifests get the larger limit; near misses keep both.
func TestFileTransferRoutes_OnlyTheRoutesThemselves(t *testing.T) {
	t.Parallel()
	s, srv, _ := chainServer(t)
	isUpload := routedTo(s.apiMux, api.FileUploadPattern)
	isTransfer := routedTo(s.apiMux, api.FileUploadPattern, api.FileDownloadPattern)
	isManifest := routedTo(s.apiMux, api.YAMLApplyPatterns...)
	for _, tc := range []struct {
		method, path             string
		upload, transfer, manife bool
	}{
		{"POST", "/api/v1/namespaces/a/pods/b/files/upload", true, true, false},
		{"GET", "/api/v1/namespaces/a/pods/b/files/download", false, true, false},
		{"POST", "/api/v1/namespaces/a/pods/b/files/upload/", false, false, false},
		{"POST", "/api/v1/namespaces/a/pods/b/files%2Fupload", false, false, false},
		{"POST", "/api/v1/namespaces/a/pods/b%2Ffiles/upload", false, false, false},
		{"PUT", "/api/v1/namespaces/a/pods/b/files/upload", false, false, false},
		{"POST", "/api/v1/namespaces/a/pods/b/files", false, false, false},
		{"POST", "/api/v1/namespaces/a/pods/b/eviction", false, false, false},
		{"POST", "/api/v1/apply", false, false, true},
		{"PUT", "/api/v1/namespaces/a/secrets/b/yaml", false, false, true},
		{"POST", "/api/v1/search", false, false, false},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		if got := [3]bool{isUpload(req), isTransfer(req), isManifest(req)}; got != [3]bool{tc.upload, tc.transfer, tc.manife} {
			t.Errorf("%s %s: upload, transfer, manifest = %v, want %v", tc.method, tc.path, got, [3]bool{tc.upload, tc.transfer, tc.manife})
		}
	}

	// Through the chain: a 2 MiB manifest passes the body limit (and
	// fails later, as no YAML), a 6 MiB one gets 413.
	send := func(n int) (int, string) {
		yaml := "# " + strings.Repeat("x", n)
		body, _ := json.Marshal(map[string]string{"yaml": yaml})
		req, _ := http.NewRequest(http.MethodPut, srv.URL+"/api/v1/namespaces/default/configmaps/cfg/yaml", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		answer, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(answer)
	}
	if code, answer := send(2 << 20); code == http.StatusRequestEntityTooLarge || strings.Contains(answer, "must be JSON") {
		t.Errorf("a 2 MiB manifest: %d %s", code, answer)
	}
	if code, answer := send(6 << 20); code != http.StatusRequestEntityTooLarge {
		t.Errorf("a 6 MiB manifest: %d %s, want 413", code, answer)
	}
}
