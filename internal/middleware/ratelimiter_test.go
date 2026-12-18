// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
)

// ParseTrustedProxies tests

// httptestProxy trusts httptest's requests, which come from 192.0.2.1.
var httptestProxy = []*net.IPNet{{IP: net.IPv4(192, 0, 2, 0).To4(), Mask: net.CIDRMask(24, 32)}}

func TestParseTrustedProxies(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		input string
		want  int // expected number of parsed CIDRs
	}{
		{name: "empty string", input: "", want: 0},
		{name: "whitespace only", input: "   ", want: 0},
		{name: "single CIDR", input: "10.0.0.0/8", want: 1},
		{name: "multiple CIDRs", input: "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16", want: 3},
		{name: "CIDRs with whitespace", input: " 10.0.0.0/8 , 172.16.0.0/12 ", want: 2},
		{name: "trailing comma", input: "10.0.0.0/8,", want: 1},
		{name: "empty entries between commas", input: "10.0.0.0/8,,172.16.0.0/12", want: 2},
		{name: "IPv6 CIDR", input: "::1/128", want: 1},
		{name: "addresses", input: "10.1.2.3, fd00::1", want: 2},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got, err := ParseTrustedProxies(tt.input)
			if err != nil || len(got) != tt.want {
				t.Errorf("ParseTrustedProxies(%q) = %d CIDRs, %v; want %d", tt.input, len(got), err, tt.want)
			}
		})
	}
}

// An entry that is neither a CIDR nor an address is an error, also when
// others are fine: skipped, a list of typos left nothing to check, and
// impersonation mode believed X-Forwarded-User from any address.
func TestParseTrustedProxies_RefusesWhatIsNotACIDR(t *testing.T) {
	t.Parallel()
	for _, input := range []string{"10.0.0.0/88", "bad,worse", "10.0.0.0/8,not-a-cidr"} {
		got, err := ParseTrustedProxies(input)
		if err == nil || got != nil {
			t.Errorf("ParseTrustedProxies(%q) = %v, %v; want an error", input, got, err)
		}
	}
	_, err := ParseTrustedProxies("10.0.0.0/8, 10.0.0.0/88, proxy.local")
	if err == nil || !strings.Contains(err.Error(), `"10.0.0.0/88", "proxy.local"`) {
		t.Errorf("error %v, want both bad entries named", err)
	}
	nets, _ := ParseTrustedProxies("10.1.2.3")
	if len(nets) != 1 || !nets[0].Contains(net.ParseIP("10.1.2.3")) || nets[0].Contains(net.ParseIP("10.1.2.4")) {
		t.Errorf("an address stands for itself alone: %v", nets)
	}
}

// With no trusted proxy, impersonation mode believes no one's headers.
func TestAuthMiddleware_ImpersonationMode_NoTrustedProxy(t *testing.T) {
	t.Parallel()
	handler := AuthMiddleware(context.Background(), AuthConfig{AuthMode: "impersonation"})(
		http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }),
	)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("X-Forwarded-User", "attacker")
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Errorf("status = %d, want 403", rec.Code)
	}
}

// SensitiveRateLimiter tests

func TestSensitiveRateLimiter_EnforcesStricterLimits(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})
	defer close(done)

	// Very strict: 1 req/s, burst of 1.
	limiter := SensitiveRateLimiter(1, 1, done, nil)
	handler := limiter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// First request should succeed (burst allows 1).
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
	req.RemoteAddr = "10.0.0.50:12345"
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("first request should succeed, got %d", rec.Code)
	}

	// Rapid subsequent requests should be rate-limited.
	rateLimited := false
	for i := 0; i < 10; i++ {
		rec = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
		req.RemoteAddr = "10.0.0.50:12345"
		handler.ServeHTTP(rec, req)
		if rec.Code == http.StatusTooManyRequests {
			rateLimited = true
			break
		}
	}
	if !rateLimited {
		t.Error("SensitiveRateLimiter should enforce rate limits")
	}
}

// PathPrefixRateLimiter tests

func TestPathPrefixRateLimiter_LimitsMatchingPaths(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})
	defer close(done)

	baseLimiter := RateLimiter(1, 1, done, nil)
	limiter := PathPrefixRateLimiter(baseLimiter, "/api/v1/auth", "/api/v1/exec")

	handler := limiter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// First request to matching path succeeds.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
	req.RemoteAddr = "10.0.0.60:12345"
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("first auth request should succeed, got %d", rec.Code)
	}

	// Rapid requests to matching path get rate-limited.
	rateLimited := false
	for i := 0; i < 10; i++ {
		rec = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", nil)
		req.RemoteAddr = "10.0.0.60:12345"
		handler.ServeHTTP(rec, req)
		if rec.Code == http.StatusTooManyRequests {
			rateLimited = true
			break
		}
	}
	if !rateLimited {
		t.Error("matching path should be rate-limited")
	}
}

