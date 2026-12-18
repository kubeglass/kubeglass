// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

// The web UI's hashed files don't count against the per-client limit: a
// page's first load fetches dozens of them, and behind a proxy KubeGlass
// doesn't trust, every user's count against the same one.
func TestRateLimit_LeavesOutTheWebUIsFiles(t *testing.T) {
	srv := basePathServer(t, func(c *config.AppConfig) { c.RateLimit, c.RateBurst = 1, 2 })
	for i := range 50 {
		resp, err := http.Get(srv.URL + "/kubeglass/assets/index-abc.js")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("asset request %d answered %d", i+1, resp.StatusCode)
		}
	}
	limited := false
	for range 5 {
		resp, err := http.Get(srv.URL + "/kubeglass/auth/session")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		limited = limited || resp.StatusCode == http.StatusTooManyRequests
	}
	if !limited {
		t.Error("other requests should still be limited")
	}
}

// A bulk change from the browser spent the client's limit, and the app's
// health check got 429, which it can read as the server being down. The
// liveness checks answer from memory and aren't limited; /readyz, which
// asks the API server, is.
func TestRateLimit_LeavesOutTheLivenessChecks(t *testing.T) {
	srv := basePathServer(t, func(c *config.AppConfig) { c.RateLimit, c.RateBurst = 1, 2 })
	for _, path := range []string{"/healthz", "/livez", "/kubeglass/healthz", "/kubeglass/livez"} {
		for i := range 10 {
			resp, err := http.Get(srv.URL + path)
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("%s request %d answered %d", path, i+1, resp.StatusCode)
			}
		}
	}
	limited := false
	for range 5 {
		resp, err := http.Get(srv.URL + "/kubeglass/auth/session")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		limited = limited || resp.StatusCode == http.StatusTooManyRequests
	}
	if !limited {
		t.Error("other requests should still be limited")
	}
}

// In oidc and token modes, requests that come with X-Forwarded-For from an
// address KUBEGLASS_TRUSTED_PROXIES doesn't name mean a proxy KubeGlass
// doesn't know of: the server says so once, and how to fix it.
func TestRateLimit_WarnsOnceAboutAProxyItDoesNotTrust(t *testing.T) {
	var logs syncBuffer
	saved := log.Logger
	log.Logger = zerolog.New(&logs)
	t.Cleanup(func() { log.Logger = saved })

	send := func(mode string) string {
		before := len(logs.String())
		s := loginTestServer(t, &config.AppConfig{AuthMode: mode, RateLimit: 100, RateBurst: 200})
		s.registerMiddleware()
		h := middleware.Chain(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }), s.globalMiddleware...)
		for _, client := range []string{"203.0.113.9", "198.51.100.20", "203.0.113.9"} {
			req := httptest.NewRequest(http.MethodGet, "/auth/session", nil)
			req.RemoteAddr = "10.42.0.17:41000" // an ingress controller's pod
			req.Header.Set("X-Forwarded-For", client)
			h.ServeHTTP(httptest.NewRecorder(), req)
		}
		return logs.String()[before:]
	}
	var warnings []string
	for line := range strings.SplitSeq(send("token"), "\n") {
		if strings.Contains(line, "KUBEGLASS_TRUSTED_PROXIES") {
			warnings = append(warnings, line)
		}
	}
	if len(warnings) != 1 || !strings.Contains(warnings[0], `"level":"warn"`) || !strings.Contains(warnings[0], "one rate limit") || !strings.Contains(warnings[0], `"proxy":"10.42.0.17"`) {
		t.Errorf("token mode warned %q, want one warning that every client shares one rate limit, naming the proxy", warnings)
	}
	if got := send("local"); strings.Contains(got, "KUBEGLASS_TRUSTED_PROXIES") {
		t.Errorf("local mode logged:\n%s", got)
	}
}

// The Overview of a user with 100 allowed namespaces asks for 7 lists in
// each at once: 700 namespaces against a burst of 200, so lists gave up on
// dozens of namespaces and the headline counted "28 of 50". A request's
// namespaces have their own bucket, with a burst of 1,000 by default, and
// the client's other reads keep theirs.
func TestRateLimit_GivesTheNamespacesOfAListInManyTheirOwnBucket(t *testing.T) {
	// One a second refills too slowly to matter here: 200 reads in a row
	// would have to take 7 seconds for the bucket to keep up. At 100 a
	// second 200 reads took long enough, under -race, that none was refused.
	srv := basePathServer(t, func(c *config.AppConfig) { c.RateLimit, c.RateBurst = 1, 200 })
	names := make([]string, 100)
	for i := range names {
		names[i] = fmt.Sprintf("ns-%03d", i)
	}
	q := url.Values{"path": {"/api/v1/namespaces/{namespace}/pods"}, "namespaces": {strings.Join(names, ",")}}
	refused := 0
	for range 7 {
		resp, err := http.Get(srv.URL + "/kubeglass/api/v1/per-namespace?" + q.Encode())
		if err != nil {
			t.Fatal(err)
		}
		var out struct {
			Data []struct {
				Status int `json:"status"`
			} `json:"data"`
		}
		err = json.NewDecoder(resp.Body).Decode(&out)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || err != nil || len(out.Data) != 100 {
			t.Fatalf("answered %d (%v) with %d namespaces", resp.StatusCode, err, len(out.Data))
		}
		for _, a := range out.Data {
			if a.Status == http.StatusTooManyRequests {
				refused++
			}
		}
	}
	if refused > 0 {
		t.Errorf("%d of 700 namespaces refused by the rate limit, want none", refused)
	}
	// The plain reads' bucket is as it was: 200, less the 7 requests.
	limited := 0
	for range 200 {
		resp, err := http.Get(srv.URL + "/kubeglass/auth/session")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode == http.StatusTooManyRequests {
			limited++
		}
	}
	if limited == 0 {
		t.Error("200 plain reads after 7 requests went through: they should still be limited at the burst of 200")
	}
}
