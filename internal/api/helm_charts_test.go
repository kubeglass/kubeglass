// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// .invalid never resolves, so the repository URL passes the SSRF check
// without a network.
const testRepoURL = "https://charts.invalid/stable"

// helmTestEnv points Helm's settings at a temporary directory with one
// configured repository, "stable", whose cached index is index.
func helmTestEnv(t *testing.T, index string) (cache string) {
	t.Helper()
	dir := t.TempDir()
	cache = filepath.Join(dir, "cache")
	if err := os.MkdirAll(cache, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HELM_REPOSITORY_CONFIG", filepath.Join(dir, "repositories.yaml"))
	t.Setenv("HELM_REPOSITORY_CACHE", cache)
	t.Setenv("HELM_CONTENT_CACHE", filepath.Join(dir, "content"))
	repos := "apiVersion: \"\"\ngenerated: \"0001-01-01T00:00:00Z\"\nrepositories:\n- name: stable\n  url: " + testRepoURL + "\n"
	if err := os.WriteFile(filepath.Join(dir, "repositories.yaml"), []byte(repos), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cache, "stable-index.yaml"), []byte(index), 0o600); err != nil {
		t.Fatal(err)
	}
	return cache
}

func podinfoIndex(chartURL string) string {
	return fmt.Sprintf(`apiVersion: v1
entries:
  podinfo:
  - name: podinfo
    version: 6.15.0
    appVersion: 6.15.0
    created: "2026-08-31T15:40:34Z"
    urls: [%[1]s]
  - name: podinfo
    version: 7.0.0-rc.1
    appVersion: 7.0.0
    urls: [%[1]s]
  - name: podinfo
    version: 6.7.0
    appVersion: 6.7.0
    urls: [%[1]s]
  old:
  - name: old
    version: 1.0.0
    deprecated: true
    urls: [old-1.0.0.tgz]
generated: "2026-08-31T15:40:35Z"
`, chartURL)
}

// chartArchive is a chart archive with these files under podinfo/.
func chartArchive(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, body := range files {
		if err := tw.WriteHeader(&tar.Header{Name: "podinfo/" + name, Mode: 0o644, Size: int64(len(body)), ModTime: time.Now()}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func decodeData[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	var body struct{ Data T }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body.Data
}

func chartQueryString(chart, version string) string {
	q := url.Values{"repoURL": {testRepoURL}, "chart": {chart}}
	if version != "" {
		q.Set("version", version)
	}
	return q.Encode()
}

func TestHelmChartVersions(t *testing.T) {
	helmTestEnv(t, podinfoIndex("podinfo.tgz"))
	r := testHelmSDKRouter()

	got := decodeData[[]HelmChartVersion](t, apiGet(t, r, "/api/v1/helm/charts/versions?"+chartQueryString("podinfo", "")))
	want := []HelmChartVersion{
		{Version: "7.0.0-rc.1", AppVersion: "7.0.0", Prerelease: true},
		{Version: "6.15.0", AppVersion: "6.15.0", Created: "2026-08-31T15:40:34Z"},
		{Version: "6.7.0", AppVersion: "6.7.0"},
	}
	if len(got) != len(want) {
		t.Fatalf("got %+v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("version %d = %+v, want %+v", i, got[i], want[i])
		}
	}

	old := decodeData[[]HelmChartVersion](t, apiGet(t, r, "/api/v1/helm/charts/versions?"+chartQueryString("old", "")))
	if len(old) != 1 || !old[0].Deprecated {
		t.Errorf("deprecated chart: %+v", old)
	}

	if rec := apiGet(t, r, "/api/v1/helm/charts/versions?"+chartQueryString("nope", "")); rec.Code != http.StatusNotFound {
		t.Errorf("unknown chart: status %d", rec.Code)
	}
	if rec := apiGet(t, r, "/api/v1/helm/charts/versions?repoURL=file:///etc&chart=podinfo"); rec.Code != http.StatusBadRequest {
		t.Errorf("file URL: status %d", rec.Code)
	}
	if rec := apiGet(t, r, "/api/v1/helm/charts/versions?"+chartQueryString("podinfo", "1.0;rm")); rec.Code != http.StatusBadRequest {
		t.Errorf("bad version: status %d", rec.Code)
	}
}

func TestHelmChartValuesAndReadme(t *testing.T) {
	values := "# How many pods\nreplicaCount: 1\n"
	tgz := chartArchive(t, map[string]string{
		"Chart.yaml":                "apiVersion: v2\nname: podinfo\nversion: 6.15.0\n",
		"values.yaml":               values,
		"README.md":                 "# Podinfo\n\nA tiny web app.\n",
		"templates/deployment.yaml": "kind: Deployment\n",
	})
	downloads := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		downloads++
		_, _ = w.Write(tgz)
	}))
	defer srv.Close()
	helmTestEnv(t, podinfoIndex(srv.URL+"/podinfo-6.15.0.tgz"))
	allowLoopbackCharts(t)
	r := testHelmSDKRouter()

	// Without a version, the newest that isn't a pre-release.
	v := decodeData[HelmChartValues](t, apiGet(t, r, "/api/v1/helm/charts/values?"+chartQueryString("podinfo", "")))
	if v.Version != "6.15.0" || v.Values != values || v.TooLarge {
		t.Errorf("values = %+v", v)
	}
	rd := decodeData[HelmChartReadme](t, apiGet(t, r, "/api/v1/helm/charts/readme?"+chartQueryString("podinfo", "6.15.0")))
	if rd.Name != "README.md" || !strings.Contains(rd.Readme, "A tiny web app.") || rd.Truncated {
		t.Errorf("readme = %+v", rd)
	}
	if downloads != 1 {
		t.Errorf("the archive was downloaded %d times, want once", downloads)
	}

	if rec := apiGet(t, r, "/api/v1/helm/charts/values?"+chartQueryString("podinfo", "9.9.9")); rec.Code != http.StatusBadGateway || !strings.Contains(rec.Body.String(), "9.9.9 is not in the repository") {
		t.Errorf("missing version: %d %s", rec.Code, rec.Body)
	}
}

