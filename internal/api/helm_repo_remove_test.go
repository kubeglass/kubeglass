// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	repo "helm.sh/helm/v4/pkg/repo/v1"

	"github.com/kubeglass/kubeglass/internal/middleware"
)

// A repository added in the app could be removed only with helm repo remove
// under KubeGlass's HOME: every Check for updates kept fetching it.
// DELETE takes it out of the repositories file and its index and chart
// list out of the cache, as helm repo remove does, and leaves the others.
func TestRemoveHelmRepo(t *testing.T) {
	dir := t.TempDir()
	cache := filepath.Join(dir, "cache")
	if err := os.MkdirAll(cache, 0o700); err != nil {
		t.Fatal(err)
	}
	repoFile := filepath.Join(dir, "repositories.yaml")
	t.Setenv("HELM_REPOSITORY_CONFIG", repoFile)
	t.Setenv("HELM_REPOSITORY_CACHE", cache)
	f := repo.NewFile()
	f.Update(&repo.Entry{Name: "podinfo", URL: "https://stefanprodan.github.io/podinfo"}, &repo.Entry{Name: "bitnami", URL: "https://charts.bitnami.com/bitnami"})
	if err := f.WriteFile(repoFile, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"podinfo-index.yaml", "podinfo-charts.txt", "bitnami-index.yaml"} {
		if err := os.WriteFile(filepath.Join(cache, name), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	router := testHelmSDKRouter()
	remove := func(name string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/helm/repos/"+name, nil))
		return rec
	}

	requireStatus(t, remove("podinfo"), http.StatusOK)
	got, err := repo.LoadFile(repoFile)
	if err != nil {
		t.Fatal(err)
	}
	if got.Has("podinfo") || !got.Has("bitnami") {
		t.Errorf("repositories after the remove: %+v", got.Repositories)
	}
	for name, want := range map[string]bool{"podinfo-index.yaml": false, "podinfo-charts.txt": false, "bitnami-index.yaml": true} {
		if _, err := os.Stat(filepath.Join(cache, name)); (err == nil) != want {
			t.Errorf("%s there: %v, want %v", name, err == nil, want)
		}
	}

	// One that isn't there, and a name that can't be one.
	requireStatus(t, remove("podinfo"), http.StatusNotFound)
	requireStatus(t, remove("..%2Fetc"), http.StatusBadRequest)
}

// On a repositories folder KubeGlass can't write, a remove said KubeGlass
// "can't add repositories to it".
func TestRemoveHelmRepoFromAReadOnlyFile(t *testing.T) {
	dir := t.TempDir()
	repoFile := filepath.Join(dir, "repositories.yaml")
	t.Setenv("HELM_REPOSITORY_CONFIG", repoFile)
	t.Setenv("HELM_REPOSITORY_CACHE", filepath.Join(dir, "cache"))
	f := repo.NewFile()
	f.Update(&repo.Entry{Name: "podinfo", URL: "https://stefanprodan.github.io/podinfo"})
	if err := f.WriteFile(repoFile, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o755) })
	rec := httptest.NewRecorder()
	testHelmSDKRouter().ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/helm/repos/podinfo", nil))
	requireStatus(t, rec, http.StatusInternalServerError)
	if body := rec.Body.String(); !strings.Contains(body, "can't remove repositories from it") || strings.Contains(body, "add repositories") {
		t.Errorf("answer %s, want it to say a remove can't be done", body)
	}
}

// Removing a repository changes what every user's catalog reads, as adding
// one does: for admins only.
func TestRemoveHelmRepoIsForAdmins(t *testing.T) {
	t.Parallel()
	served := false
	h := middleware.RequireAdmin(func(string, []string) bool { return false })(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { served = true }))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/helm/repos/podinfo", nil))
	if rec.Code != http.StatusForbidden || served {
		t.Errorf("status %d, served %v; want 403 before the handler", rec.Code, served)
	}
}

