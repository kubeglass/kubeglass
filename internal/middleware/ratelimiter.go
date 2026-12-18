// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"context"
	"fmt"
	"math"
	"net"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/rs/zerolog/log"
	"golang.org/x/time/rate"

	"github.com/kubeglass/kubeglass/internal/util"
)

// writeRateLimitResponse writes a 429 Too Many Requests JSON response and
// logs the event. Extracted to a helper to avoid duplicating the response
// format between the fast path (existing client) and slow path (new client).
func writeRateLimitResponse(w http.ResponseWriter, r *http.Request, ip string) {
	w.Header().Set("Retry-After", "1")
	writeJSONError(w, http.StatusTooManyRequests, "rate limit exceeded; retry in a second")

	log.Debug().
		Str("request_id", GetRequestID(r.Context())).
		Str("remote_addr", r.RemoteAddr).
		Str("client_ip", ip).
		Str("path", r.URL.Path).
		Msg("Request rate-limited")
}

// RateLimiter returns a per-client (per-IP) rate-limiting middleware using
// [golang.org/x/time/rate]. Each unique client IP gets two token buckets,
// each at rps with burst: one for reads (GET, HEAD, OPTIONS) and one for
// changes. A change of many objects from the browser (a bulk delete of a
// thousand ConfigMaps) runs at the limit for seconds; in one bucket it
// left the page's own reads, its health check, Problems and the
// Overview's lists, refused with 429 while it ran.
//
// A client over its rate gets HTTP 429 (Too Many Requests) with a
// Retry-After: 1 header.
//
// A goroutine evicts clients idle for longer than rateLimitEntryTTL every
// rateLimitCleanupInterval, and drops the oldest 25% when there are more than
// maxRateLimitEntries, so spoofed addresses can't grow the map without bound.
// Closing done stops it; with a nil done it runs for the life of the process.
func RateLimiter(rps float64, burst int, done <-chan struct{}, trustedProxies []*net.IPNet) func(http.Handler) http.Handler {
	return RateLimiterWithNamespaces(rps, burst, 0, done, trustedProxies)
}

