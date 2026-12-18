// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// A chart's versions, default values and README, from its repository's
// index and archive, and the newest version of installed charts in the
// configured repositories, as helm search, helm show and helm repo update
// do.

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/Masterminds/semver/v3"
	"golang.org/x/sync/errgroup"
	"helm.sh/helm/v4/pkg/chart/loader/archive"
	"helm.sh/helm/v4/pkg/cli"
	"helm.sh/helm/v4/pkg/downloader"
	"helm.sh/helm/v4/pkg/getter"
	"helm.sh/helm/v4/pkg/helmpath"
	"helm.sh/helm/v4/pkg/registry"
	repo "helm.sh/helm/v4/pkg/repo/v1"
	"sigs.k8s.io/yaml"

	"github.com/kubeglass/kubeglass/internal/util"
)

const (
	// maxChartIndexSize is the largest repository index read (64 MiB).
	maxChartIndexSize = 64 << 20

	// maxChartArchiveSize is the largest chart archive downloaded (20 MiB).
	maxChartArchiveSize = 20 << 20

	// maxChartReadmeSize is how much of a README is sent (1 MiB); longer
	// ones are cut at a line break.
	maxChartReadmeSize = 1 << 20

	// maxChartVersions is how many versions of a chart are listed, newest
	// first.
	maxChartVersions = 500

	// maxChartRefs is how many charts one request for newer versions may name.
	maxChartRefs = 200

	// downloadedIndexTTL is how long an index downloaded for a repository
	// that isn't configured is kept. Configured repositories are read from
	// Helm's cache, which helm repo update refreshes.
	downloadedIndexTTL = 10 * time.Minute

	maxCachedIndexes = 8
	maxCachedCharts  = 32
)

var chartVersionRegex = regexp.MustCompile(`^v?[0-9A-Za-z][0-9A-Za-z.+_-]{0,127}$`)

// HelmChartVersion is one version of a chart in a repository.
type HelmChartVersion struct {
	Version    string `json:"version"`
	AppVersion string `json:"appVersion,omitempty"`
	// Created is when the version was published, RFC 3339; OCI registries don't say.
	Created    string `json:"created,omitempty"`
	Prerelease bool   `json:"prerelease,omitempty"`
	Deprecated bool   `json:"deprecated,omitempty"`
}

// HelmChartValues is a chart version's values.yaml, as written, comments included.
type HelmChartValues struct {
	Version string `json:"version"`
	Values  string `json:"values"`
	// TooLarge is set, and Values empty, when the file is over the size an
	// install or upgrade accepts.
	TooLarge bool `json:"tooLarge,omitempty"`
}

// HelmChartReadme is a chart version's README.
type HelmChartReadme struct {
	Version string `json:"version"`
	// Name is the file's name in the chart, "README.md" for most.
	Name      string `json:"name,omitempty"`
	Readme    string `json:"readme"`
	Truncated bool   `json:"truncated,omitempty"`
}

// HelmChartLatest is the newest version of a chart in one configured repository.
type HelmChartLatest struct {
	Chart string `json:"chart"`
	// Version is the version asked about, when one was.
	Version          string `json:"version,omitempty"`
	Repo             string `json:"repo"`
	RepoURL          string `json:"repoURL"`
	Latest           string `json:"latest"`
	LatestAppVersion string `json:"latestAppVersion,omitempty"`
	// LatestPrerelease is a pre-release newer than Latest, if there is one.
	LatestPrerelease string `json:"latestPrerelease,omitempty"`
	// HasVersion is whether the repository has Version, a sign the release came from it.
	HasVersion bool `json:"hasVersion"`
	// IndexUpdated is when helm repo update last fetched the index, RFC 3339.
	IndexUpdated string `json:"indexUpdated,omitempty"`
}

// HelmRepoUpdate is the outcome of refreshing one repository's index.
type HelmRepoUpdate struct {
	Name    string `json:"name"`
	Updated string `json:"updated,omitempty"`
	Error   string `json:"error,omitempty"`
}

// indexedVersion is what is kept of one entry of an index.
type indexedVersion struct {
	HelmChartVersion
	url string
}

// chartIndex is a repository's charts, each with its versions newest first.
type chartIndex struct {
	charts map[string][]indexedVersion
	// updated is when the index was fetched.
	updated time.Time
	// key, mtime and size say which copy this is, to notice a newer one.
	key   string
	mtime time.Time
	size  int64
}

// chartFiles is what is kept of a chart archive.
type chartFiles struct {
	key        string
	version    string
	values     []byte
	readme     []byte
	readmeName string
	at         time.Time
}

// helmChartCache keeps parsed indexes and chart files, so opening the
// install dialog and switching versions doesn't download and parse a
// repository's index each time.
type helmChartCache struct {
	mu      sync.Mutex
	indexes []*chartIndex
	charts  []*chartFiles
}

func (c *helmChartCache) index(key string, valid func(*chartIndex) bool) *chartIndex {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, ix := range c.indexes {
		if ix.key == key && valid(ix) {
			return ix
		}
	}
	return nil
}

func (c *helmChartCache) putIndex(ix *chartIndex) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.indexes = slices.DeleteFunc(c.indexes, func(o *chartIndex) bool { return o.key == ix.key })
	c.indexes = append(c.indexes, ix)
	if len(c.indexes) > maxCachedIndexes {
		c.indexes = c.indexes[len(c.indexes)-maxCachedIndexes:]
	}
}