// allowLoopbackCharts lets chart downloads reach the test servers on this
// machine, which the transport otherwise refuses. Tests that call it must
// not run in parallel.
func allowLoopbackCharts(t *testing.T) {
	t.Helper()
	old := helmBaseTransport
	helmBaseTransport = func() *http.Transport { return &http.Transport{} }
	t.Cleanup(func() { helmBaseTransport = old })
}

// An index names the URL of each chart archive, so a repository could point
// KubeGlass at a service on its own network.
func TestHelmChartFilesOnlyFromPublicAddresses(t *testing.T) {
	downloads := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		downloads++
		_, _ = w.Write(chartArchive(t, map[string]string{"Chart.yaml": "apiVersion: v2\nname: podinfo\nversion: 6.15.0\n", "values.yaml": "a: 1\n"}))
	}))
	defer srv.Close()
	helmTestEnv(t, podinfoIndex(srv.URL+"/podinfo-6.15.0.tgz"))
	r := testHelmSDKRouter()

	rec := apiGet(t, r, "/api/v1/helm/charts/values?"+chartQueryString("podinfo", "6.15.0"))
	if rec.Code != http.StatusBadGateway || downloads != 0 {
		t.Errorf("a chart on this machine: %d %s, %d downloads; want 502 and none", rec.Code, rec.Body, downloads)
	}

	// The same holds for a redirect: each hop is a new connection.
	public := httptest.NewServer(http.RedirectHandler(srv.URL+"/podinfo-6.15.0.tgz", http.StatusFound))
	defer public.Close()
	client := &http.Client{Transport: helmTransport(context.Background(), maxChartArchiveSize, nil)}
	if resp, err := client.Get(public.URL); err == nil {
		_ = resp.Body.Close()
		t.Errorf("fetched %s through the chart transport", public.URL)
	} else if !strings.Contains(err.Error(), "only public addresses") {
		t.Errorf("err = %v, want the public address check", err)
	}
}