// RateLimiterWithNamespaces is RateLimiter with a third bucket for each
// client, at rps with namespaceBurst, for the namespaces of a request that
// lists in several (ChargeNamespaces): the Overview of a user with 100
// allowed namespaces asks for 7 lists in each at once, 700 against a burst
// of 200, and lists gave up on dozens of namespaces. Only that route takes
// from it, a list for each namespace, so it buys no other requests. With
// namespaceBurst 0 the namespaces count in the request's own bucket.
func RateLimiterWithNamespaces(rps float64, burst, namespaceBurst int, done <-chan struct{}, trustedProxies []*net.IPNet) func(http.Handler) http.Handler {
	// rateLimitEntry tracks a per-client rate limiter along with the last time
	// the client was seen, so the cleanup goroutine can evict stale entries
	// without wiping active clients.
	type rateLimitEntry struct {
		limiter  *rate.Limiter
		lastSeen int64 // unix nanosecond timestamp; accessed under mu
	}

	// clients tracks per-IP rate limiters using sync.RWMutex + plain map for
	// exact size enforcement via len() and deterministic eviction. This replaces
	// the previous sync.Map which could not provide bounded-size guarantees
	// because sync.Map has no len() and an external atomic counter can drift.
	var (
		mu      sync.RWMutex
		clients = make(map[string]*rateLimitEntry)
	)

	// Periodically clean up stale entries.
	// Only entries not seen within rateLimitEntryTTL are evicted,
	// preserving rate-limit state for active clients.
	//
	// Size-bounded eviction: When the map exceeds maxRateLimitEntries,
	// an aggressive LRU-style pass sorts entries by lastSeen and evicts
	// the oldest 25% to bring the map back under the limit. This bounds
	// memory growth from IP-spoofing, NAT exhaustion, or mobile-network churn.
	util.SafeGoNamed("ratelimit-cleanup", func() {
		ticker := time.NewTicker(rateLimitCleanupInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				now := time.Now()
				mu.Lock()
				// Phase 1: TTL-based eviction.
				for key, entry := range clients {
					if now.Sub(time.Unix(0, entry.lastSeen)) > rateLimitEntryTTL {
						delete(clients, key)
					}
				}

				// Phase 2: Size-bounded LRU eviction.
				// Sort entries by lastSeen and evict the oldest 25%.
				if len(clients) > maxRateLimitEntries {
					log.Warn().
						Int("entries", len(clients)).
						Int("max", maxRateLimitEntries).
						Msg("Rate limiter map exceeded max entries, performing LRU eviction")

					type kv struct {
						key      string
						lastSeen int64
					}
					entries := make([]kv, 0, len(clients))
					for k, v := range clients {
						entries = append(entries, kv{key: k, lastSeen: v.lastSeen})
					}
					sort.Slice(entries, func(i, j int) bool {
						return entries[i].lastSeen < entries[j].lastSeen
					})
					// Evict the oldest 25%.
					evictCount := len(entries) / 4
					if evictCount == 0 {
						evictCount = 1
					}
					for i := 0; i < evictCount; i++ {
						delete(clients, entries[i].key)
					}
				}
				mu.Unlock()
			case <-done:
				return
			}
		}
	})

	// namespacesOf gives the client's bucket for namespaces, made the first
	// time a request asks for it; nil without one.
	namespacesOf := func(ip string) func() *rate.Limiter {
		if namespaceBurst <= 0 {
			return nil
		}
		return func() *rate.Limiter {
			key := ip + namespacesKey
			nowNano := time.Now().UnixNano()
			mu.Lock()
			defer mu.Unlock()
			entry, ok := clients[key]
			if !ok {
				entry = &rateLimitEntry{limiter: rate.NewLimiter(rate.Limit(rps), namespaceBurst)}
				clients[key] = entry
			}
			entry.lastSeen = nowNano
			return entry.limiter
		}
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// Extract client IP, respecting X-Forwarded-For only from trusted proxies.
			ip := getClientIP(r, trustedProxies)
			namespaces := namespacesOf(ip)
			key := ip
			if !readMethod(r.Method) {
				key += changesKey
			}
			nowNano := time.Now().UnixNano()

			// Fast path: read-lock for existing clients.
			mu.RLock()
			entry, ok := clients[key]
			mu.RUnlock()

			if ok {
				// Update lastSeen under write lock (cheap, only on timestamp field).
				mu.Lock()
				entry.lastSeen = nowNano
				mu.Unlock()
				if !entry.limiter.Allow() {
					writeRateLimitResponse(w, r, ip)
					return
				}
				next.ServeHTTP(w, withLimiter(r, entry.limiter, namespaces))
				return
			}

			// Slow path: write-lock to insert new entry.
			newEntry := &rateLimitEntry{
				limiter:  rate.NewLimiter(rate.Limit(rps), burst),
				lastSeen: nowNano,
			}
			mu.Lock()
			// Double-check: another goroutine may have inserted while we waited.
			if existing, exists := clients[key]; exists {
				existing.lastSeen = nowNano
				mu.Unlock()
				if !existing.limiter.Allow() {
					writeRateLimitResponse(w, r, ip)
					return
				}
				next.ServeHTTP(w, withLimiter(r, existing.limiter, namespaces))
				return
			}
			clients[key] = newEntry
			mu.Unlock()

			if !newEntry.limiter.Allow() {
				writeRateLimitResponse(w, r, ip)
				return
			}

			next.ServeHTTP(w, withLimiter(r, newEntry.limiter, namespaces))
		})
	}
}

// limiterKey is where RateLimiter keeps the buckets of a request's client,
// for ChargeNamespaces.
type limiterKey struct{}

// buckets are what ChargeNamespaces charges: the bucket a request was
// counted in, and the client's bucket for namespaces, if it has one.
type buckets struct {
	request    *rate.Limiter
	namespaces func() *rate.Limiter
}

// withLimiter is r with the client's buckets in its context: lim, the one
// it was counted in, and namespaces. A limiter inside another
// (PathPrefixRateLimiter's) leaves the outer one's.
func withLimiter(r *http.Request, lim *rate.Limiter, namespaces func() *rate.Limiter) *http.Request {
	if r.Context().Value(limiterKey{}) != nil {
		return r
	}
	return r.WithContext(context.WithValue(r.Context(), limiterKey{}, &buckets{request: lim, namespaces: namespaces}))
}

