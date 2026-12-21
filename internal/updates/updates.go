// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package updates asks GitHub once a day for KubeGlass's newest release, so
// that admins see when a newer one is out and how to install it the way this
// copy was installed. The request carries no data about the clusters.
package updates

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
)

const (
	// LatestURL is GitHub's newest published release of KubeGlass. GitHub
	// leaves drafts and pre-releases out of it.
	LatestURL = "https://api.github.com/repos/kubeglass/kubeglass/releases/latest"
	// releasesURL is where a release's notes and files are.
	releasesURL = "https://github.com/kubeglass/kubeglass/releases"

	// checkEvery is how long a successful check lasts.
	checkEvery = 24 * time.Hour
	// retryAfter is how long to wait after a check that failed.
	retryAfter = time.Hour
	// firstCheckAfter lets the server finish starting before it asks.
	firstCheckAfter = 30 * time.Second
	// manualCheckGap is the shortest time between two checks someone asks for.
	manualCheckGap = 10 * time.Second
	// requestTimeout bounds one request to GitHub.
	requestTimeout = 10 * time.Second
	// maxBody is more than GitHub's answer for a release ever is.
	maxBody = 1 << 20
)

// Why a check failed, for the UI to say in the user's language.
const (
	ErrUnreachable = "unreachable"  // no answer: offline, a firewall, DNS
	ErrStatus      = "status"       // GitHub answered with an error status
	ErrResponse    = "bad_response" // the answer wasn't a release KubeGlass reads
)

// Status is what the Updates API reports.
type Status struct {
	// Enabled is whether checks are on (update_check).
	Enabled bool `json:"enabled"`
	// Release is whether this build is a release; checks run only for one.
	Release bool `json:"release"`
	// Current is the running version without its "v", as "1.0.1".
	Current string `json:"current"`
	// Latest is the newest release, as "1.0.2", once a check succeeded.
	Latest string `json:"latest,omitempty"`
	// Available is whether Latest is newer than Current.
	Available bool `json:"available"`
	// PublishedAt is when Latest was released.
	PublishedAt *time.Time `json:"publishedAt,omitempty"`
	// NotesURL is Latest's release page.
	NotesURL string `json:"notesUrl,omitempty"`
	// CheckedAt is when the last check finished, whether or not it worked.
	CheckedAt *time.Time `json:"checkedAt,omitempty"`
	// Error is why the last check failed (ErrUnreachable, ErrStatus or
	// ErrResponse), empty when it worked; ErrorDetail says more, in English.
	Error       string `json:"error,omitempty"`
	ErrorDetail string `json:"errorDetail,omitempty"`
	// Install says how to install Latest the way this copy was installed.
	Install Install `json:"install"`
}

// release is the newest release a check found.
type release struct {
	version     string
	publishedAt time.Time
}

// Checker keeps the result of the last check and runs one when it is due.
type Checker struct {
	url     string
	client  *http.Client
	current string
	enabled func() bool
	install Detected
	now     func() time.Time
	logger  zerolog.Logger

	// checkMu lets one check run at a time.
	checkMu sync.Mutex

	mu        sync.Mutex
	latest    *release
	checkedAt time.Time
	errKind   string
	errDetail string
	// next is when the background loop checks again.
	next time.Time
	// manualAt is when someone last asked for a check.
	manualAt time.Time
}

// Option changes a Checker; tests use them.
type Option func(*Checker)

// WithURL asks url instead of GitHub.
func WithURL(url string) Option { return func(c *Checker) { c.url = url } }

// WithClient sends the requests with client.
func WithClient(client *http.Client) Option { return func(c *Checker) { c.client = client } }

// WithClock reads the time from now.
func WithClock(now func() time.Time) Option { return func(c *Checker) { c.now = now } }