// A chart archive is read up to a limit while it downloads, not all of it
// first and checked after.
func TestHelmChartArchiveSizeIsCapped(t *testing.T) {
	var written atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		chunk := make([]byte, 1<<20)
		for range 2 * maxChartArchiveSize >> 20 {
			n, err := w.Write(chunk)
			written.Add(int64(n))
			if err != nil {
				return
			}
		}
	}))
	defer srv.Close()
	helmTestEnv(t, podinfoIndex(srv.URL+"/podinfo-6.15.0.tgz"))
	allowLoopbackCharts(t)
	r := testHelmSDKRouter()

	rec := apiGet(t, r, "/api/v1/helm/charts/values?"+chartQueryString("podinfo", "6.15.0"))
	if rec.Code != http.StatusBadGateway || !strings.Contains(rec.Body.String(), "MiB") {
		t.Errorf("a huge archive: %d %s, want 502 saying how large an archive may be", rec.Code, rec.Body)
	}
	// What the server got to write includes the sockets' buffers.
	if n := written.Load(); n > maxChartArchiveSize*3/2 {
		t.Errorf("the server sent %d MiB before KubeGlass stopped reading", n>>20)
	}
}

func TestHelmChartLatest(t *testing.T) {
	cache := helmTestEnv(t, podinfoIndex("podinfo.tgz"))
	// A second repository with an older podinfo.
	dir := filepath.Dir(cache)
	repos := "apiVersion: \"\"\ngenerated: \"0001-01-01T00:00:00Z\"\nrepositories:\n- name: stable\n  url: " + testRepoURL +
		"\n- name: mirror\n  url: https://me:s3cret@mirror.invalid/charts\n"
	if err := os.WriteFile(filepath.Join(dir, "repositories.yaml"), []byte(repos), 0o600); err != nil {
		t.Fatal(err)
	}
	mirror := "apiVersion: v1\nentries:\n  podinfo:\n  - name: podinfo\n    version: 6.8.0\n    urls: [p.tgz]\n"
	if err := os.WriteFile(filepath.Join(cache, "mirror-index.yaml"), []byte(mirror), 0o600); err != nil {
		t.Fatal(err)
	}
	r := testHelmSDKRouter()

	rec := apiGet(t, r, "/api/v1/helm/charts/latest?chart=podinfo@6.7.0&chart=absent")
	if strings.Contains(rec.Body.String(), "s3cret") {
		t.Fatalf("response has a password: %s", rec.Body)
	}
	got := decodeData[[]HelmChartLatest](t, rec)
	if len(got) != 2 {
		t.Fatalf("got %+v", got)
	}
	byRepo := map[string]HelmChartLatest{}
	for _, l := range got {
		byRepo[l.Repo] = l
	}
	if s := byRepo["stable"]; s.Latest != "6.15.0" || s.LatestPrerelease != "7.0.0-rc.1" || !s.HasVersion || s.RepoURL != testRepoURL || s.IndexUpdated == "" {
		t.Errorf("stable = %+v", s)
	}
	if m := byRepo["mirror"]; m.Latest != "6.8.0" || m.HasVersion || m.RepoURL != "https://mirror.invalid/charts" {
		t.Errorf("mirror = %+v", m)
	}

	if rec := apiGet(t, r, "/api/v1/helm/charts/latest?chart=Bad!"); rec.Code != http.StatusBadRequest {
		t.Errorf("bad chart: status %d", rec.Code)
	}
}

func TestHelmUpdateReposReportsEachRepository(t *testing.T) {
	helmTestEnv(t, podinfoIndex("podinfo.tgz"))
	r := testHelmSDKRouter()

	got := decodeData[[]HelmRepoUpdate](t, apiPost(t, r, "/api/v1/helm/repos/update", ""))
	if len(got) != 1 || got[0].Name != "stable" || got[0].Error == "" || got[0].Updated != "" {
		t.Fatalf("an unreachable repository: %+v", got)
	}
	if rec := apiPost(t, r, "/api/v1/helm/repos/update?name=other", ""); rec.Code != http.StatusNotFound {
		t.Errorf("unknown repository: status %d", rec.Code)
	}
}