func TestPathPrefixRateLimiter_PassesNonMatchingPaths(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})
	defer close(done)

	baseLimiter := RateLimiter(1, 1, done, nil)
	limiter := PathPrefixRateLimiter(baseLimiter, "/api/v1/auth")

	handler := limiter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// Many requests to non-matching path should all succeed (no rate limit applied).
	for i := 0; i < 10; i++ {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil)
		req.RemoteAddr = "10.0.0.70:12345"
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Errorf("non-matching path request %d should pass, got %d", i, rec.Code)
		}
	}
}

// The paths ExceptPathPrefixes names skip the limiter; the rest don't.
func TestExceptPathPrefixes(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})
	defer close(done)
	handler := ExceptPathPrefixes(RateLimiter(1, 1, done, nil), "/ui/assets/")(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	send := func(path string) int {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.RemoteAddr = "10.0.0.80:12345"
		handler.ServeHTTP(rec, req)
		return rec.Code
	}
	for i := range 10 {
		if code := send("/ui/assets/index-abc.js"); code != http.StatusOK {
			t.Fatalf("asset request %d answered %d", i+1, code)
		}
	}
	if send("/ui/api/v1/pods") != http.StatusOK || send("/ui/api/v1/pods") != http.StatusTooManyRequests {
		t.Error("other paths should be limited")
	}
}

// A bulk delete from the browser spent the client's whole limit, and the
// page's own reads (the health check, Problems, the Overview's lists) got
// 429 while it ran. Changes and reads are counted apart, each at the rate
// and burst set, so neither starves the other.
func TestRateLimiter_CountsChangesApartFromReads(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})
	defer close(done)
	handler := RateLimiter(1, 2, done, nil)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	send := func(method string) int {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(method, "/api/v1/namespaces/shop/configmaps/cm-1", nil)
		req.RemoteAddr = "10.0.0.90:12345"
		handler.ServeHTTP(rec, req)
		return rec.Code
	}
	for i, method := range []string{http.MethodDelete, http.MethodPost} {
		if code := send(method); code != http.StatusOK {
			t.Fatalf("change %d answered %d within the burst", i+1, code)
		}
	}
	if code := send(http.MethodPut); code != http.StatusTooManyRequests {
		t.Fatalf("a third change at once answered %d, want 429", code)
	}
	for i := range 2 {
		if code := send(http.MethodGet); code != http.StatusOK {
			t.Fatalf("read %d after the changes spent their limit answered %d", i+1, code)
		}
	}
	if code := send(http.MethodHead); code != http.StatusTooManyRequests {
		t.Errorf("a third read at once answered %d, want 429", code)
	}
}

// WarnUntrustedProxy warns once, at the first request forwarded by an
// address it doesn't trust; trusted proxies and direct requests don't count.
func TestWarnUntrustedProxy(t *testing.T) {
	var buf bytes.Buffer
	prev := log.Logger
	log.Logger = zerolog.New(&buf)
	t.Cleanup(func() { log.Logger = prev })

	trusted, err := ParseTrustedProxies("10.42.0.5")
	if err != nil {
		t.Fatal(err)
	}
	handler := WarnUntrustedProxy(trusted)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	send := func(peer, forwarded string) {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.RemoteAddr = peer
		if forwarded != "" {
			req.Header.Set("X-Forwarded-For", forwarded)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d", rec.Code)
		}
	}
	send("10.42.0.5:4000", "203.0.113.9") // the trusted proxy
	send("10.42.0.17:4000", "")           // a request that came directly
	if buf.Len() != 0 {
		t.Fatalf("warned without cause: %s", buf.String())
	}
	send("10.42.0.17:4000", "203.0.113.9")
	send("10.42.0.17:4000", "198.51.100.20")
	if n := strings.Count(buf.String(), "\n"); n != 1 || !strings.Contains(buf.String(), `"proxy":"10.42.0.17"`) {
		t.Errorf("logged %d lines, want one warning naming the proxy:\n%s", n, buf.String())
	}
}

// writeRateLimitResponse tests

func TestWriteRateLimitResponse_Format(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/test", nil)
	writeRateLimitResponse(rec, req, "192.168.1.1")

	if rec.Code != http.StatusTooManyRequests {
		t.Errorf("status = %d, want %d", rec.Code, http.StatusTooManyRequests)
	}
	if got := rec.Header().Get("Retry-After"); got != "1" {
		t.Errorf("Retry-After = %q, want %q", got, "1")
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("Content-Type = %q, want %q", got, "application/json")
	}
	body := rec.Body.String()
	if !strings.Contains(body, "rate limit exceeded") {
		t.Errorf("body = %q, expected to contain 'rate limit exceeded'", body)
	}
}

// RateLimiter - double-check (concurrent insert) path

