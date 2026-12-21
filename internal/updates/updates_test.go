// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package updates

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestNewer(t *testing.T) {
	t.Parallel()
	cases := []struct {
		a, b string
		want bool
	}{
		{"1.0.2", "1.0.1", true},
		{"1.1.0", "1.0.9", true},
		{"2.0.0", "1.99.99", true},
		{"1.0.10", "1.0.9", true}, // numbers, not text
		{"1.0.1", "1.0.1", false},
		{"1.0.0", "1.0.1", false},
		{"v1.0.2", "1.0.1", true},
		{"1.1.0", "1.1.0-rc.1", true}, // a release is newer than its pre-release
		{"1.1.0-rc.2", "1.1.0", false},
		{"1.1.0-rc.2", "1.1.0-rc.1", false}, // pre-releases of one version count as the same
		{"1.0.2", "dev", false},
		{"1.0.2", "v1.0.1-3-gabc1234", false},
		{"latest", "1.0.1", false},
	}
	for _, c := range cases {
		if got := Newer(c.a, c.b); got != c.want {
			t.Errorf("Newer(%q, %q) = %v, want %v", c.a, c.b, got, c.want)
		}
	}
}

func TestIsRelease(t *testing.T) {
	t.Parallel()
	for v, want := range map[string]bool{
		"1.0.1": true, "v1.0.1": true, "1.1.0-rc.1": true, "1.1.0-rc1": true, "1.1.0-beta.2.1": true,
		"dev": false, "": false, "v1.0.1-3-gabc1234": false, "v1.0.1-dirty": false, "abc1234": false,
	} {
		if got := IsRelease(v); got != want {
			t.Errorf("IsRelease(%q) = %v, want %v", v, got, want)
		}
	}
}

// fakeGitHub answers as GitHub's releases/latest does, with tag and status,
// and counts the requests.
type fakeGitHub struct {
	mu        sync.Mutex
	tag       string
	status    int
	body      string
	requests  atomic.Int32
	userAgent atomic.Value
}

func (f *fakeGitHub) set(tag string, status int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tag, f.status, f.body = tag, status, ""
}

func (f *fakeGitHub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.requests.Add(1)
	f.userAgent.Store(r.Header.Get("User-Agent"))
	f.mu.Lock()
	tag, status, body := f.tag, f.status, f.body
	f.mu.Unlock()
	if status != 0 && status != http.StatusOK {
		http.Error(w, `{"message":"API rate limit exceeded"}`, status)
		return
	}
	if body == "" {
		body = `{"tag_name":"` + tag + `","draft":false,"prerelease":false,"published_at":"2026-12-22T10:00:00Z","body":"notes"}`
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write([]byte(body))
}

func newTestChecker(t *testing.T, current string, enabled *atomic.Bool, gh *fakeGitHub, now func() time.Time) *Checker {
	t.Helper()
	srv := httptest.NewServer(gh)
	t.Cleanup(srv.Close)
	opts := []Option{WithURL(srv.URL)}
	if now != nil {
		opts = append(opts, WithClock(now))
	}
	return NewChecker(current, enabled.Load, Detected{Method: MethodHomebrew, GOOS: "darwin", GOARCH: "arm64"}, "KubeGlass/test", opts...)
}

func on() *atomic.Bool { b := &atomic.Bool{}; b.Store(true); return b }

// The first status checks, and says a newer release is out, where its
// notes are and how to install it.
func TestStatusChecksFirstAndReportsANewerRelease(t *testing.T) {
	t.Parallel()
	gh := &fakeGitHub{tag: "v1.0.2"}
	c := newTestChecker(t, "1.0.1", on(), gh, nil)

	s := c.Status(context.Background())
	if !s.Enabled || !s.Release || !s.Available {
		t.Fatalf("status = %+v, want enabled, a release, and an update available", s)
	}
	if s.Current != "1.0.1" || s.Latest != "1.0.2" {
		t.Errorf("current, latest = %q, %q, want 1.0.1, 1.0.2", s.Current, s.Latest)
	}
	if s.NotesURL != "https://github.com/kubeglass/kubeglass/releases/tag/v1.0.2" {
		t.Errorf("notes URL = %q", s.NotesURL)
	}
	if s.PublishedAt == nil || !s.PublishedAt.Equal(time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)) {
		t.Errorf("published at = %v", s.PublishedAt)
	}
	if s.CheckedAt == nil || s.Error != "" {
		t.Errorf("checked at %v, error %q", s.CheckedAt, s.Error)
	}
	if len(s.Install.Commands) != 1 || s.Install.Commands[0] != "brew upgrade kubeglass/tap/kubeglass" {
		t.Errorf("install = %+v", s.Install)
	}
	if ua, _ := gh.userAgent.Load().(string); ua != "KubeGlass/test" {
		t.Errorf("User-Agent = %q, want KubeGlass/test", ua)
	}

	// A second status uses the answer it has.
	c.Status(context.Background())
	if n := gh.requests.Load(); n != 1 {
		t.Errorf("requests = %d, want 1", n)
	}
}