// ChargeNamespaces counts the n namespaces of a request that lists in each
// of them (GET /api/v1/per-namespace) against the client's rate limit, each
// as a request, and reports how many of them may go: in the client's bucket
// for namespaces when it has one (RateLimiterWithNamespaces), or else in
// the request's own bucket, where the request counted for the first and
// the rest leave a tenth of its burst for the client's other requests.
// They are taken all at once, as many as the bucket holds. For the rest it
// reports how long until the bucket holds them (or as many as it can),
// without waiting: a namespace that waited for a token while the client's
// other requests kept the bucket low held the whole request until its
// deadline. Taken on credit, a hundred namespaces' requests left the page's
// own reads refused for a second or two, so it never takes more than the
// bucket holds. A request no limit counted may list in all n at once.
func ChargeNamespaces(ctx context.Context, n int) (int, time.Duration) {
	b, _ := ctx.Value(limiterKey{}).(*buckets)
	if b == nil || n <= 0 {
		return max(n, 0), 0
	}
	if b.namespaces != nil {
		return take(b.namespaces(), n, 0)
	}
	taken, wait := take(b.request, n-1, float64(b.request.Burst())/10)
	return taken + 1, wait
}

// take takes up to n tokens from lim, as many as it holds besides keep,
// and reports how many it took and, for the rest, how long until lim
// holds them (or as many as it can) besides keep.
func take(lim *rate.Limiter, n int, keep float64) (int, time.Duration) {
	if lim.Limit() == rate.Inf || n <= 0 {
		return max(n, 0), 0
	}
	burst := float64(lim.Burst())
	keep = min(keep, burst)
	now := time.Now()
	taken := 0
	// Other requests take from the bucket too: what it held a moment ago
	// may be gone, and then it is asked again for what it holds now.
	for range 3 {
		fit := min(n, int(math.Floor(lim.TokensAt(now)-keep)))
		if fit <= 0 {
			break
		}
		r := lim.ReserveN(now, fit)
		if r.OK() && r.DelayFrom(now) == 0 {
			taken = fit
			break
		}
		r.CancelAt(now)
	}
	if taken == n {
		return n, 0
	}
	need := min(float64(n-taken)+keep, burst) - lim.TokensAt(now)
	return taken, time.Duration(need / float64(lim.Limit()) * float64(time.Second))
}

// changesKey marks a client's bucket for changes in RateLimiter's map,
// after its IP, and namespacesKey its bucket for namespaces; a NUL is in
// no IP.
const (
	changesKey    = "\x00changes"
	namespacesKey = "\x00namespaces"
)

// readMethod reports whether method only reads, so its request counts
// against the client's reads.
func readMethod(method string) bool {
	return method == http.MethodGet || method == http.MethodHead || method == http.MethodOptions
}

// getClientIP extracts the real client IP from the request, respecting
// X-Forwarded-For only when the request arrives from a trusted proxy.
//
// Multi-proxy chain behavior: When multiple reverse proxies are chained
// (e.g. CDN -> load-balancer -> app), each proxy appends the peer's IP to
// X-Forwarded-For. The header value looks like "<client>, <proxy1>, <proxy2>".
// We use the RIGHT-MOST entry because it was appended by the last trusted
// proxy in the chain (the one directly connected to our server). The
// entries to its left are the client's to write, so they can't be trusted.
// Only one proxy hop is peeled: behind more than one, the address is that of
// the proxy before the last.
func getClientIP(r *http.Request, trustedProxies []*net.IPNet) string {
	ip := r.RemoteAddr

	// Only trust X-Forwarded-For if the direct peer is a trusted proxy.
	if len(trustedProxies) > 0 {
		peerIP := ip
		if host, _, err := net.SplitHostPort(peerIP); err == nil {
			peerIP = host
		}
		parsedPeer := net.ParseIP(peerIP)
		if parsedPeer != nil {
			for _, cidr := range trustedProxies {
				if cidr.Contains(parsedPeer) {
					// Peer is a trusted proxy - use the right-most IP from
					// X-Forwarded-For (appended by the last trusted proxy).
					if forwarded := r.Header.Get("X-Forwarded-For"); forwarded != "" {
						parts := strings.Split(forwarded, ",")
						ip = strings.TrimSpace(parts[len(parts)-1])
					}
					break
				}
			}
		}
	}

	// Strip port - net.SplitHostPort handles IPv6 "[::1]:port" correctly.
	if host, _, err := net.SplitHostPort(ip); err == nil {
		ip = host
	}

	// Normalize IPv6-mapped IPv4 addresses (e.g., ::ffff:192.0.2.1 -> 192.0.2.1)
	// to prevent rate-limit bypass via dual-stack address variants.
	if parsed := net.ParseIP(ip); parsed != nil {
		if v4 := parsed.To4(); v4 != nil {
			ip = v4.String()
		}
	}

	return ip
}