func TestRateLimiter_ConcurrentInsert(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})
	defer close(done)

	limiter := RateLimiter(100, 10, done, nil)
	handler := limiter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// Fire multiple concurrent requests from the same IP to exercise the
	// double-check locking path in the slow branch.
	errs := make(chan error, 50)
	for i := 0; i < 50; i++ {
		go func() {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/", nil)
			req.RemoteAddr = "10.0.0.99:12345"
			handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK && rec.Code != http.StatusTooManyRequests {
				errs <- &net.OpError{Op: "test", Err: &net.DNSError{Err: "unexpected status"}}
			} else {
				errs <- nil
			}
		}()
	}
	for i := 0; i < 50; i++ {
		if err := <-errs; err != nil {
			t.Errorf("concurrent request failed: %v", err)
		}
	}
}

// RateLimiter - trusted proxy integration

func TestRateLimiter_RespectsTrustedProxy(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})
	defer close(done)

	_, trustedCIDR, _ := net.ParseCIDR("10.0.0.0/8")
	proxies := []*net.IPNet{trustedCIDR}

	limiter := RateLimiter(1, 1, done, proxies)
	handler := limiter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// Request from a trusted proxy with X-Forwarded-For should use the forwarded IP.
	// First request from "client A" via proxy succeeds.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "10.0.0.1:5000" // trusted proxy
	req.Header.Set("X-Forwarded-For", "203.0.113.1")
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("first request should succeed, got %d", rec.Code)
	}

	// Exhaust client A's limit.
	for i := 0; i < 5; i++ {
		rec = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodGet, "/", nil)
		req.RemoteAddr = "10.0.0.1:5000"
		req.Header.Set("X-Forwarded-For", "203.0.113.1")
		handler.ServeHTTP(rec, req)
	}

	// Request from "client B" via same proxy should still succeed.
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "10.0.0.1:5000"
	req.Header.Set("X-Forwarded-For", "203.0.113.2") // different client
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("client B should not be rate-limited, got %d", rec.Code)
	}
}

// A request that lists in several namespaces counts each against the
// client's limit, all at once: in the request's own bucket, where the
// request counted for the first and the rest leave a tenth of the burst
// for the client's other requests; what the bucket can't give now it
// learns how long to wait for, without waiting, and the limit keeps what
// it gave.
func TestChargeNamespaces(t *testing.T) {
	t.Parallel()
	if n, wait := ChargeNamespaces(context.Background(), 30); n != 30 || wait != 0 {
		t.Errorf("without a limit: %d %s, want all at once", n, wait)
	}
	done := make(chan struct{})
	defer close(done)
	var got []string
	handler := RateLimiter(10, 10, done, nil)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The request took one of 10 for the first; 8 more leave the one kept for others.
		n, wait := ChargeNamespaces(r.Context(), 13)
		got = append(got, fmt.Sprintf("%d %.1fs", n, wait.Seconds()))
		n, wait = ChargeNamespaces(r.Context(), 2)
		got = append(got, fmt.Sprintf("%d %.1fs", n, wait.Seconds()))
		// No more than the bucket holds is ever asked to wait for.
		n, wait = ChargeNamespaces(r.Context(), 101)
		got = append(got, fmt.Sprintf("%d %.1fs", n, wait.Seconds()))
	}))
	req := httptest.NewRequest(http.MethodGet, "/api/v1/per-namespace", nil)
	req.RemoteAddr = "10.0.0.91:12345"
	handler.ServeHTTP(httptest.NewRecorder(), req)
	// 4 left over, with the one kept, take 0.4 s at 10 a second; one more 0.1 s.
	if want := []string{"9 0.4s", "1 0.1s", "1 0.9s"}; strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("charges = %v, want %v", got, want)
	}
}

// With a bucket for namespaces, a request's namespaces take from it, all
// of it, and the client's reads keep their own bucket whole.
func TestChargeNamespaces_InTheirOwnBucket(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})
	defer close(done)
	var got []string
	limited := RateLimiterWithNamespaces(10, 10, 100, done, nil)
	lists := limited(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n, wait := ChargeNamespaces(r.Context(), 70)
		got = append(got, fmt.Sprintf("%d %.1fs", n, wait.Seconds()))
	}))
	plain := limited(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	ask := func(h http.Handler) int {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/per-namespace", nil)
		req.RemoteAddr = "10.0.0.92:12345"
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	ask(lists)
	ask(lists)
	// 70, then the 30 left of 100: the other 40 in 4 s at 10 a second.
	if want := []string{"70 0.0s", "30 4.0s"}; strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("charges = %v, want %v", got, want)
	}
	// The two requests took 2 of the reads' 10.
	codes := []int{}
	for range 9 {
		codes = append(codes, ask(plain))
	}
	if ok := slices.Index(codes, http.StatusTooManyRequests); ok != 8 {
		t.Errorf("plain reads answered %v, want 8 through and the 9th refused", codes)
	}
}
