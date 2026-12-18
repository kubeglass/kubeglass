// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"k8s.io/client-go/rest"
)

// postWithin sends body to path with a request deadline of d from now, as
// the server's timeout middleware gives it.
func postWithin(t *testing.T, r http.Handler, path, body string, d time.Duration) (*httptest.ResponseRecorder, ConnectResult) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), d)
	defer cancel()
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body)).WithContext(ctx)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	var out struct{ Data ConnectResult }
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec, out.Data
}

// Servers whose check can't end before the request's deadline are added
// unchecked, and the answer says so, rather than the request being cut
// off while it checks them.
func TestConnect_BulkFitsItsDeadline(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	r := connectRouter(t)
	body := `{"clusterList":"https://127.0.0.1:1\ttok1\nhttps://127.0.0.1:2\ttok2","namePrefix":"late-"}`
	rec, got := postWithin(t, r, "/api/v1/connect/bulk", body, answerMargin+probeTimeout-time.Second)
	if rec.Code != http.StatusOK || len(got.Clusters) != 2 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	for _, c := range got.Clusters {
		if c.Status != "unknown" || !strings.Contains(c.StatusMessage, "no time left") {
			t.Errorf("%s: %s %q, want unchecked", c.Server, c.Status, c.StatusMessage)
		}
	}
	if !strings.Contains(got.Message, "2 weren't checked in time") {
		t.Errorf("message %q", got.Message)
	}

	// With time to spare, each is checked.
	rec, got = postWithin(t, r, "/api/v1/connect/bulk", strings.Replace(body, "late-", "checked-", 1), time.Minute)
	if rec.Code != http.StatusOK || len(got.Clusters) != 2 || got.Clusters[0].Status != "error" {
		t.Errorf("%d %+v", rec.Code, got.Clusters)
	}
}

// fakeBootstrapAPI is an API server that takes the bootstrap's objects and
// hands out the token Secret's token, recording what was made.
func fakeBootstrapAPI(t *testing.T) (*httptest.Server, func() []string) {
	t.Helper()
	var mu sync.Mutex
	var made []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost:
			mu.Lock()
			made = append(made, r.URL.Path)
			mu.Unlock()
			kind, version := map[string]string{
				"namespaces": "Namespace", "serviceaccounts": "ServiceAccount", "secrets": "Secret",
				"clusterroles": "ClusterRole", "clusterrolebindings": "ClusterRoleBinding",
			}[path.Base(r.URL.Path)], "v1"
			if strings.HasPrefix(r.URL.Path, "/apis/rbac") {
				version = "rbac.authorization.k8s.io/v1"
			}
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, `{"kind":"`+kind+`","apiVersion":"`+version+`","metadata":{"name":"made"}}`)
		case r.URL.Path == "/api/v1/namespaces/kubeglass-system/secrets/kubeglass-agent-token":
			_, _ = io.WriteString(w, `{"kind":"Secret","apiVersion":"v1","metadata":{"name":"kubeglass-agent-token"},"data":{"token":"bG9uZy1saXZlZA=="}}`)
		case r.URL.Path == "/version":
			_, _ = io.WriteString(w, `{"major":"1","minor":"37","gitVersion":"v1.37.0"}`)
		default:
			_, _ = io.WriteString(w, `{"kind":"NamespaceList","apiVersion":"v1","metadata":{},"items":[]}`)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), made...)
	}
}

