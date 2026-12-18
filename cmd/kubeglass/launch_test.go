// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/version"
)

// busyPort holds a port open with handler (or a bare listener when nil) and
// returns the port.
func busyPort(t *testing.T, handler http.Handler) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	if handler == nil {
		t.Cleanup(func() { _ = ln.Close() })
	} else {
		srv := httptest.NewUnstartedServer(handler)
		srv.Listener = ln
		srv.Start()
		t.Cleanup(srv.Close)
	}
	return ln.Addr().(*net.TCPAddr).Port
}

func localConfig(port int) *config.AppConfig {
	return &config.AppConfig{Port: port, AuthMode: "local", BindAddress: "127.0.0.1"}
}

func TestListenMovesToNextFreePort(t *testing.T) {
	port := busyPort(t, nil)
	cfg := localConfig(port)

	ln, err := listen(context.Background(), cfg, false)
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	if cfg.Port <= port || cfg.Port > port+portSearchRange {
		t.Fatalf("cfg.Port = %d, want a port after %d", cfg.Port, port)
	}
	if got := ln.Addr().(*net.TCPAddr).Port; got != cfg.Port {
		t.Fatalf("listening on %d, cfg.Port = %d", got, cfg.Port)
	}
}

func TestListenKeepsChosenPort(t *testing.T) {
	port := busyPort(t, nil)
	cfg := localConfig(port)

	_, err := listen(context.Background(), cfg, true)
	if err == nil || !strings.Contains(err.Error(), "in use by another program") {
		t.Fatalf("err = %v, want a port-in-use error", err)
	}
	if cfg.Port != port {
		t.Fatalf("cfg.Port changed to %d", cfg.Port)
	}
}

func TestListenFindsRunningKubeGlass(t *testing.T) {
	port := busyPort(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set(version.HTTPHeader, "v1.0.0")
	}))

	_, err := listen(context.Background(), localConfig(port), false)
	if !errors.Is(err, errAlreadyRunning) {
		t.Fatalf("err = %v, want errAlreadyRunning", err)
	}
}

// kubeGlassOn answers as a KubeGlass does, in demo mode or not.
func kubeGlassOn(demo bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(version.HTTPHeader, "v1.0.0")
		if r.URL.Path == "/api/v1/demo-config" {
			_, _ = fmt.Fprintf(w, `{"demoMode":%t}`, demo)
		}
	})
}

// kubeglass --demo beside a KubeGlass on a cluster, on the default port,
// starts the demo on the next port rather than open the other one; a
// KubeGlass on a cluster beside a demo does the same. The same kind
// running is opened, as before.
func TestListen_DemoAndClusterAreNotTheSameKubeGlass(t *testing.T) {
	for _, c := range []struct {
		running, starting, opened bool
	}{
		{running: false, starting: true},
		{running: true, starting: false},
		{running: true, starting: true, opened: true},
		{running: false, starting: false, opened: true},
	} {
		port := busyPort(t, kubeGlassOn(c.running))
		cfg := localConfig(port)
		cfg.DemoMode = c.starting
		ln, err := listen(context.Background(), cfg, false)
		if c.opened {
			if !errors.Is(err, errAlreadyRunning) {
				t.Errorf("demo %v beside demo %v: err = %v, want errAlreadyRunning", c.starting, c.running, err)
			}
			continue
		}
		if err != nil {
			t.Fatalf("demo %v beside demo %v: %v", c.starting, c.running, err)
		}
		_ = ln.Close()
		if cfg.Port == port {
			t.Errorf("demo %v beside demo %v: kept port %d", c.starting, c.running, port)
		}
	}

	port := busyPort(t, kubeGlassOn(false))
	cfg := localConfig(port)
	cfg.DemoMode = true
	if _, err := listen(context.Background(), cfg, true); err == nil || !strings.Contains(err.Error(), "in use by a KubeGlass on a cluster") {
		t.Errorf("--demo --port %d beside a KubeGlass on a cluster: err = %v", port, err)
	}
}

func TestDescribeContexts(t *testing.T) {
	ctx := func(name string, current bool) k8s.ContextInfo {
		return k8s.ContextInfo{Name: name, IsCurrent: current}
	}
	tests := []struct {
		in   []k8s.ContextInfo
		want string
	}{
		{[]k8s.ContextInfo{ctx("t", false), ctx("colima", false), ctx("mk", true)}, "mk (current), colima, t"},
		{[]k8s.ContextInfo{ctx("b", false), ctx("a", false)}, "a, b"},
		{
			[]k8s.ContextInfo{ctx("a", false), ctx("b", false), ctx("c", false), ctx("d", false), ctx("e", false), ctx("f", true), ctx("g", false)},
			"f (current), a, b, c, d and 2 more",
		},
	}
	for _, tt := range tests {
		if got := describeContexts(tt.in); got != tt.want {
			t.Errorf("describeContexts() = %q, want %q", got, tt.want)
		}
	}
}

