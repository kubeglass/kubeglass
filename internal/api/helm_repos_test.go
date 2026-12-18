// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gofrs/flock"
	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	repo "helm.sh/helm/v4/pkg/repo/v1"
)

func TestListHelmRepos(t *testing.T) {
	dir := t.TempDir()
	cache := filepath.Join(dir, "cache")
	if err := os.MkdirAll(cache, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HELM_REPOSITORY_CONFIG", filepath.Join(dir, "repositories.yaml"))
	t.Setenv("HELM_REPOSITORY_CACHE", cache)
	router := testHelmSDKRouter()

	list := func(query string) []HelmRepo {
		t.Helper()
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/helm/repos"+query, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d: %s", rec.Code, rec.Body)
		}
		if strings.Contains(rec.Body.String(), "s3cret") {
			t.Fatalf("response has a password: %s", rec.Body)
		}
		var body struct{ Data []HelmRepo }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body.Data
	}

	if got := list(""); len(got) != 0 {
		t.Fatalf("no repositories file: got %v", got)
	}

	repos := `apiVersion: ""
generated: "0001-01-01T00:00:00Z"
repositories:
- name: podinfo
  url: https://stefanprodan.github.io/podinfo
- name: private
  url: https://me:s3cret@charts.example.com/stable
  username: me
  password: s3cret
`
	if err := os.WriteFile(filepath.Join(dir, "repositories.yaml"), []byte(repos), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cache, "podinfo-charts.txt"), []byte("podinfo\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	got := list("")
	if len(got) != 2 || got[0].Name != "podinfo" || got[1].URL != "https://charts.example.com/stable" {
		t.Fatalf("got %+v", got)
	}
	if got := list("?chart=podinfo"); len(got) != 1 || got[0].Name != "podinfo" {
		t.Fatalf("chart=podinfo: got %+v", got)
	}
	if got := list("?chart=pod"); len(got) != 0 {
		t.Fatalf("a partial name matched: %+v", got)
	}
}

// redirectCharts sends every chart download to srv, whatever the host,
// so repositories at .invalid hosts (which pass the address check without
// a network) answer. Tests that call it must not run in parallel.
func redirectCharts(t *testing.T, srv *httptest.Server) {
	t.Helper()
	old := helmBaseTransport
	helmBaseTransport = func() *http.Transport {
		return &http.Transport{
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
			},
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // G402: the test server's certificate
		}
	}
	t.Cleanup(func() { helmBaseTransport = old })
}