// A bootstrap runs to its end apart from its request: a request that ends
// (the browser went away, a proxy stopped waiting) leaves no
// ServiceAccount without its binding or token.
func TestConnect_BootstrapOutlivesItsRequest(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	srv, made := fakeBootstrapAPI(t)
	r := connectRouter(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/connect/bootstrap",
		strings.NewReader(`{"clusterList":"`+srv.URL+`\ttok","namePrefix":"gone-"}`)).WithContext(ctx)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	var out struct{ Data ConnectResult }
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if rec.Code != http.StatusOK || len(out.Data.Clusters) != 1 || out.Data.Clusters[0].Status != "connected" {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	want := []string{
		"/api/v1/namespaces",
		"/api/v1/namespaces/kubeglass-system/serviceaccounts",
		"/apis/rbac.authorization.k8s.io/v1/clusterroles",
		"/apis/rbac.authorization.k8s.io/v1/clusterrolebindings",
		"/apis/rbac.authorization.k8s.io/v1/clusterrolebindings",
		"/api/v1/namespaces/kubeglass-system/secrets",
		// The check asks who the token is; a review stores nothing.
		"/apis/authentication.k8s.io/v1/selfsubjectreviews",
	}
	if got := made(); strings.Join(got, " ") != strings.Join(want, " ") {
		t.Errorf("made %v, want %v", got, want)
	}
}

// A cluster whose bootstrap can't end before the request's deadline isn't
// started, so none is left half made when the request ends.
func TestConnect_BootstrapFitsItsDeadline(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	srv, made := fakeBootstrapAPI(t)
	r := connectRouter(t)
	rec, got := postWithin(t, r, "/api/v1/connect/bootstrap", `{"clusterList":"`+srv.URL+`\ttok","namePrefix":"late-"}`,
		answerMargin+bootstrapClusterTimeout-time.Second)
	if rec.Code != http.StatusOK || len(got.Clusters) != 1 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if c := got.Clusters[0]; c.Status != "unknown" || !strings.Contains(c.StatusMessage, "run the bootstrap again") {
		t.Errorf("cluster %+v", c)
	}
	if !strings.Contains(got.Message, "1 weren't started") || len(made()) != 0 {
		t.Errorf("message %q, made %v", got.Message, made())
	}
}

// testKubeconfig is a kubeconfig with a context, cluster and token user for
// each of servers, named prefix0, prefix1 and so on.
func testKubeconfig(prefix string, servers ...string) string {
	var b strings.Builder
	b.WriteString("apiVersion: v1\nkind: Config\nclusters:\n")
	for i, s := range servers {
		fmt.Fprintf(&b, "- name: %s%d\n  cluster:\n    server: %s\n", prefix, i, s)
	}
	b.WriteString("users:\n")
	for i := range servers {
		fmt.Fprintf(&b, "- name: %s%d\n  user:\n    token: tok\n", prefix, i)
	}
	b.WriteString("contexts:\n")
	for i := range servers {
		fmt.Fprintf(&b, "- name: %s%d\n  context:\n    cluster: %s%d\n    user: %s%d\n", prefix, i, prefix, i, prefix, i)
	}
	return b.String()
}

// An import checks its contexts at the same time: one after the other, a
// few slow or unreachable servers outlasted the request, which then said
// the import failed though the contexts were merged.
func TestConnect_KubeconfigChecksItsContextsAtOnce(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	// Each /version waits until all four checks have asked: one after the
	// other, the first would wait out its client's timeout and fail. No
	// clock decides it, so a busy machine can't either.
	const checks = 4
	var mu sync.Mutex
	asked := 0
	all := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/version" {
			mu.Lock()
			if asked++; asked == checks {
				close(all)
			}
			mu.Unlock()
			select {
			case <-all:
			case <-r.Context().Done():
				return
			}
			_, _ = io.WriteString(w, `{"major":"1","minor":"37","gitVersion":"v1.37.0"}`)
			return
		}
		_, _ = io.WriteString(w, `{"kind":"NamespaceList","apiVersion":"v1","metadata":{},"items":[]}`)
	}))
	defer srv.Close()
	r := connectRouter(t)
	// Names of their own, as the package's tests share a kubeconfig.
	prefix := fmt.Sprintf("slow-%d-", time.Now().UnixNano())
	body, _ := json.Marshal(map[string]string{"kubeconfig": testKubeconfig(prefix, srv.URL, srv.URL, srv.URL, srv.URL)})
	rec, got := postWithin(t, r, "/api/v1/connect/kubeconfig", string(body), time.Minute)
	if rec.Code != http.StatusOK || len(got.Clusters) != checks {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	for i, c := range got.Clusters {
		if c.Status != "connected" || c.Name != fmt.Sprintf("%s%d", prefix, i) || c.Method != "kubeconfig" {
			t.Errorf("cluster %d: %+v, want it connected: the checks didn't run at once", i, c)
		}
	}
}

// Each import adds what it can't check before its deadline unchecked, and
// says so, as a bulk connect does.
func TestConnect_ImportsFitTheirDeadline(t *testing.T) {
	// It writes the kubeconfig: its own, not the one parallel tests read.
	ownKubeconfig(t)
	r := connectRouter(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "config"), []byte(testKubeconfig("dir-", "https://127.0.0.1:1", "https://127.0.0.1:2")), 0o600); err != nil {
		t.Fatal(err)
	}
	kubeconfig, _ := json.Marshal(map[string]string{"kubeconfig": testKubeconfig("one-", "https://127.0.0.1:1", "https://127.0.0.1:2")})
	multi, _ := json.Marshal(map[string][]string{"kubeconfigs": {testKubeconfig("multi-", "https://127.0.0.1:1", "https://127.0.0.1:2")}})
	directory, _ := json.Marshal(map[string]string{"path": dir})
	for path, body := range map[string][]byte{
		"/api/v1/connect/kubeconfig":       kubeconfig,
		"/api/v1/connect/multi-kubeconfig": multi,
		"/api/v1/connect/directory":        directory,
	} {
		rec, got := postWithin(t, r, path, string(body), answerMargin+probeTimeout-time.Second)
		if rec.Code != http.StatusOK || len(got.Clusters) != 2 {
			t.Errorf("%s: %d %s", path, rec.Code, rec.Body)
			continue
		}
		for _, c := range got.Clusters {
			if c.Status != "unknown" || c.StatusMessage != notCheckedLate {
				t.Errorf("%s: %s is %s %q, want unchecked", path, c.Name, c.Status, c.StatusMessage)
			}
		}
		if !strings.Contains(got.Message, "2 weren't checked in time") {
			t.Errorf("%s: message %q", path, got.Message)
		}
	}
}

// A check ends with its context: the version request took no context and
// waited for the client's own timeout.
func TestValidateAndProbeEndsWithItsContext(t *testing.T) {
	t.Parallel()
	stuck := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-stuck:
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	defer close(stuck)
	_, ch := connectRouterAndHandler(t)
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	began := time.Now()
	if _, err := ch.validateAndProbe(ctx, &rest.Config{Host: srv.URL, BearerToken: "tok"}, "stuck", srv.URL, "default"); err == nil {
		t.Error("a server that never answers passed the check")
	}
	if took := time.Since(began); took > 3*time.Second {
		t.Errorf("the check took %s after its context ended", took)
	}
}