func TestStatusUpToDate(t *testing.T) {
	t.Parallel()
	for _, current := range []string{"1.0.2", "v1.0.2", "1.0.3"} {
		c := newTestChecker(t, current, on(), &fakeGitHub{tag: "v1.0.2"}, nil)
		if s := c.Status(context.Background()); s.Available || s.Latest != "1.0.2" {
			t.Errorf("running %s: available %v, latest %q, want not available, 1.0.2", current, s.Available, s.Latest)
		}
	}
}

// With update_check off, or a build that isn't a release, nothing asks GitHub.
func TestNoRequestWhenOffOrNotARelease(t *testing.T) {
	t.Parallel()
	off := &atomic.Bool{}
	gh := &fakeGitHub{tag: "v1.0.2"}
	c := newTestChecker(t, "1.0.1", off, gh, nil)
	if s := c.Status(context.Background()); s.Enabled || s.Available || s.CheckedAt != nil {
		t.Errorf("off: status = %+v", s)
	}
	c.CheckNow(context.Background())

	gh2 := &fakeGitHub{tag: "v1.0.2"}
	dev := newTestChecker(t, "v1.0.1-3-gabc1234", on(), gh2, nil)
	if s := dev.Status(context.Background()); s.Release || s.Available || s.CheckedAt != nil {
		t.Errorf("not a release: status = %+v", s)
	}
	dev.CheckNow(context.Background())

	if gh.requests.Load()+gh2.requests.Load() != 0 {
		t.Errorf("requests = %d and %d, want none", gh.requests.Load(), gh2.requests.Load())
	}
}

// Turning update_check off hides an update found before; on again, it shows.
func TestTurningChecksOffHidesTheUpdate(t *testing.T) {
	t.Parallel()
	enabled := on()
	c := newTestChecker(t, "1.0.1", enabled, &fakeGitHub{tag: "v1.0.2"}, nil)
	if !c.Status(context.Background()).Available {
		t.Fatal("no update available")
	}
	enabled.Store(false)
	if s := c.Status(context.Background()); s.Enabled || s.Available {
		t.Errorf("off: enabled %v, available %v", s.Enabled, s.Available)
	}
	enabled.Store(true)
	if !c.Status(context.Background()).Available {
		t.Error("on again: no update available")
	}
}

func TestFailedChecksSayWhy(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name   string
		status int
		body   string
		tag    string
		want   string
	}{
		{"rate limited", http.StatusForbidden, "", "v1.0.2", ErrStatus},
		{"no releases", http.StatusNotFound, "", "", ErrStatus},
		{"not JSON", 0, "<html>", "", ErrResponse},
		{"a tag that isn't a version", 0, "", "nightly", ErrResponse},
		{"a pre-release", 0, `{"tag_name":"v1.1.0-rc.1","prerelease":true}`, "", ErrResponse},
	}
	for _, tc := range cases {
		gh := &fakeGitHub{tag: tc.tag, status: tc.status, body: tc.body}
		c := newTestChecker(t, "1.0.1", on(), gh, nil)
		s := c.Status(context.Background())
		if s.Error != tc.want || s.ErrorDetail == "" || s.CheckedAt == nil || s.Available || s.Latest != "" {
			t.Errorf("%s: status = %+v, want error %q with detail", tc.name, s, tc.want)
		}
	}

	c := NewChecker("1.0.1", on().Load, Detected{}, "KubeGlass/test", WithURL("http://127.0.0.1:1/unreachable"))
	if s := c.Status(context.Background()); s.Error != ErrUnreachable {
		t.Errorf("unreachable: error = %q, want %q", s.Error, ErrUnreachable)
	}
}