func TestLatestIn(t *testing.T) {
	t.Parallel()
	v := func(version string) indexedVersion {
		return indexedVersion{HelmChartVersion: HelmChartVersion{Version: version, Prerelease: isPrerelease(version)}}
	}
	l, ok := latestIn([]indexedVersion{v("2.0.0-beta.1"), v("1.5.0"), v("v1.4.0")}, "1.4.0")
	if !ok || l.Latest != "1.5.0" || l.LatestPrerelease != "2.0.0-beta.1" || !l.HasVersion {
		t.Errorf("got %+v", l)
	}
	if _, ok := latestIn(nil, "1.0.0"); ok {
		t.Error("no versions found a latest")
	}
	l, ok = latestIn([]indexedVersion{v("1.0.0-rc.2")}, "")
	if !ok || l.Latest != "" || l.LatestPrerelease != "1.0.0-rc.2" {
		t.Errorf("only pre-releases: %+v", l)
	}
}

func TestChartHelpers(t *testing.T) {
	t.Parallel()
	if !isPrerelease("1.2.3-rc.1") || isPrerelease("1.2.3") || isPrerelease("v1.2.3+build.5") || isPrerelease("not-a-version") {
		t.Error("isPrerelease")
	}
	if c, v, err := parseChartRef("cert-manager@v1.16.3"); err != nil || c != "cert-manager" || v != "v1.16.3" {
		t.Errorf("parseChartRef = %q %q %v", c, v, err)
	}
	if _, _, err := parseChartRef("podinfo@1 2"); err == nil {
		t.Error("parseChartRef accepted a space")
	}
	s, cut := truncateAtLine([]byte("one\ntwo\nthree\n"), 9)
	if s != "one\ntwo\n" || !cut {
		t.Errorf("truncateAtLine = %q %v", s, cut)
	}
	if s, cut := truncateAtLine([]byte("short"), 9); s != "short" || cut {
		t.Errorf("truncateAtLine kept %q %v", s, cut)
	}
	versions := []indexedVersion{
		{HelmChartVersion: HelmChartVersion{Version: "2.0.0-rc.1", Prerelease: true}},
		{HelmChartVersion: HelmChartVersion{Version: "1.0.0"}},
	}
	if v, err := pickIndexedVersion(versions, ""); err != nil || v.Version != "1.0.0" {
		t.Errorf("newest stable = %+v %v", v, err)
	}
	if v, err := pickIndexedVersion(versions, "v1.0.0"); err != nil || v.Version != "1.0.0" {
		t.Errorf("with a v = %+v %v", v, err)
	}
	if _, err := pickIndexedVersion(nil, ""); err == nil {
		t.Error("an empty list picked a version")
	}
}

// Install and upgrade fetch the chart through the chart transport too:
// Helm's LocateChart, which they used, fetched the index and the archive
// with its own, which reaches any address. Asked for async they answer 202
// at once, and their operation ends with what they answer without it.
func TestHelmInstallAndUpgradeFetchChartsFromPublicAddressesOnly(t *testing.T) {
	var downloads atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		downloads.Add(1)
		_, _ = w.Write(chartArchive(t, map[string]string{"Chart.yaml": "apiVersion: v2\nname: podinfo\nversion: 6.15.0\n", "values.yaml": "a: 1\n"}))
	}))
	defer srv.Close()
	helmTestEnv(t, podinfoIndex(srv.URL+"/podinfo-6.15.0.tgz"))
	r := testHelmRouter()
	install := `{"releaseName":"web","namespace":"shop","chartName":"podinfo","repoURL":"` + testRepoURL + `","version":"6.15.0"}`
	upgrade := `{"chartName":"podinfo","repoURL":"` + testRepoURL + `","version":"6.15.0"}`

	for name, send := range map[string]func(async bool) *httptest.ResponseRecorder{
		"install": func(async bool) *httptest.ResponseRecorder {
			return helmRequest(r, http.MethodPost, "/api/v1/helm/releases", install, async)
		},
		"upgrade": func(async bool) *httptest.ResponseRecorder {
			return helmRequest(r, http.MethodPut, "/api/v1/helm/releases/shop/web", upgrade, async)
		},
	} {
		op := followOperation(t, r, send(true))
		if op.Status != http.StatusNotFound || !strings.Contains(op.Error, "only public addresses") || downloads.Load() != 0 {
			t.Errorf("%s from a chart on this machine: %+v, %d downloads; want 404, refused, none", name, op, downloads.Load())
		}
		if rec := send(false); rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "only public addresses") {
			t.Errorf("%s without async: %d %s, want the 404 as before", name, rec.Code, rec.Body)
		}
	}

	// With this machine allowed, the same request fetches the archive.
	allowLoopbackCharts(t)
	followOperation(t, r, helmRequest(r, http.MethodPost, "/api/v1/helm/releases", install, true))
	if downloads.Load() != 1 {
		t.Errorf("install fetched the chart %d times, want once", downloads.Load())
	}
}