func (c *helmChartCache) files(key string) *chartFiles {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, f := range c.charts {
		if f.key == key {
			return f
		}
	}
	return nil
}

func (c *helmChartCache) putFiles(f *chartFiles) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.charts = slices.DeleteFunc(c.charts, func(o *chartFiles) bool { return o.key == f.key })
	c.charts = append(c.charts, f)
	if len(c.charts) > maxCachedCharts {
		c.charts = c.charts[len(c.charts)-maxCachedCharts:]
	}
}

// isPrerelease reports whether a chart version is a SemVer pre-release, such as 2.0.0-rc.1.
func isPrerelease(version string) bool {
	v, err := semver.NewVersion(version)
	return err == nil && v.Prerelease() != ""
}

// toChartIndex keeps what the endpoints need of an index, with each
// chart's versions newest first.
func toChartIndex(idx *repo.IndexFile) map[string][]indexedVersion {
	idx.SortEntries()
	out := make(map[string][]indexedVersion, len(idx.Entries))
	for name, versions := range idx.Entries {
		list := make([]indexedVersion, 0, len(versions))
		for _, cv := range versions {
			if cv == nil || cv.Metadata == nil || cv.Removed {
				continue
			}
			v := indexedVersion{HelmChartVersion: HelmChartVersion{
				Version:    cv.Version,
				AppVersion: cv.AppVersion,
				Prerelease: isPrerelease(cv.Version),
				Deprecated: cv.Deprecated,
			}}
			if !cv.Created.IsZero() {
				v.Created = cv.Created.UTC().Format(time.RFC3339)
			}
			if len(cv.URLs) > 0 {
				v.url = cv.URLs[0]
			}
			list = append(list, v)
		}
		out[name] = list
	}
	return out
}

// sameRepoURL compares repository URLs as Helm writes them, with or without a trailing slash.
func sameRepoURL(a, b string) bool {
	return strings.TrimSuffix(a, "/") == strings.TrimSuffix(b, "/")
}

// configuredRepo is the entry in Helm's repositories file for repoURL, or nil.
func configuredRepo(settings *cli.EnvSettings, repoURL string) *repo.Entry {
	f, err := repo.LoadFile(settings.RepositoryConfig)
	if err != nil {
		return nil
	}
	for _, e := range f.Repositories {
		if sameRepoURL(e.URL, repoURL) || sameRepoURL(withoutUserinfo(e.URL), repoURL) {
			return e
		}
	}
	return nil
}

// cachedIndexPath is where helm repo update keeps a configured repository's index.
func cachedIndexPath(settings *cli.EnvSettings, name string) (string, bool) {
	// The name comes from the repositories file; it must stay a file name.
	if name == "" || name == ".." || filepath.Base(name) != name {
		return "", false
	}
	return filepath.Join(settings.RepositoryCache, helmpath.CacheIndexFile(name)), true
}

// loadCachedIndex reads an index from Helm's repository cache.
func (h *HelmHandler) loadCachedIndex(file string) (*chartIndex, error) {
	st, err := os.Stat(file)
	if err != nil {
		return nil, err
	}
	if st.Size() > maxChartIndexSize {
		return nil, fmt.Errorf("the repository index is %d MiB, more than the %d MiB KubeGlass reads", st.Size()>>20, maxChartIndexSize>>20)
	}
	key := "file:" + file
	if ix := h.charts.index(key, func(ix *chartIndex) bool { return ix.mtime.Equal(st.ModTime()) && ix.size == st.Size() }); ix != nil {
		return ix, nil
	}
	idx, err := repo.LoadIndexFile(file)
	if err != nil {
		return nil, fmt.Errorf("reading the repository index: %w", err)
	}
	ix := &chartIndex{charts: toChartIndex(idx), updated: st.ModTime(), key: key, mtime: st.ModTime(), size: st.Size()}
	h.charts.putIndex(ix)
	return ix, nil
}

// repoGetterOptions are the credentials and TLS settings of a configured
// repository, for downloads from it.
func repoGetterOptions(repoURL string, e *repo.Entry) []getter.Option {
	opts := []getter.Option{getter.WithURL(repoURL), getter.WithTimeout(2 * time.Minute)}
	if e == nil {
		return opts
	}
	return append(opts,
		getter.WithBasicAuth(e.Username, e.Password),
		getter.WithPassCredentialsAll(e.PassCredentialsAll),
		getter.WithTLSClientConfig(e.CertFile, e.KeyFile, e.CAFile),
		getter.WithInsecureSkipVerifyTLS(e.InsecureSkipTLSVerify),
	)
}

// helmBaseTransport is what downloads from chart repositories start from:
// it connects to public addresses only, checked as each connection opens,
// so redirects and the chart URLs an index names are checked as well as
// the repository's own URL. Tests replace it.
var helmBaseTransport = util.PublicTransport