// After a failure the last good answer stays, and the next good one
// clears the error.
func TestAFailureKeepsTheLastAnswer(t *testing.T) {
	t.Parallel()
	gh := &fakeGitHub{tag: "v1.0.2"}
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	clock := func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	advance := func(d time.Duration) { mu.Lock(); now = now.Add(d); mu.Unlock() }
	c := newTestChecker(t, "1.0.1", on(), gh, clock)

	c.Status(context.Background())
	gh.set("", http.StatusBadGateway)
	advance(time.Minute)
	s := c.CheckNow(context.Background())
	if s.Error != ErrStatus || s.Latest != "1.0.2" || !s.Available {
		t.Errorf("after a failure: %+v, want the error and 1.0.2 still", s)
	}
	gh.set("v1.0.3", 0)
	advance(time.Minute)
	if s := c.CheckNow(context.Background()); s.Error != "" || s.Latest != "1.0.3" {
		t.Errorf("after recovering: %+v, want no error and 1.0.3", s)
	}
}

// Check now asks GitHub at most once every few seconds, however often
// someone clicks.
func TestCheckNowIsRateLimited(t *testing.T) {
	t.Parallel()
	gh := &fakeGitHub{tag: "v1.0.2"}
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	clock := func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	c := newTestChecker(t, "1.0.1", on(), gh, clock)
	for range 5 {
		c.CheckNow(context.Background())
	}
	if n := gh.requests.Load(); n != 1 {
		t.Errorf("requests after five clicks = %d, want 1", n)
	}
	mu.Lock()
	now = now.Add(manualCheckGap)
	mu.Unlock()
	c.CheckNow(context.Background())
	if n := gh.requests.Load(); n != 2 {
		t.Errorf("requests once the gap passed = %d, want 2", n)
	}
}

// Many first requests at once ask GitHub once.
func TestConcurrentFirstStatusesCheckOnce(t *testing.T) {
	t.Parallel()
	gh := &fakeGitHub{tag: "v1.0.2"}
	c := newTestChecker(t, "1.0.1", on(), gh, nil)
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() { c.Status(context.Background()) })
	}
	wg.Wait()
	if n := gh.requests.Load(); n != 1 {
		t.Errorf("requests = %d, want 1", n)
	}
}

// The background loop checks when the next check is due, and not before.
func TestRunChecksWhenDue(t *testing.T) {
	t.Parallel()
	gh := &fakeGitHub{tag: "v1.0.2"}
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	clock := func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	c := newTestChecker(t, "1.0.1", on(), gh, clock)

	c.mu.Lock()
	c.next = now.Add(time.Hour)
	c.mu.Unlock()
	if c.due() {
		t.Error("due an hour early")
	}
	mu.Lock()
	now = now.Add(time.Hour)
	mu.Unlock()
	if !c.due() {
		t.Error("not due when the time came")
	}
	c.Check(context.Background())
	if c.due() {
		t.Error("due again right after a check")
	}
	if d := c.untilNext(); d != retryAfter {
		t.Errorf("sleep after a check = %v, want %v (it wakes hourly to see setting changes)", d, retryAfter)
	}
}

// With checks off the loop sleeps an hour, also when a check was due
// before they were turned off, rather than waking every second.
func TestRunSleepsAnHourWhileChecksAreOff(t *testing.T) {
	t.Parallel()
	enabled := on()
	now := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	c := newTestChecker(t, "1.0.1", enabled, &fakeGitHub{tag: "v1.0.2"}, func() time.Time { return now })
	c.mu.Lock()
	c.next = now.Add(-time.Minute)
	c.mu.Unlock()
	if d := c.untilNext(); d != time.Second {
		t.Errorf("on and overdue: sleep %v, want 1s", d)
	}
	enabled.Store(false)
	if c.due() {
		t.Error("due while off")
	}
	if d := c.untilNext(); d != retryAfter {
		t.Errorf("off: sleep %v, want %v", d, retryAfter)
	}
}

func TestRunStopsWithItsContext(t *testing.T) {
	t.Parallel()
	c := newTestChecker(t, "1.0.1", on(), &fakeGitHub{tag: "v1.0.2"}, nil)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { c.Run(ctx); close(done) }()
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run didn't return after its context ended")
	}
}