// A chart that doesn't load answers as it did before installs ran in the
// background, unless the request asks for async.
func TestHelmChartThatDoesNotLoadAnswersAsBefore(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("not a chart"))
	}))
	defer srv.Close()
	helmTestEnv(t, podinfoIndex(srv.URL+"/podinfo-6.15.0.tgz"))
	allowLoopbackCharts(t)
	r := testHelmRouter()
	install := `{"releaseName":"web","namespace":"shop","chartName":"podinfo","repoURL":"` + testRepoURL + `","version":"6.15.0"}`

	rec := helmRequest(r, http.MethodPost, "/api/v1/helm/releases", install, false)
	var answer ErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &answer); err != nil {
		t.Fatal(err)
	}
	if rec.Code != http.StatusInternalServerError || answer.Error != ErrCodeHelmError || answer.Message != "failed to load chart" || answer.Detail == "" {
		t.Errorf("without async: %d %+v, want 500, failed to load chart, Helm's words as the detail", rec.Code, answer)
	}
	op := followOperation(t, r, helmRequest(r, http.MethodPost, "/api/v1/helm/releases", install, true))
	if op.Status != http.StatusInternalServerError || !strings.HasPrefix(op.Error, "failed to load chart: ") {
		t.Errorf("async: %+v", op)
	}
}

// testHelmRouter has every Helm route, operations included.
func testHelmRouter() *http.ServeMux {
	h := NewHelmHandler(k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil))
	r := http.NewServeMux()
	h.RegisterRoutes(r)
	h.RegisterSDKRoutes(r)
	return r
}

// helmRequest sends a Helm write; async asks for the answer at once
// (Prefer: respond-async), as the web app does.
func helmRequest(r http.Handler, method, path, body string, async bool) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if async {
		req = asyncRequest(req)
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
}

// followOperation follows the operation a request answered 202 with to
// its end, as the UI does.
func followOperation(t *testing.T, r http.Handler, accepted *httptest.ResponseRecorder) HelmOperation {
	t.Helper()
	if accepted.Code != http.StatusAccepted {
		t.Fatalf("status %d, want 202: %s", accepted.Code, accepted.Body)
	}
	var body struct{ Data HelmOperation }
	if err := json.Unmarshal(accepted.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	for range 1000 {
		op := decodeData[HelmOperation](t, apiGet(t, r, "/api/v1/helm/operations/"+body.Data.ID))
		if op.Done {
			return op
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("operation %s didn't end", body.Data.ID)
	return HelmOperation{}
}

// Helm's OCI registry client goes through the chart transport.
func TestHelmRegistryClientReachesPublicAddressesOnly(t *testing.T) {
	t.Parallel()
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()
	rc, err := newRegistryClient(context.Background(), maxChartIndexSize)
	if err != nil {
		t.Fatal(err)
	}
	_, err = rc.Tags(strings.TrimPrefix(srv.URL, "http://") + "/charts/podinfo")
	if err == nil || !strings.Contains(err.Error(), "only public addresses") || hits.Load() != 0 {
		t.Errorf("tags from a registry on this machine: %v, %d requests; want refused, none", err, hits.Load())
	}
}

// silentServer accepts connections and never answers on them, as a
// stuck registry or chart server does. It returns its address.
func silentServer(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var held []net.Conn
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			held = append(held, c)
			mu.Unlock()
		}
	}()
	t.Cleanup(func() {
		_ = ln.Close()
		mu.Lock()
		defer mu.Unlock()
		for _, c := range held {
			_ = c.Close()
		}
	})
	return ln.Addr().String()
}

// endsWithin fails the test unless call returns an error within d.
func endsWithin(t *testing.T, d time.Duration, what string, call func() error) {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- call() }()
	select {
	case err := <-done:
		if err == nil {
			t.Errorf("%s from a server that never answers succeeded", what)
		}
	case <-time.After(d):
		t.Fatalf("%s from a server that never answers didn't end in %s", what, d)
	}
}