// helmTransport returns a transport for downloads from chart repositories
// that reads little more than limit bytes from a connection, so a large or
// endless answer fails while it arrives rather than after it filled memory.
// Each request gets its own connection and bodies aren't decompressed, so
// the count covers one body as sent. tlsConf, if set, is the repository's.
// Its connections end with ctx, the request or operation the download is
// for: Helm's getters take no context of their own.
func helmTransport(ctx context.Context, limit int64, tlsConf *tls.Config) *http.Transport {
	t := helmBaseTransport()
	t.DisableKeepAlives = true
	t.DisableCompression = true
	t.MaxResponseHeaderBytes = 1 << 20
	if tlsConf != nil {
		t.TLSClientConfig = tlsConf
	}
	dial := t.DialContext
	if dial == nil {
		dial = (&net.Dialer{Timeout: 30 * time.Second}).DialContext
	}
	// Headers, chunk sizes and TLS records come on top of the body.
	budget := limit + limit/16 + 2<<20
	t.DialContext = func(dialCtx context.Context, network, addr string) (net.Conn, error) {
		dialCtx, cancel := context.WithCancel(dialCtx)
		defer cancel()
		defer context.AfterFunc(ctx, cancel)()
		c, err := dial(dialCtx, network, addr)
		if err != nil {
			return nil, err
		}
		if dl, ok := ctx.Deadline(); ok {
			_ = c.SetDeadline(dl)
		}
		return &cappedConn{Conn: c, left: budget, limit: limit, stop: context.AfterFunc(ctx, func() { _ = c.Close() })}, nil
	}
	return t
}

// cappedConn fails reads once left bytes have been read.
type cappedConn struct {
	net.Conn
	left, limit int64
	// stop forgets closing the connection when its context ends.
	stop func() bool
}

func (c *cappedConn) Close() error {
	c.stop()
	return c.Conn.Close()
}

func (c *cappedConn) Read(p []byte) (int, error) {
	if c.left <= 0 {
		return 0, fmt.Errorf("the download is larger than the %d MiB KubeGlass reads", c.limit>>20)
	}
	if int64(len(p)) > c.left {
		p = p[:c.left]
	}
	n, err := c.Conn.Read(p)
	c.left -= int64(n)
	return n, err
}

// repoGetters are Helm's getters with HTTP and HTTPS downloads through t.
func repoGetters(settings *cli.EnvSettings, t *http.Transport) getter.Providers {
	return append(getter.Providers{{
		Schemes: []string{"http", "https"},
		New: func(options ...getter.Option) (getter.Getter, error) {
			return getter.NewHTTPGetter(append(options, getter.WithTransport(t))...)
		},
	}}, getter.All(settings)...)
}

// repoTLSConfig is the TLS configuration Helm builds for a configured
// repository, or nil when it needs none. A transport given to Helm's
// getter replaces the one Helm would have built from these settings.
func repoTLSConfig(e *repo.Entry, insecure bool) (*tls.Config, error) {
	if e == nil || ((e.CertFile == "" || e.KeyFile == "") && e.CAFile == "" && !insecure) {
		return nil, nil
	}
	conf := &tls.Config{InsecureSkipVerify: insecure} //nolint:gosec // G402: the repository's own setting, as for helm
	if e.CertFile != "" && e.KeyFile != "" {
		cert, err := tls.LoadX509KeyPair(e.CertFile, e.KeyFile)
		if err != nil {
			return nil, fmt.Errorf("the repository's client certificate: %w", err)
		}
		conf.Certificates = []tls.Certificate{cert}
	}
	if e.CAFile != "" {
		pem, err := os.ReadFile(e.CAFile)
		if err != nil {
			return nil, fmt.Errorf("the repository's CA file: %w", err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("the repository's CA file %s has no certificates", e.CAFile)
		}
		conf.RootCAs = pool
	}
	return conf, nil
}

// downloadFailed is err, from a download that ended with ctx, saying so.
// helmTransport gives the connection ctx's deadline, so a read can time
// out at that deadline before ctx's own timer has ended ctx: a deadline
// that has passed counts as ctx ended.
func downloadFailed(ctx context.Context, err error) error {
	if dl, ok := ctx.Deadline(); ctx.Err() != nil || ok && !time.Now().Before(dl) {
		return fmt.Errorf("the repository didn't answer in time: %w", err)
	}
	return err
}

// downloadIndex fetches a repository's index.yaml.
func (h *HelmHandler) downloadIndex(ctx context.Context, settings *cli.EnvSettings, repoURL string, e *repo.Entry) (*chartIndex, error) {
	key := "url:" + strings.TrimSuffix(repoURL, "/")
	if ix := h.charts.index(key, func(ix *chartIndex) bool { return time.Since(ix.updated) < downloadedIndexTTL }); ix != nil {
		return ix, nil
	}
	indexURL, err := repo.ResolveReferenceURL(repoURL, "index.yaml")
	if err != nil {
		return nil, err
	}
	u, err := url.Parse(indexURL)
	if err != nil {
		return nil, err
	}
	tlsConf, err := repoTLSConfig(e, e != nil && e.InsecureSkipTLSVerify)
	if err != nil {
		return nil, err
	}
	g, err := repoGetters(settings, helmTransport(ctx, maxChartIndexSize, tlsConf)).ByScheme(u.Scheme)
	if err != nil {
		return nil, err
	}
	buf, err := g.Get(indexURL, repoGetterOptions(repoURL, e)...)
	if err != nil {
		return nil, downloadFailed(ctx, fmt.Errorf("%q is not a chart repository or can't be reached: %w", repoURL, err))
	}
	if buf.Len() > maxChartIndexSize {
		return nil, fmt.Errorf("the repository index is %d MiB, more than the %d MiB KubeGlass reads", buf.Len()>>20, maxChartIndexSize>>20)
	}
	// Helm parses indexes from files only.
	tmp, err := os.CreateTemp("", "kubeglass-index-*.yaml")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.Remove(tmp.Name()) }()
	if _, err := io.Copy(tmp, buf); err != nil {
		_ = tmp.Close()
		return nil, err
	}
	if err := tmp.Close(); err != nil {
		return nil, err
	}
	idx, err := repo.LoadIndexFile(tmp.Name())
	if err != nil {
		return nil, fmt.Errorf("%q has no valid index: %w", repoURL, err)
	}
	ix := &chartIndex{charts: toChartIndex(idx), updated: time.Now(), key: key}
	h.charts.putIndex(ix)
	return ix, nil
}