// ParseTrustedProxies parses KUBEGLASS_TRUSTED_PROXIES: comma-separated
// CIDRs, or addresses, which stand for themselves alone. An entry that is
// neither is an error, so a typo can't leave the list empty and the
// forwarded headers believed from anywhere. "" gives nil: no proxy is
// trusted.
func ParseTrustedProxies(cidrs string) ([]*net.IPNet, error) {
	var nets []*net.IPNet
	var bad []string
	for raw := range strings.SplitSeq(cidrs, ",") {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		if _, ipNet, err := net.ParseCIDR(raw); err == nil {
			nets = append(nets, ipNet)
			continue
		}
		if ip := net.ParseIP(raw); ip != nil {
			bits := 8 * net.IPv6len
			if v4 := ip.To4(); v4 != nil {
				ip, bits = v4, 8*net.IPv4len
			}
			nets = append(nets, &net.IPNet{IP: ip, Mask: net.CIDRMask(bits, bits)})
			continue
		}
		bad = append(bad, strconv.Quote(raw))
	}
	if len(bad) > 0 {
		return nil, fmt.Errorf("%s: not a CIDR (10.0.0.0/8) or an address", strings.Join(bad, ", "))
	}
	return nets, nil
}

// SensitiveRateLimiter applies stricter per-IP rate limiting to
// security-sensitive endpoints (authentication, RBAC mutations, exec).
// Uses the same infrastructure as [RateLimiter] but with tighter limits
// to prevent brute-force and abuse on mutation paths.
//
// Apply it (usually through [PathPrefixRateLimiter]) to auth, RBAC
// writes, Helm installs, or exec operations.
func SensitiveRateLimiter(rps float64, burst int, done <-chan struct{}, trustedProxies []*net.IPNet) func(http.Handler) http.Handler {
	return RateLimiter(rps, burst, done, trustedProxies)
}

// ExceptPathPrefixes applies mw to every request but those whose path
// starts with one of prefixes, which skip it.
func ExceptPathPrefixes(mw func(http.Handler) http.Handler, prefixes ...string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		wrapped := mw(next)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			for _, p := range prefixes {
				if strings.HasPrefix(r.URL.Path, p) {
					next.ServeHTTP(w, r)
					return
				}
			}
			wrapped.ServeHTTP(w, r)
		})
	}
}

// WarnUntrustedProxy logs once, at warn level, when a request carries
// X-Forwarded-For from an address trustedProxies doesn't name. KubeGlass
// is then behind a proxy it doesn't know of: it counts every client behind
// the proxy as the proxy, in one rate limit, and doesn't see the HTTPS the
// proxy ends, so it sends no HSTS. For the auth modes that don't need
// trusted proxies (oidc and token).
func WarnUntrustedProxy(trustedProxies []*net.IPNet) func(http.Handler) http.Handler {
	var warned atomic.Bool
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !warned.Load() && r.Header.Get("X-Forwarded-For") != "" && !fromTrustedProxy(r.RemoteAddr, trustedProxies) && warned.CompareAndSwap(false, true) {
				proxy := r.RemoteAddr
				if host, _, err := net.SplitHostPort(proxy); err == nil {
					proxy = host
				}
				log.Warn().Str("proxy", proxy).
					Msg("Requests come through a proxy KUBEGLASS_TRUSTED_PROXIES doesn't name, so every client behind it shares one rate limit, " +
						"and HTTPS it ends isn't seen. Set KUBEGLASS_TRUSTED_PROXIES (config.trustedProxies in the chart) to the proxy's addresses; " +
						"in this auth mode that doesn't make KubeGlass believe identity headers")
			}
			next.ServeHTTP(w, r)
		})
	}
}

// PathPrefixRateLimiter returns a middleware that applies the given rate
// limiter only to requests whose path starts with one of the specified
// prefixes. All other requests pass through unthrottled (they still hit
// the global rate limiter applied elsewhere in the chain).
//
// The prefixes are matched against the full r.URL.Path.
func PathPrefixRateLimiter(rl func(http.Handler) http.Handler, prefixes ...string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		limited := rl(next)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			for _, p := range prefixes {
				if strings.HasPrefix(r.URL.Path, p) {
					limited.ServeHTTP(w, r)
					return
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}