// A second KubeGlass with its own data directory records its address
// there and leaves ~/.kubeglass/url to the one that is still running, and
// `kubeglass mcp` finds each by its data directory.
func TestRecordURLKeepsEachInstancesAddress(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	live := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set(version.HTTPHeader, "test")
	}))
	defer live.Close()
	first, second := live.URL+"/", "http://localhost:1/"
	dirA, dirB := filepath.Join(home, "a"), filepath.Join(home, "b")

	forgetA := recordURL(first, dirA)
	forgetB := recordURL(second, dirB)
	if got := readURLFile(sharedURLFile()); got != live.URL {
		t.Errorf("~/.kubeglass/url = %q, want the running first instance's %q", got, live.URL)
	}
	if got := readURLFile(dataDirURLFile(dirB)); got != "http://localhost:1" {
		t.Errorf("the second instance's url file = %q", got)
	}
	t.Setenv("KUBEGLASS_DATA_DIR", dirB)
	if got := recordedURL(); got != "http://localhost:1" {
		t.Errorf("mcp with the second's data dir finds %q", got)
	}
	t.Setenv("KUBEGLASS_DATA_DIR", "")
	if got := recordedURL(); got != live.URL {
		t.Errorf("mcp with the default data dir finds %q, want the shared file's", got)
	}

	// Stopping the second leaves the first's records alone.
	forgetB()
	if _, err := os.Stat(dataDirURLFile(dirB)); !os.IsNotExist(err) {
		t.Errorf("the second's url file is still there: %v", err)
	}
	if readURLFile(sharedURLFile()) != live.URL || readURLFile(dataDirURLFile(dirA)) != live.URL {
		t.Error("the first's records went with the second")
	}

	// Once the first stops answering, the next one may take the shared file.
	live.Close()
	forgetC := recordURL(second, dirB)
	defer forgetC()
	if got := readURLFile(sharedURLFile()); got != "http://localhost:1" {
		t.Errorf("~/.kubeglass/url = %q after the first stopped, want the new one's", got)
	}
	forgetA()
	if got := readURLFile(sharedURLFile()); got != "http://localhost:1" {
		t.Errorf("stopping the first removed the new one's record: %q", got)
	}
}

func TestDescribeStartNote(t *testing.T) {
	for _, tt := range []struct {
		note k8s.StartNote
		want string
	}{
		{
			k8s.StartNote{Context: "work", Problem: "the client certificate ~/.kube/work.crt doesn't exist", Started: "colima"},
			"The kubeconfig's current context work can't be used: the client certificate ~/.kube/work.crt doesn't exist. KubeGlass started on colima.",
		},
		{
			k8s.StartNote{Context: "gone", Problem: "it isn't in the kubeconfig", Started: "colima"},
			"The kubeconfig's current context gone can't be used: it isn't in the kubeconfig. KubeGlass started on colima.",
		},
		{
			k8s.StartNote{Problem: "the kubeconfig has no current context", Started: "colima"},
			"The kubeconfig has no current context; KubeGlass started on colima. kubectl has none either.",
		},
	} {
		if got := describeStartNote(&tt.note); got != tt.want {
			t.Errorf("describeStartNote(%+v) = %q, want %q", tt.note, got, tt.want)
		}
	}
}

// The url file is replaced in one step, not truncated and written again:
// kubeglass mcp reads it before each call, and a read between the two
// would find it empty and go to localhost:8090 for that call.
func TestRecordURL_ReplacesTheFileInOneStep(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	data := filepath.Join(home, "data")
	if err := os.MkdirAll(data, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(data, "url")
	if err := os.WriteFile(path, []byte("http://localhost:1/\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	reader, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	forget := recordURL("http://localhost:2/", data)
	defer forget()
	old, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	// On Windows a rename over a file open elsewhere fails, and the file
	// is written in place instead (TestRecordURL_RenameFails).
	if runtime.GOOS != "windows" && string(old) != "http://localhost:1/\n" {
		t.Errorf("the file a reader had open became %q: it was rewritten in place", old)
	}
	if got := readURLFile(path); got != "http://localhost:2" {
		t.Errorf("url file = %q, want http://localhost:2", got)
	}
	if left, _ := filepath.Glob(filepath.Join(data, "url.*")); len(left) > 0 {
		t.Errorf("temporary files left: %v", left)
	}
}

// Where the rename fails, as on Windows while another program has the url
// file open, the address is still recorded: written in place, as before.
func TestRecordURL_RenameFails(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	data := filepath.Join(home, "data")
	if err := os.MkdirAll(data, 0o700); err != nil {
		t.Fatal(err)
	}
	prev := renameURLFile
	renameURLFile = func(string, string) error { return os.ErrPermission }
	t.Cleanup(func() { renameURLFile = prev })
	forget := recordURL("http://localhost:3/", data)
	defer forget()
	if got := readURLFile(filepath.Join(data, "url")); got != "http://localhost:3" {
		t.Errorf("url file = %q, want http://localhost:3", got)
	}
	if left, _ := filepath.Glob(filepath.Join(data, "url.*")); len(left) > 0 {
		t.Errorf("temporary files left: %v", left)
	}
}