// repoIndex is the index of the repository at repoURL: Helm's cached copy
// for a configured repository, else one downloaded now.
func (h *HelmHandler) repoIndex(ctx context.Context, settings *cli.EnvSettings, repoURL string) (*chartIndex, error) {
	e := configuredRepo(settings, repoURL)
	if e != nil {
		if file, ok := cachedIndexPath(settings, e.Name); ok {
			ix, err := h.loadCachedIndex(file)
			if err == nil || !errors.Is(err, fs.ErrNotExist) {
				return ix, err
			}
		}
	}
	return h.downloadIndex(ctx, settings, repoURL, e)
}

// chartQuery reads and checks repoURL, chart and version (optional).
func chartQuery(r *http.Request) (repoURL, chart, version string, err error) {
	q := r.URL.Query()
	repoURL, chart, version = strings.TrimSpace(q.Get("repoURL")), strings.TrimSpace(q.Get("chart")), strings.TrimSpace(q.Get("version"))
	if err := validateRepoURL(r.Context(), repoURL); err != nil {
		return "", "", "", err
	}
	if err := validateChartName(chart); err != nil {
		return "", "", "", err
	}
	if version != "" && !chartVersionRegex.MatchString(version) {
		return "", "", "", fmt.Errorf("version %q is not a chart version", version)
	}
	return repoURL, chart, version, nil
}

// handleChartVersions lists a chart's versions, newest first.
//
// GET /api/v1/helm/charts/versions?repoURL=https://stefanprodan.github.io/podinfo&chart=podinfo
func (h *HelmHandler) handleChartVersions(w http.ResponseWriter, r *http.Request) {
	repoURL, chart, _, err := chartQuery(r)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}
	settings := cli.New()
	ctx, cancel := answerBy(r)
	defer cancel()

	var versions []HelmChartVersion
	if registry.IsOCI(repoURL) {
		versions, err = h.ociVersions(ctx, repoURL, chart)
	} else {
		var ix *chartIndex
		ix, err = h.repoIndex(ctx, settings, repoURL)
		if err == nil {
			entries, ok := ix.charts[chart]
			if !ok {
				writeError(w, r, http.StatusNotFound, ErrCodeNotFound, fmt.Sprintf("the repository has no chart %q", chart))
				return
			}
			for _, v := range entries {
				versions = append(versions, v.HelmChartVersion)
			}
		}
	}
	if err != nil {
		h.logger.Warn().Err(noCredentials(err)).Str("repo", withoutUserinfo(repoURL)).Str("chart", chart).Msg("Failed to list chart versions")
		writeError(w, r, http.StatusBadGateway, ErrCodeHelmError, err.Error())
		return
	}
	total := len(versions)
	if len(versions) > maxChartVersions {
		versions = versions[:maxChartVersions]
	}
	if versions == nil {
		versions = []HelmChartVersion{}
	}
	writeJSON(w, http.StatusOK, Response{Data: versions, Meta: &ResponseMeta{Total: total}})
}

// registryRequestTimeout bounds each request to an OCI registry, as
// getter.WithTimeout does downloads from a chart repository. Tests shorten it.
var registryRequestTimeout = 2 * time.Minute

// newRegistryClient is Helm's OCI registry client with its requests,
// token exchanges included, through the chart transport: public addresses
// only, at most a little over limit bytes from each connection, and none
// once ctx ends.
func newRegistryClient(ctx context.Context, limit int64) (*registry.Client, error) {
	// Helm's OCI getter ignores getter.WithTimeout, so each request is
	// bounded here as the HTTP getter's are.
	client := &http.Client{Transport: helmTransport(ctx, limit, nil), Timeout: registryRequestTimeout}
	rc, err := registry.NewClient(registry.ClientOptHTTPClient(client))
	if err != nil {
		return nil, fmt.Errorf("helm registry client: %w", err)
	}
	return rc, nil
}

// ociVersions lists a chart's tags in an OCI registry, newest first.
func (h *HelmHandler) ociVersions(ctx context.Context, repoURL, chart string) ([]HelmChartVersion, error) {
	rc, err := newRegistryClient(ctx, maxChartIndexSize)
	if err != nil {
		return nil, err
	}
	ref := strings.TrimPrefix(strings.TrimSuffix(repoURL, "/")+"/"+chart, "oci://")
	tags, err := rc.Tags(ref)
	if err != nil {
		return nil, downloadFailed(ctx, fmt.Errorf("listing the tags of %s: %w", ref, err))
	}
	out := make([]HelmChartVersion, 0, len(tags))
	for _, tag := range tags {
		out = append(out, HelmChartVersion{Version: tag, Prerelease: isPrerelease(tag)})
	}
	return out, nil
}