// Add repository refuses a name another URL has, keeps an existing
// entry's credentials, writes the index where HELM_REPOSITORY_CACHE says,
// leaves a file it can't read alone, and loses no add made at the same time.
func TestAddHelmRepo(t *testing.T) {
	var mu sync.Mutex
	auth := map[string]string{}
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, pass, _ := r.BasicAuth()
		mu.Lock()
		auth[r.URL.Path] = user + ":" + pass
		mu.Unlock()
		_, _ = io.WriteString(w, podinfoIndex("podinfo-6.15.0.tgz"))
	}))
	defer srv.Close()
	redirectCharts(t, srv)
	dir := t.TempDir()
	repoFile := filepath.Join(dir, "config", "repositories.yaml")
	cache := filepath.Join(dir, "repo-cache")
	t.Setenv("HELM_REPOSITORY_CONFIG", repoFile)
	t.Setenv("HELM_REPOSITORY_CACHE", cache)
	t.Setenv("HELM_CACHE_HOME", filepath.Join(dir, "helm-cache"))
	r := testHelmSDKRouter()
	add := func(name, url string) *httptest.ResponseRecorder {
		return apiPost(t, r, "/api/v1/helm/repos", `{"name":"`+name+`","url":"`+url+`"}`)
	}
	entries := func() map[string]*repo.Entry {
		t.Helper()
		f, err := repo.LoadFile(repoFile)
		if err != nil {
			t.Fatal(err)
		}
		out := map[string]*repo.Entry{}
		for _, e := range f.Repositories {
			out[e.Name] = e
		}
		return out
	}

	if rec := add("stable", "https://charts.invalid/stable"); rec.Code != http.StatusCreated {
		t.Fatalf("add: %d %s", rec.Code, rec.Body)
	}
	if _, err := os.Stat(filepath.Join(cache, "stable-index.yaml")); err != nil {
		t.Errorf("the index isn't in HELM_REPOSITORY_CACHE: %v", err)
	}
	if info, err := os.Stat(repoFile); err != nil || info.Mode().Perm() != 0o600 {
		t.Errorf("repositories file: %v, %v", info, err)
	}

	// A mirror with credentials, as helm repo add --username makes it.
	f, _ := repo.LoadFile(repoFile)
	f.Update(&repo.Entry{Name: "mirror", URL: "https://charts.invalid/mirror", Username: "ci", Password: "s3cret"})
	if err := f.WriteFile(repoFile, 0o600); err != nil {
		t.Fatal(err)
	}
	rec := add("mirror", "https://charts.invalid/public")
	var body struct{ Error, Message string }
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if rec.Code != http.StatusConflict || body.Error != ErrCodeRepoNameTaken || !strings.Contains(body.Message, "https://charts.invalid/mirror") {
		t.Errorf("another URL under a taken name: %d %s", rec.Code, rec.Body)
	}
	if e := entries()["mirror"]; e.URL != "https://charts.invalid/mirror" || e.Password != "s3cret" {
		t.Errorf("the mirror became %+v", e)
	}
	// The same repository again keeps it, and updates its index with its credentials.
	if rec := add("mirror", "https://charts.invalid/mirror/"); rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "s3cret") {
		t.Errorf("the same repository again: %d %s", rec.Code, rec.Body)
	}
	mu.Lock()
	sent := auth["/mirror/index.yaml"]
	mu.Unlock()
	if e := entries()["mirror"]; e.Password != "s3cret" || sent != "ci:s3cret" {
		t.Errorf("credentials: entry %+v, sent %q", e, sent)
	}
	// Other credentials replace the old ones, kept where the entry keeps
	// them, once the index downloads with them.
	for _, c := range []struct{ name, url, sentTo, want string }{
		{"mirror", "https://ci:n3w@charts.invalid/mirror", "/mirror/index.yaml", "ci:n3w"},
		{"stable", "https://bot:t0ken@charts.invalid/stable", "/stable/index.yaml", "bot:t0ken"},
	} {
		rec := add(c.name, c.url)
		var got struct{ Data map[string]string }
		_ = json.Unmarshal(rec.Body.Bytes(), &got)
		mu.Lock()
		sent := auth[c.sentTo]
		mu.Unlock()
		e := entries()[c.name]
		if user, pass := repoCredentials(e); rec.Code != http.StatusOK || got.Data["status"] != "updated" || user+":"+pass != c.want || sent != c.want {
			t.Errorf("%s with other credentials: %d %s; entry %+v, sent %q", c.name, rec.Code, rec.Body, e, sent)
		}
		if strings.Contains(rec.Body.String(), strings.Split(c.want, ":")[1]) {
			t.Errorf("the answer has the password: %s", rec.Body)
		}
	}
	if e := entries()["mirror"]; e.URL != "https://charts.invalid/mirror" || e.Username != "ci" {
		t.Errorf("the mirror keeps its credentials apart from its URL: %+v", e)
	}
	if e := entries()["stable"]; e.URL != "https://charts.invalid/stable" || e.Username != "bot" || e.Password != "t0ken" {
		t.Errorf("stable keeps its credentials apart from its URL: %+v", e)
	}
	if rec := add("stable", "https://bot:t0ken@charts.invalid/stable"); !strings.Contains(rec.Body.String(), `"exists"`) {
		t.Errorf("the same credentials again: %d %s", rec.Code, rec.Body)
	}

	// Adds at the same time, as two quick-add clicks: none is lost.
	var wg sync.WaitGroup
	for i := range 6 {
		wg.Go(func() {
			if rec := add(fmt.Sprintf("repo-%d", i), fmt.Sprintf("https://charts.invalid/repo-%d", i)); rec.Code != http.StatusCreated {
				t.Errorf("repo-%d: %d %s", i, rec.Code, rec.Body)
			}
		})
	}
	wg.Wait()
	if got := entries(); len(got) != 8 {
		t.Errorf("%d repositories after the adds, want 8: %v", len(got), got)
	}
	if left, _ := filepath.Glob(filepath.Join(dir, "config", ".repositories.yaml.tmp-*")); len(left) != 0 {
		t.Errorf("temporary files left: %v", left)
	}

	// A file Helm can't read stays as it is.
	if err := os.WriteFile(repoFile, []byte("repositories: [unclosed\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if rec := add("other", "https://charts.invalid/other"); rec.Code != http.StatusInternalServerError {
		t.Errorf("an unreadable file: %d %s", rec.Code, rec.Body)
	}
	if b, _ := os.ReadFile(repoFile); string(b) != "repositories: [unclosed\n" {
		t.Errorf("the file was replaced: %s", b)
	}
}