// An index update in flight wrote a repository's cache after the
// repository was removed meanwhile, leaving its index behind. The update
// puts an index in the cache only once it has checked, under the
// repositories file's lock, that the file still has the repository.
func TestUpdateDoesntWriteBackARemovedRepository(t *testing.T) {
	asked := make(chan struct{})
	release := make(chan struct{})
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/slow/index.yaml" {
			close(asked)
			<-release
		}
		_, _ = io.WriteString(w, podinfoIndex("podinfo-6.15.0.tgz"))
	}))
	defer srv.Close()
	redirectCharts(t, srv)
	dir := t.TempDir()
	repoFile := filepath.Join(dir, "repositories.yaml")
	cache := filepath.Join(dir, "cache")
	t.Setenv("HELM_REPOSITORY_CONFIG", repoFile)
	t.Setenv("HELM_REPOSITORY_CACHE", cache)
	t.Setenv("HELM_CACHE_HOME", filepath.Join(dir, "helm-cache"))
	f := repo.NewFile()
	f.Update(&repo.Entry{Name: "slow", URL: "https://charts.invalid/slow"}, &repo.Entry{Name: "fast", URL: "https://charts.invalid/fast"})
	if err := f.WriteFile(repoFile, 0o600); err != nil {
		t.Fatal(err)
	}
	router := testHelmSDKRouter()
	done := make(chan *httptest.ResponseRecorder)
	go func() { done <- apiPost(t, router, "/api/v1/helm/repos/update", "") }()
	<-asked
	// Removed while its index downloads.
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/helm/repos/slow", nil))
	requireStatus(t, rec, http.StatusOK)
	close(release)
	if up := <-done; up.Code != http.StatusOK {
		t.Fatalf("update: %d %s", up.Code, up.Body)
	}
	for name, want := range map[string]bool{"slow-index.yaml": false, "slow-charts.txt": false, "fast-index.yaml": true} {
		if _, err := os.Stat(filepath.Join(cache, name)); (err == nil) != want {
			t.Errorf("%s in the cache: %v, want %v", name, err == nil, want)
		}
	}
	// And nothing half done is left in it.
	entries, _ := os.ReadDir(cache)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".") {
			t.Errorf("left %s in the cache", e.Name())
		}
	}
}

// One repository still downloading when the update's time was up cost
// every other repository its fresh index: the lock to put them in place was
// asked with the downloads' context, which had ended, and each said another
// change was in progress.
func TestUpdateKeepsTheIndexesThatCameWhenOneRepositoryHangs(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/slow/index.yaml" {
			<-r.Context().Done()
			return
		}
		_, _ = io.WriteString(w, podinfoIndex("podinfo-6.15.0.tgz"))
	}))
	defer srv.Close()
	redirectCharts(t, srv)
	dir := t.TempDir()
	repoFile := filepath.Join(dir, "repositories.yaml")
	cache := filepath.Join(dir, "cache")
	t.Setenv("HELM_REPOSITORY_CONFIG", repoFile)
	t.Setenv("HELM_REPOSITORY_CACHE", cache)
	t.Setenv("HELM_CACHE_HOME", filepath.Join(dir, "helm-cache"))
	f := repo.NewFile()
	f.Update(&repo.Entry{Name: "slow", URL: "https://charts.invalid/slow"}, &repo.Entry{Name: "fast", URL: "https://charts.invalid/fast"})
	if err := f.WriteFile(repoFile, 0o600); err != nil {
		t.Fatal(err)
	}
	// The route's deadline; the work stops answerMargin before it.
	ctx, cancel := context.WithTimeout(context.Background(), answerMargin+time.Second)
	defer cancel()
	rec := httptest.NewRecorder()
	testHelmSDKRouter().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/helm/repos/update", nil).WithContext(ctx))
	requireStatus(t, rec, http.StatusOK)
	if _, err := os.Stat(filepath.Join(cache, "fast-index.yaml")); err != nil {
		t.Errorf("fast's index isn't in the cache: %v", err)
	}
	var got struct{ Data []HelmRepoUpdate }
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	for _, u := range got.Data {
		switch {
		case u.Name == "fast" && u.Error != "":
			t.Errorf("fast: %s", u.Error)
		case u.Name == "slow" && !strings.Contains(u.Error, "in time"):
			t.Errorf("slow: %q, want it to say it didn't answer in time", u.Error)
		}
	}
}