// chartToDownload is where a chart version (or, without one, its newest
// that isn't a pre-release) is: its archive's URL from the repository's
// index, or its oci:// reference, with the version found and the TLS
// settings a download from the repository needs.
func (h *HelmHandler) chartToDownload(ctx context.Context, settings *cli.EnvSettings, repoURL, chart, version string) (ref, found string, tlsConf *tls.Config, err error) {
	if registry.IsOCI(repoURL) {
		return strings.TrimSuffix(repoURL, "/") + "/" + chart, version, nil, nil
	}
	ix, err := h.repoIndex(ctx, settings, repoURL)
	if err != nil {
		return "", "", nil, err
	}
	v, err := pickIndexedVersion(ix.charts[chart], version)
	if err != nil {
		return "", "", nil, fmt.Errorf("chart %q: %w", chart, err)
	}
	if v.url == "" {
		return "", "", nil, fmt.Errorf("chart %q version %s has no download URL", chart, v.Version)
	}
	if ref, err = repo.ResolveReferenceURL(repoURL, v.url); err != nil {
		return "", "", nil, err
	}
	// Helm's downloader sends the repository's certificates, not its
	// insecure setting.
	if tlsConf, err = repoTLSConfig(configuredRepo(settings, repoURL), false); err != nil {
		return "", "", nil, err
	}
	return ref, v.Version, tlsConf, nil
}

// downloadChart fetches the chart at ref (from chartToDownload) into
// Helm's cache through the chart transport, OCI pulls included, and
// returns the archive's path. The download ends with ctx.
func downloadChart(ctx context.Context, settings *cli.EnvSettings, ref, version string, tlsConf *tls.Config) (string, error) {
	rc, err := newRegistryClient(ctx, maxChartArchiveSize)
	if err != nil {
		return "", err
	}
	dl := downloader.ChartDownloader{
		Out:              io.Discard,
		Getters:          repoGetters(settings, helmTransport(ctx, maxChartArchiveSize, tlsConf)),
		Options:          []getter.Option{getter.WithRegistryClient(rc), getter.WithTimeout(2 * time.Minute)},
		RepositoryConfig: settings.RepositoryConfig,
		RepositoryCache:  settings.RepositoryCache,
		ContentCache:     settings.ContentCache,
		RegistryClient:   rc,
	}
	file, _, err := dl.DownloadToCache(ref, version)
	if err != nil {
		return "", downloadFailed(ctx, fmt.Errorf("downloading the chart: %w", err))
	}
	return file, nil
}

// fetchChart downloads a chart version from repoURL, as install and
// upgrade need it, before ctx ends. Helm's LocateChart would fetch the
// index and the archive with its own transport, which reaches any address.
func (h *HelmHandler) fetchChart(ctx context.Context, settings *cli.EnvSettings, repoURL, chart, version string) (string, error) {
	ref, version, tlsConf, err := h.chartToDownload(ctx, settings, repoURL, chart, version)
	if err != nil {
		return "", err
	}
	return downloadChart(ctx, settings, ref, version, tlsConf)
}

// chartArchiveFiles returns a chart version's values and README. Without
// a version, the newest version that isn't a pre-release.
func (h *HelmHandler) chartArchiveFiles(ctx context.Context, settings *cli.EnvSettings, repoURL, chart, version string) (*chartFiles, error) {
	ref, version, tlsConf, err := h.chartToDownload(ctx, settings, repoURL, chart, version)
	if err != nil {
		return nil, err
	}
	key := ref + "@" + version
	if version != "" {
		if f := h.charts.files(key); f != nil {
			return f, nil
		}
	}
	file, err := downloadChart(ctx, settings, ref, version, tlsConf)
	if err != nil {
		return nil, err
	}
	f, err := readChartFiles(file)
	if err != nil {
		return nil, err
	}
	if version == "" {
		version = f.version
	}
	f.key, f.version, f.at = ref+"@"+version, version, time.Now()
	h.charts.putFiles(f)
	return f, nil
}

// pickIndexedVersion is version among a chart's versions, or without one
// the newest that isn't a pre-release (or the newest, if all are).
func pickIndexedVersion(versions []indexedVersion, version string) (indexedVersion, error) {
	if len(versions) == 0 {
		return indexedVersion{}, errors.New("not in the repository")
	}
	if version == "" {
		for _, v := range versions {
			if !v.Prerelease {
				return v, nil
			}
		}
		return versions[0], nil
	}
	want := strings.TrimPrefix(version, "v")
	for _, v := range versions {
		if v.Version == version || strings.TrimPrefix(v.Version, "v") == want {
			return v, nil
		}
	}
	// A range, as helm install --version takes one (^1.2, >=2.0.0 <3):
	// the newest version in it.
	if c, err := semver.NewConstraint(version); err == nil {
		for _, v := range versions {
			if sv, err := semver.NewVersion(v.Version); err == nil && c.Check(sv) {
				return v, nil
			}
		}
	}
	return indexedVersion{}, fmt.Errorf("version %s is not in the repository", version)
}