// logBuffer collects log lines from any goroutine.
type logBuffer struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *logBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *logBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// A repository that refuses its credentials (401) leaves no password in the
// logs or the answers: Helm names the index URL in its error, userinfo
// included, for entries that keep their credentials in their URL, as
// KubeGlass added them. New and updated credentials go into the entry's
// username and password, as helm repo add --username keeps them.
func TestHelmRepoPasswordsStayOutOfLogsAndAnswers(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if user, pass, _ := r.BasicAuth(); user != "ci" || pass != "s3cret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = io.WriteString(w, podinfoIndex("podinfo-6.15.0.tgz"))
	}))
	defer srv.Close()
	redirectCharts(t, srv)
	logs := &logBuffer{}
	old := log.Logger
	log.Logger = zerolog.New(logs)
	t.Cleanup(func() { log.Logger = old })
	dir := t.TempDir()
	repoFile := filepath.Join(dir, "repositories.yaml")
	t.Setenv("HELM_REPOSITORY_CONFIG", repoFile)
	t.Setenv("HELM_REPOSITORY_CACHE", filepath.Join(dir, "cache"))
	t.Setenv("HELM_CACHE_HOME", filepath.Join(dir, "helm-cache"))
	legacy := "apiVersion: \"\"\ngenerated: \"0001-01-01T00:00:00Z\"\nrepositories:\n- name: legacy\n  url: https://ci:wr0ngpass@charts.invalid/legacy\n"
	if err := os.WriteFile(repoFile, []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	r := testHelmSDKRouter()
	add := func(name, url string) *httptest.ResponseRecorder {
		return apiPost(t, r, "/api/v1/helm/repos", `{"name":"`+name+`","url":"`+url+`"}`)
	}
	answers := map[string]*httptest.ResponseRecorder{
		"update":            apiPost(t, r, "/api/v1/helm/repos/update?name=legacy", ""),
		"the same again":    add("legacy", "https://ci:wr0ngpass@charts.invalid/legacy"),
		"a new one refused": add("fresh", "https://ci:b4dpass@charts.invalid/fresh"),
	}
	for what, rec := range answers {
		if !strings.Contains(rec.Body.String(), "401") {
			t.Errorf("%s: %d %s, want the 401 named", what, rec.Code, rec.Body)
		}
		for _, pass := range []string{"wr0ngpass", "b4dpass"} {
			if strings.Contains(rec.Body.String(), pass) {
				t.Errorf("%s: the answer has a password: %s", what, rec.Body)
			}
		}
	}

	// The right password replaces the wrong one, apart from the URL.
	if rec := add("legacy", "https://ci:s3cret@charts.invalid/legacy"); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"updated"`) {
		t.Errorf("new credentials: %d %s", rec.Code, rec.Body)
	}
	f, err := repo.LoadFile(repoFile)
	if err != nil {
		t.Fatal(err)
	}
	if e := f.Get("legacy"); e == nil || e.URL != "https://charts.invalid/legacy" || e.Username != "ci" || e.Password != "s3cret" {
		t.Errorf("legacy became %+v", e)
	}
	if f.Has("fresh") {
		t.Error("a repository whose index didn't download was added")
	}
	for _, pass := range []string{"wr0ngpass", "b4dpass", "s3cret"} {
		if strings.Contains(logs.String(), pass) {
			t.Errorf("the log has the password %q:\n%s", pass, logs.String())
		}
	}
	if !strings.Contains(logs.String(), "401") {
		t.Errorf("the log doesn't name the 401:\n%s", logs.String())
	}
}

// A repositories file in a folder KubeGlass can't write, as one mounted from
// a ConfigMap, is said to be read-only, not "another change is in
// progress". A lock another change holds says that.
func TestAddHelmRepoToAReadOnlyOrLockedFile(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root writes to read-only folders")
	}
	dir := filepath.Join(t.TempDir(), "config")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	repoFile := filepath.Join(dir, "repositories.yaml")
	if err := os.WriteFile(repoFile, []byte("apiVersion: \"\"\nrepositories: []\n"), 0o444); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HELM_REPOSITORY_CONFIG", repoFile)
	t.Setenv("HELM_REPOSITORY_CACHE", filepath.Join(t.TempDir(), "cache"))
	r := testHelmSDKRouter()
	add := func() (*httptest.ResponseRecorder, ErrorResponse) {
		ctx, cancel := context.WithTimeout(context.Background(), answerMargin+500*time.Millisecond)
		defer cancel()
		req := httptest.NewRequest(http.MethodPost, "/api/v1/helm/repos", strings.NewReader(`{"name":"stable","url":"https://charts.invalid/stable"}`)).WithContext(ctx)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		var body ErrorResponse
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		return rec, body
	}

	// Another change holds the lock all the time the request has.
	held := flock.New(filepath.Join(dir, "repositories.lock"))
	if ok, err := held.TryLock(); !ok || err != nil {
		t.Fatalf("lock: %v %v", ok, err)
	}
	if rec, body := add(); rec.Code != http.StatusServiceUnavailable || !strings.Contains(body.Message, "in progress") {
		t.Errorf("a held lock: %d %+v", rec.Code, body)
	}
	_ = held.Unlock()
	_ = os.Remove(filepath.Join(dir, "repositories.lock"))

	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })
	if rec, body := add(); rec.Code != http.StatusInternalServerError || !strings.Contains(body.Message, repoFile+" is read-only") {
		t.Errorf("a read-only folder: %d %+v", rec.Code, body)
	}
}