// leftOverUpdates makes, in cache, the folder a KubeGlass stopped during an
// update an hour and a half ago left behind, one an update running now
// has, and a folder of someone else's; it returns their names.
func leftOverUpdates(t *testing.T, cache string) (stale, running, other string) {
	t.Helper()
	stale, running, other = ".update-1111", ".update-2222", ".keep-me"
	for _, name := range []string{stale, running, other} {
		if err := os.MkdirAll(filepath.Join(cache, name), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(cache, name, "big-index.yaml"), []byte("apiVersion: v1\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	old := time.Now().Add(-90 * time.Minute)
	for _, name := range []string{stale, other} {
		if err := os.Chtimes(filepath.Join(cache, name), old, old); err != nil {
			t.Fatal(err)
		}
	}
	return stale, running, other
}

func requireInCache(t *testing.T, cache string, want map[string]bool) {
	t.Helper()
	for name, there := range want {
		if _, err := os.Stat(filepath.Join(cache, name)); (err == nil) != there {
			t.Errorf("%s in the cache: %v, want %v", name, err == nil, there)
		}
	}
}

// Quitting KubeGlass during Update all left a .update-* folder, with an
// index of up to 64 MiB, in the user's Helm cache for good.
func TestUpdateSweepsTheFoldersOfUpdatesThatStopped(t *testing.T) {
	dir := t.TempDir()
	repoFile := filepath.Join(dir, "repositories.yaml")
	cache := filepath.Join(dir, "cache")
	t.Setenv("HELM_REPOSITORY_CONFIG", repoFile)
	t.Setenv("HELM_REPOSITORY_CACHE", cache)
	t.Setenv("HELM_CACHE_HOME", filepath.Join(dir, "helm-cache"))
	if err := repo.NewFile().WriteFile(repoFile, 0o600); err != nil {
		t.Fatal(err)
	}
	stale, running, other := leftOverUpdates(t, cache)
	requireStatus(t, apiPost(t, testHelmSDKRouter(), "/api/v1/helm/repos/update", ""), http.StatusOK)
	requireInCache(t, cache, map[string]bool{stale: false, running: true, other: true})
}

func TestStartupSweepsTheFoldersOfUpdatesThatStopped(t *testing.T) {
	cache := filepath.Join(t.TempDir(), "cache")
	t.Setenv("HELM_REPOSITORY_CACHE", cache)
	stale, running, other := leftOverUpdates(t, cache)
	SweepStaleHelmUpdates()
	requireInCache(t, cache, map[string]bool{stale: false, running: true, other: true})
}

// With most of the minute left, an update whose lock another change held
// for 3 s (helm repo add downloading a big index) threw its indexes away
// after 2 s and said that change held the repositories longer than there
// was time to wait. It waits while the route has time.
func TestUpdateWaitsForTheLockWhileThereIsTime(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, podinfoIndex("podinfo-6.15.0.tgz"))
	}))
	defer srv.Close()
	redirectCharts(t, srv)
	dir := t.TempDir()
	repoFile := filepath.Join(dir, "repositories.yaml")
	cache := filepath.Join(dir, "cache")
	t.Setenv("HELM_REPOSITORY_CONFIG", repoFile)
	t.Setenv("HELM_REPOSITORY_CACHE", cache)
	t.Setenv("HELM_CACHE_HOME", filepath.Join(dir, "helm-cache"))
	f := repo.NewFile()
	f.Update(&repo.Entry{Name: "fast", URL: "https://charts.invalid/fast"})
	if err := f.WriteFile(repoFile, 0o600); err != nil {
		t.Fatal(err)
	}
	unlock, err := lockRepoFile(context.Background(), repoFile)
	if err != nil {
		t.Fatal(err)
	}
	go func() { time.Sleep(3 * time.Second); unlock() }()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	rec := httptest.NewRecorder()
	testHelmSDKRouter().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/helm/repos/update", nil).WithContext(ctx))
	requireStatus(t, rec, http.StatusOK)
	var got struct{ Data []HelmRepoUpdate }
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Data) != 1 || got.Data[0].Error != "" {
		t.Errorf("results = %+v, want fast updated", got.Data)
	}
	if _, err := os.Stat(filepath.Join(cache, "fast-index.yaml")); err != nil {
		t.Errorf("fast's index isn't in the cache with 57 s left: %v", err)
	}
}