var readmeNames = []string{"readme.md", "readme.txt", "readme"}

// readChartFiles reads a chart archive's values.yaml, README and version.
func readChartFiles(file string) (*chartFiles, error) {
	in, err := os.Open(file) //nolint:gosec // G304: a file Helm's downloader wrote to its cache
	if err != nil {
		return nil, err
	}
	defer func() { _ = in.Close() }()
	files, err := archive.LoadArchiveFiles(in)
	if err != nil {
		return nil, fmt.Errorf("reading the chart archive: %w", err)
	}
	out := &chartFiles{}
	for _, f := range files {
		switch name := path.Clean(f.Name); {
		case name == "values.yaml":
			out.values = f.Data
		case name == "Chart.yaml":
			var meta struct {
				Version string `json:"version"`
			}
			if err := yaml.Unmarshal(f.Data, &meta); err == nil {
				out.version = meta.Version
			}
		case slices.Contains(readmeNames, strings.ToLower(name)) && out.readme == nil:
			out.readme, out.readmeName = f.Data, name
		}
	}
	return out, nil
}

// handleChartValues returns a chart version's default values.
//
// GET /api/v1/helm/charts/values?repoURL=…&chart=podinfo&version=6.7.0
func (h *HelmHandler) handleChartValues(w http.ResponseWriter, r *http.Request) {
	repoURL, chart, version, err := chartQuery(r)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}
	ctx, cancel := answerBy(r)
	defer cancel()
	f, err := h.chartArchiveFiles(ctx, cli.New(), repoURL, chart, version)
	if err != nil {
		h.logger.Warn().Err(noCredentials(err)).Str("repo", withoutUserinfo(repoURL)).Str("chart", chart).Msg("Failed to get chart values")
		writeError(w, r, http.StatusBadGateway, ErrCodeHelmError, err.Error())
		return
	}
	out := HelmChartValues{Version: f.version, Values: string(f.values)}
	if len(f.values) > maxValuesSize {
		out.Values, out.TooLarge = "", true
	}
	writeJSON(w, http.StatusOK, Response{Data: out})
}

// handleChartReadme returns a chart version's README.
//
// GET /api/v1/helm/charts/readme?repoURL=…&chart=podinfo&version=6.7.0
func (h *HelmHandler) handleChartReadme(w http.ResponseWriter, r *http.Request) {
	repoURL, chart, version, err := chartQuery(r)
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
		return
	}
	ctx, cancel := answerBy(r)
	defer cancel()
	f, err := h.chartArchiveFiles(ctx, cli.New(), repoURL, chart, version)
	if err != nil {
		h.logger.Warn().Err(noCredentials(err)).Str("repo", withoutUserinfo(repoURL)).Str("chart", chart).Msg("Failed to get chart README")
		writeError(w, r, http.StatusBadGateway, ErrCodeHelmError, err.Error())
		return
	}
	text, truncated := truncateAtLine(f.readme, maxChartReadmeSize)
	writeJSON(w, http.StatusOK, Response{Data: HelmChartReadme{Version: f.version, Name: f.readmeName, Readme: text, Truncated: truncated}})
}

// truncateAtLine cuts b to at most limit bytes, at a line break when there is one.
func truncateAtLine(b []byte, limit int) (string, bool) {
	if len(b) <= limit {
		return string(b), false
	}
	b = b[:limit]
	if i := bytes.LastIndexByte(b, '\n'); i > 0 {
		b = b[:i+1]
	}
	return string(bytes.ToValidUTF8(b, nil)), true
}

// parseChartRef splits "podinfo@6.7.0" into the chart and its version.
func parseChartRef(ref string) (chart, version string, err error) {
	chart, version, _ = strings.Cut(strings.TrimSpace(ref), "@")
	if err := validateChartName(chart); err != nil {
		return "", "", err
	}
	if version != "" && !chartVersionRegex.MatchString(version) {
		return "", "", fmt.Errorf("version %q is not a chart version", version)
	}
	return chart, version, nil
}

// handleChartLatest finds the newest version of charts in the configured
// repositories, from Helm's cached indexes. A chart may be in several; each
// is listed, with whether it has the installed version.
//
// GET /api/v1/helm/charts/latest?chart=podinfo@6.7.0&chart=ingress-nginx@4.12.0
func (h *HelmHandler) handleChartLatest(w http.ResponseWriter, r *http.Request) {
	refs := r.URL.Query()["chart"]
	if len(refs) > maxChartRefs {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, fmt.Sprintf("ask about at most %d charts at once", maxChartRefs))
		return
	}
	type want struct{ chart, version string }
	wants := make([]want, 0, len(refs))
	for _, ref := range refs {
		c, v, err := parseChartRef(ref)
		if err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidInput, err.Error())
			return
		}
		wants = append(wants, want{c, v})
	}

	settings := cli.New()
	out := []HelmChartLatest{}
	f, err := repo.LoadFile(settings.RepositoryConfig)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError, "failed to read the repository configuration", err.Error())
		return
	}
	for _, e := range f.Repositories {
		file, ok := cachedIndexPath(settings, e.Name)
		if !ok {
			continue
		}
		ix, err := h.loadCachedIndex(file)
		if err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				h.logger.Warn().Err(noCredentials(err)).Str("repo", e.Name).Msg("Skipping a repository index")
			}
			continue
		}
		for _, wnt := range wants {
			if l, ok := latestIn(ix.charts[wnt.chart], wnt.version); ok {
				l.Chart, l.Repo, l.RepoURL = wnt.chart, e.Name, withoutUserinfo(e.URL)
				l.IndexUpdated = ix.updated.UTC().Format(time.RFC3339)
				out = append(out, l)
			}
		}
	}
	writeJSON(w, http.StatusOK, Response{Data: out, Meta: &ResponseMeta{Total: len(out)}})
}