// NewChecker returns a Checker for the running version current. enabled is
// read before every check, so turning update_check off in Settings stops
// them. install is how this copy was installed (Detect).
func NewChecker(current string, enabled func() bool, install Detected, userAgent string, opts ...Option) *Checker {
	c := &Checker{
		url:     LatestURL,
		current: strings.TrimPrefix(current, "v"),
		enabled: enabled,
		install: install,
		now:     time.Now,
		logger:  log.With().Str("component", "updates").Logger(),
	}
	for _, o := range opts {
		o(c)
	}
	if c.client == nil {
		transport := http.DefaultTransport.(*http.Transport).Clone()
		c.client = &http.Client{Timeout: requestTimeout, Transport: &userAgentTransport{agent: userAgent, next: transport}}
	}
	return c
}

// userAgentTransport names KubeGlass to GitHub, which refuses requests
// without a User-Agent.
type userAgentTransport struct {
	agent string
	next  http.RoundTripper
}

func (t *userAgentTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("User-Agent", t.agent)
	return t.next.RoundTrip(r)
}

// Run checks after the server has started, then once a day (an hour after
// a failure), until ctx ends.
func (c *Checker) Run(ctx context.Context) {
	c.mu.Lock()
	c.next = c.now().Add(firstCheckAfter)
	c.mu.Unlock()
	timer := time.NewTimer(firstCheckAfter)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		if c.due() {
			c.Check(ctx)
		}
		timer.Reset(c.untilNext())
	}
}