// Each request to an OCI registry has a deadline of its own: Helm's OCI
// getter ignores getter.WithTimeout, and a registry that took the
// connection and never answered held the operation for as long as it ran.
func TestHelmRegistryRequestsTimeOut(t *testing.T) {
	allowLoopbackCharts(t)
	old := registryRequestTimeout
	registryRequestTimeout = 200 * time.Millisecond
	t.Cleanup(func() { registryRequestTimeout = old })
	addr := silentServer(t)
	rc, err := newRegistryClient(context.Background(), maxChartIndexSize)
	if err != nil {
		t.Fatal(err)
	}
	endsWithin(t, 5*time.Second, "tags", func() error {
		_, err := rc.Tags(addr + "/charts/podinfo")
		return err
	})
}

// Getting the chart has a deadline of its own, apart from Helm's wait: a
// chart server that never answers ends the fetch, and the operation.
func TestHelmChartFetchHasItsOwnDeadline(t *testing.T) {
	allowLoopbackCharts(t)
	old := chartFetchTimeout
	chartFetchTimeout = 200 * time.Millisecond
	t.Cleanup(func() { chartFetchTimeout = old })
	helmTestEnv(t, podinfoIndex("http://"+silentServer(t)+"/podinfo-6.15.0.tgz"))
	h := NewHelmHandler(k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil))
	op, err := h.ops.start(httptest.NewRequest(http.MethodPost, "/", nil), "fetch-12345678", "install", "shop", "web")
	if err != nil {
		t.Fatal(err)
	}
	endsWithin(t, 5*time.Second, "the chart", func() error {
		_, err := h.loadChart(context.Background(), op, testRepoURL, "podinfo", "6.15.0")
		return err
	})
}

// A version range, as helm install --version takes, picks the newest
// version in it.
func TestPickIndexedVersionTakesARange(t *testing.T) {
	t.Parallel()
	versions := []indexedVersion{{HelmChartVersion: HelmChartVersion{Version: "7.0.0-rc.1", Prerelease: true}}, {HelmChartVersion: HelmChartVersion{Version: "6.15.0"}}, {HelmChartVersion: HelmChartVersion{Version: "6.7.0"}}}
	for version, want := range map[string]string{"6.7.0": "6.7.0", "v6.15.0": "6.15.0", "^6.7": "6.15.0", ">=6.0.0 <6.10.0": "6.7.0", "": "6.15.0"} {
		if got, err := pickIndexedVersion(versions, version); err != nil || got.Version != want {
			t.Errorf("pickIndexedVersion(%q) = %q, %v; want %s", version, got.Version, err, want)
		}
	}
	if _, err := pickIndexedVersion(versions, "^8"); err == nil {
		t.Error("a range nothing is in should be an error")
	}
}

// deadlineGone is a context whose deadline has passed and whose timer
// hasn't ended it yet, as a connection's read can see it: helmTransport
// gives the connection the same deadline.
type deadlineGone struct{ context.Context }

func (deadlineGone) Deadline() (time.Time, bool) { return time.Now().Add(-time.Millisecond), true }

// A hung repository's update said it "can't be reached or has no valid
// index" when its read timed out a moment before the context ended.
func TestDownloadFailedSaysTheRepositoryDidntAnswerAtTheDeadline(t *testing.T) {
	t.Parallel()
	read := fmt.Errorf(`Get "https://charts.example/index.yaml": read tcp: i/o timeout`)
	future, cancel := context.WithTimeout(context.Background(), time.Hour)
	defer cancel()
	ended, end := context.WithCancel(context.Background())
	end()
	for _, c := range []struct {
		name   string
		ctx    context.Context
		inTime bool
	}{
		{"its deadline passed, not ended yet", deadlineGone{context.Background()}, true},
		{"ended", ended, true},
		{"an hour left", future, false},
		{"no deadline", context.Background(), false},
	} {
		got := downloadFailed(c.ctx, read).Error()
		if strings.Contains(got, "didn't answer in time") != c.inTime {
			t.Errorf("%s: %q", c.name, got)
		}
		if !strings.HasSuffix(got, read.Error()) {
			t.Errorf("%s: %q lost the download's error", c.name, got)
		}
	}
}