// latestIn is the newest stable version among versions (newest first),
// and a newer pre-release if there is one.
func latestIn(versions []indexedVersion, installed string) (HelmChartLatest, bool) {
	l := HelmChartLatest{Version: installed}
	for _, v := range versions {
		switch {
		case !v.Prerelease && l.Latest == "":
			l.Latest, l.LatestAppVersion = v.Version, v.AppVersion
		case v.Prerelease && l.Latest == "" && l.LatestPrerelease == "":
			l.LatestPrerelease = v.Version
		}
		if installed != "" && strings.TrimPrefix(v.Version, "v") == strings.TrimPrefix(installed, "v") {
			l.HasVersion = true
		}
	}
	if l.Latest == "" && l.LatestPrerelease == "" {
		return l, false
	}
	return l, true
}

// handleUpdateRepos downloads the configured repositories' indexes into
// Helm's cache, as helm repo update does. With ?name=, only that one.
//
// POST /api/v1/helm/repos/update
func (h *HelmHandler) handleUpdateRepos(w http.ResponseWriter, r *http.Request) {
	only := r.URL.Query().Get("name")
	settings := cli.New()
	f, err := repo.LoadFile(settings.RepositoryConfig)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeHelmError, "failed to read the repository configuration", err.Error())
		return
	}
	var entries []*repo.Entry
	for _, e := range f.Repositories {
		if only == "" || e.Name == only {
			entries = append(entries, e)
		}
	}
	if only != "" && len(entries) == 0 {
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound, fmt.Sprintf("repository %q not found in configuration", only))
		return
	}

	sweepStaleUpdates(settings.RepositoryCache, time.Now())
	// Repositories still downloading near the route's deadline say so.
	ctx, cancel := answerBy(r)
	defer cancel()
	results := make([]HelmRepoUpdate, len(entries))
	downloaded := make([]string, len(entries))
	var g errgroup.Group
	g.SetLimit(4)
	for i, e := range entries {
		g.Go(func() error {
			downloaded[i], results[i] = h.downloadRepoIndex(ctx, settings, e)
			return nil
		})
	}
	_ = g.Wait()
	h.installDownloadedIndexes(ctx, settings, entries, downloaded, results)
	writeJSON(w, http.StatusOK, Response{Data: results, Meta: &ResponseMeta{Total: len(results)}})
}

// updateFolderPrefix starts the name of the folder in Helm's repository
// cache that an update downloads a repository's index into.
const updateFolderPrefix = ".update-"

// staleUpdateAge is the age past which an update's folder is a leftover of
// a KubeGlass that stopped before removing it: an update answers within
// its route's timeout, minutes at most.
const staleUpdateAge = time.Hour

// SweepStaleHelmUpdates removes from Helm's repository cache the folders
// of updates a stopped KubeGlass left there, each with an index of up to
// 64 MiB. Call it at startup, after UseHelmHomeIn.
func SweepStaleHelmUpdates() {
	sweepStaleUpdates(cli.New().RepositoryCache, time.Now())
}

// sweepStaleUpdates removes the update folders in cache older than
// staleUpdateAge at now; an update still running keeps its own.
func sweepStaleUpdates(cache string, now time.Time) {
	entries, err := os.ReadDir(cache)
	if err != nil {
		return
	}
	for _, e := range entries {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), updateFolderPrefix) {
			continue
		}
		if info, err := e.Info(); err == nil && now.Sub(info.ModTime()) >= staleUpdateAge {
			_ = os.RemoveAll(filepath.Join(cache, e.Name()))
		}
	}
}

// installLockWait is how long past the downloads' deadline an update
// waits for the repositories file's lock to put the indexes it downloaded
// in place; shorter than answerMargin, so it still answers in time.
const installLockWait = 2 * time.Second