// due reports whether the background loop should check now.
func (c *Checker) due() bool {
	if !c.canCheck() {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return !c.now().Before(c.next)
}

// untilNext is how long the background loop sleeps: until the next check,
// but an hour at most, which notices update_check being turned on and a
// computer that slept past the next check.
func (c *Checker) untilNext() time.Duration {
	if !c.canCheck() {
		return retryAfter
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return min(max(c.next.Sub(c.now()), time.Second), retryAfter)
}

// canCheck reports whether checks run: they are on, and this is a release.
func (c *Checker) canCheck() bool {
	return c.enabled() && IsRelease(c.current)
}

// Check asks GitHub for the newest release now and keeps the answer.
func (c *Checker) Check(ctx context.Context) {
	c.checkMu.Lock()
	defer c.checkMu.Unlock()
	c.check(ctx)
}

// check is Check with checkMu held.
func (c *Checker) check(ctx context.Context) {
	found, kind, err := c.fetch(ctx)
	now := c.now()
	c.mu.Lock()
	defer c.mu.Unlock()
	c.checkedAt = now
	if err != nil {
		c.errKind, c.errDetail = kind, err.Error()
		c.next = now.Add(retryAfter)
		c.logger.Debug().Err(err).Msg("Couldn't check for a newer KubeGlass")
		return
	}
	c.errKind, c.errDetail = "", ""
	c.latest = found
	c.next = now.Add(checkEvery)
	if Newer(found.version, c.current) {
		c.logger.Info().Str("current", c.current).Str("latest", found.version).Msg("A newer KubeGlass is available")
	}
}

// checkIfNever checks unless a check has finished, also one that ran while
// it waited for another to end.
func (c *Checker) checkIfNever(ctx context.Context) {
	c.checkMu.Lock()
	defer c.checkMu.Unlock()
	c.mu.Lock()
	never := c.checkedAt.IsZero()
	c.mu.Unlock()
	if never {
		c.check(ctx)
	}
}

// CheckNow is Check for someone who asked, at most once every few seconds,
// and only when checks run. It returns the status afterwards.
func (c *Checker) CheckNow(ctx context.Context) Status {
	if c.canCheck() {
		c.mu.Lock()
		allowed := c.manualAt.IsZero() || c.now().Sub(c.manualAt) >= manualCheckGap
		if allowed {
			c.manualAt = c.now()
		}
		c.mu.Unlock()
		if allowed {
			c.Check(ctx)
		}
	}
	return c.Status(ctx)
}

// Status reports the last check. When checks run and none has finished
// yet (just after start, or update_check was just turned on), it checks
// first, so the answer is never "not checked yet" for long.
func (c *Checker) Status(ctx context.Context) Status {
	enabled := c.enabled()
	s := Status{Enabled: enabled, Release: IsRelease(c.current), Current: c.current}
	if enabled && s.Release {
		c.checkIfNever(ctx)
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.checkedAt.IsZero() {
		at := c.checkedAt
		s.CheckedAt = &at
	}
	s.Error, s.ErrorDetail = c.errKind, c.errDetail
	if c.latest != nil {
		s.Latest = c.latest.version
		s.NotesURL = NotesURL(c.latest.version)
		if !c.latest.publishedAt.IsZero() {
			at := c.latest.publishedAt
			s.PublishedAt = &at
		}
		s.Available = enabled && s.Release && Newer(c.latest.version, c.current)
		s.Install = c.install.For(c.latest.version)
	} else {
		s.Install = c.install.For("")
	}
	return s
}

// NotesURL is the release page of version.
func NotesURL(version string) string {
	return releasesURL + "/tag/v" + strings.TrimPrefix(version, "v")
}

// fetch asks GitHub for the newest release. On failure it also returns
// which kind of failure it was.
func (c *Checker) fetch(ctx context.Context) (*release, string, error) {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.url, nil)
	if err != nil {
		return nil, ErrUnreachable, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	resp, err := c.client.Do(req)
	if err != nil {
		return nil, ErrUnreachable, fmt.Errorf("couldn't reach GitHub: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxBody))
		return nil, ErrStatus, fmt.Errorf("GitHub answered %s", resp.Status)
	}
	var body struct {
		TagName     string    `json:"tag_name"`
		Draft       bool      `json:"draft"`
		Prerelease  bool      `json:"prerelease"`
		PublishedAt time.Time `json:"published_at"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxBody)).Decode(&body); err != nil {
		return nil, ErrResponse, fmt.Errorf("couldn't read GitHub's answer: %w", err)
	}
	if body.Draft || body.Prerelease {
		return nil, ErrResponse, errors.New("GitHub's newest release is a draft or a pre-release")
	}
	if !stableTag.MatchString(body.TagName) {
		return nil, ErrResponse, fmt.Errorf("GitHub's newest release has the tag %q, which isn't a version", body.TagName)
	}
	return &release{version: strings.TrimPrefix(body.TagName, "v"), publishedAt: body.PublishedAt}, "", nil
}

var (
	// stableTag is a release's tag: v1.2.3.
	stableTag = regexp.MustCompile(`^v\d+\.\d+\.\d+$`)
	// releaseVersion is a release's version, as web/src/lib/app-version.ts
	// isRelease reads it: 1.2.3 or 1.3.0-rc.1, with or without a "v", but
	// not "dev", a commit, or a build between tags (v1.2.3-4-gabc1234).
	releaseVersion = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)(?:-((?:alpha|beta|rc)(?:\.?\d+)?(?:\.\d+)*))?$`)
)

// IsRelease reports whether version is a release's.
func IsRelease(version string) bool { return releaseVersion.MatchString(version) }

// Newer reports whether release version a is newer than b. A pre-release
// is older than its release (1.3.0-rc.1 < 1.3.0); two pre-releases of the
// same version count as the same. A version that isn't a release's is
// never newer, and nothing is newer than it.
func Newer(a, b string) bool {
	pa, oka := parse(a)
	pb, okb := parse(b)
	if !oka || !okb {
		return false
	}
	for i := range 3 {
		if pa.nums[i] != pb.nums[i] {
			return pa.nums[i] > pb.nums[i]
		}
	}
	return !pa.pre && pb.pre
}

type parsed struct {
	nums [3]int
	pre  bool
}

func parse(version string) (parsed, bool) {
	m := releaseVersion.FindStringSubmatch(version)
	if m == nil {
		return parsed{}, false
	}
	var p parsed
	for i := range 3 {
		n, err := strconv.Atoi(m[i+1])
		if err != nil {
			return parsed{}, false
		}
		p.nums[i] = n
	}
	p.pre = m[4] != ""
	return p, true
}