// installDownloadedIndexes puts the indexes downloaded for entries (the
// folders in downloaded, "" for none) in Helm's cache, each only if the
// repositories file still has its repository at its URL: one removed while
// its index downloaded would get its cache back. The file is read again
// under the lock helm repo add and remove take; a file that can't be
// locked for want of permission (mounted read-only) is read without it.
func (h *HelmHandler) installDownloadedIndexes(ctx context.Context, settings *cli.EnvSettings, entries []*repo.Entry, downloaded []string, results []HelmRepoUpdate) {
	defer func() {
		for _, dir := range downloaded {
			if dir != "" {
				_ = os.RemoveAll(dir)
			}
		}
	}()
	if !slices.ContainsFunc(downloaded, func(d string) bool { return d != "" }) {
		return
	}
	// Until the downloads' deadline, as long as the route has time, and
	// installLockWait past it: a repository still downloading at the
	// deadline used the downloads' context up, and the indexes that came
	// are put in place all the same, within the time left to answer
	// (answerMargin).
	until := time.Now()
	if d, ok := ctx.Deadline(); ok && d.After(until) {
		until = d
	}
	lockCtx, cancel := context.WithDeadline(context.WithoutCancel(ctx), until.Add(installLockWait))
	defer cancel()
	unlock, err := lockRepoFile(lockCtx, settings.RepositoryConfig)
	switch {
	case err == nil:
		defer unlock()
	case !errors.Is(err, fs.ErrPermission) && !errors.Is(err, syscall.EROFS):
		for i, dir := range downloaded {
			if dir != "" {
				results[i] = HelmRepoUpdate{Name: entries[i].Name, Error: fmt.Sprintf("%q wasn't updated: another change to the chart repositories held them for longer than there was time to wait; try again", entries[i].Name)}
			}
		}
		return
	}
	f, err := repo.LoadFile(settings.RepositoryConfig)
	if err != nil {
		f = repo.NewFile()
	}
	for i, dir := range downloaded {
		if dir == "" {
			continue
		}
		name := entries[i].Name
		if now := f.Get(name); now == nil || !sameRepoURL(withoutUserinfo(now.URL), withoutUserinfo(entries[i].URL)) {
			results[i] = HelmRepoUpdate{Name: name, Error: fmt.Sprintf("%q was removed or changed while its index downloaded, so it wasn't kept", name)}
			continue
		}
		if err := installRepoIndex(dir, settings.RepositoryCache, name); err != nil {
			results[i] = HelmRepoUpdate{Name: name, Error: fmt.Sprintf("%q's index can't be saved in Helm's cache: %v", name, err)}
		}
	}
}

// updateRepo downloads a configured repository's index into Helm's cache,
// with the repository's credentials and TLS settings, before ctx ends; for
// a caller that holds the repositories file's lock, or adds the repository.
func (h *HelmHandler) updateRepo(ctx context.Context, settings *cli.EnvSettings, e *repo.Entry) HelmRepoUpdate {
	dir, out := h.downloadRepoIndex(ctx, settings, e)
	if dir == "" {
		return out
	}
	defer func() { _ = os.RemoveAll(dir) }()
	if err := installRepoIndex(dir, settings.RepositoryCache, e.Name); err != nil {
		return HelmRepoUpdate{Name: e.Name, Error: fmt.Sprintf("%q's index can't be saved in Helm's cache: %v", e.Name, err)}
	}
	return out
}

// installRepoIndex moves name's index and chart list, downloaded into dir,
// into Helm's cache, each by a rename, so the cache never has half of one.
func installRepoIndex(dir, cache, name string) error {
	for _, file := range []string{helmpath.CacheIndexFile(name), helmpath.CacheChartsFile(name)} {
		if err := os.Rename(filepath.Join(dir, file), filepath.Join(cache, file)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	return nil
}

// downloadRepoIndex downloads a configured repository's index, with the
// repository's credentials and TLS settings, before ctx ends, into a new
// folder in Helm's cache (on its file system, so it moves into place by a
// rename), which it returns ("" when the download failed, and out says why).
func (h *HelmHandler) downloadRepoIndex(ctx context.Context, settings *cli.EnvSettings, e *repo.Entry) (dir string, out HelmRepoUpdate) {
	out = HelmRepoUpdate{Name: e.Name}
	// Helm's errors name the index URL, credentials included.
	defer func() { out.Error = withoutCredentials(out.Error) }()
	if ctx.Err() != nil {
		out.Error = fmt.Sprintf("%q wasn't updated: there was no time left; try again", e.Name)
		return "", out
	}
	if _, ok := cachedIndexPath(settings, e.Name); !ok {
		out.Error = "the repository's name can't be a file name"
		return "", out
	}
	if err := validateRepoURL(ctx, e.URL); err != nil {
		out.Error = err.Error()
		return "", out
	}
	tlsConf, err := repoTLSConfig(e, e.InsecureSkipTLSVerify)
	if err != nil {
		out.Error = err.Error()
		return "", out
	}
	cr, err := repo.NewChartRepository(e, repoGetters(settings, helmTransport(ctx, maxChartIndexSize, tlsConf)))
	if err != nil {
		out.Error = err.Error()
		return "", out
	}
	if err := os.MkdirAll(settings.RepositoryCache, 0o750); err != nil {
		out.Error = fmt.Sprintf("Helm's cache %s can't be made: %v", settings.RepositoryCache, err)
		return "", out
	}
	dir, err = os.MkdirTemp(settings.RepositoryCache, updateFolderPrefix)
	if err != nil {
		out.Error = fmt.Sprintf("Helm's cache %s can't be written: %v", settings.RepositoryCache, err)
		return "", out
	}
	cr.CachePath = dir
	if _, err := cr.DownloadIndexFile(); err != nil {
		_ = os.RemoveAll(dir)
		h.logger.Warn().Err(noCredentials(err)).Str("repo", e.Name).Msg("Failed to update repository index")
		out.Error = downloadFailed(ctx, fmt.Errorf("%q can't be reached or has no valid index: %w", e.Name, err)).Error()
		return "", out
	}
	out.Updated = time.Now().UTC().Format(time.RFC3339)
	return dir, out
}
