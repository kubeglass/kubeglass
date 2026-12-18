// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/klauspost/compress/gzhttp"
	"github.com/rs/cors"
	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	"go.opentelemetry.io/otel/trace"

	"github.com/kubeglass/kubeglass/internal/auth"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Configuration constants - extracted from inline magic numbers for clarity
// and easy adjustment. Where runtime configurability is needed, these serve
// as documented fallback values.
const (
	// requestIDBytes is the number of random bytes for generating request IDs (128-bit).
	requestIDBytes = 16

	// rateLimitCleanupInterval is how often stale rate-limiter entries are swept.
	rateLimitCleanupInterval = 5 * time.Minute

	// rateLimitEntryTTL is the idle time after which a rate-limiter entry is evicted.
	rateLimitEntryTTL = 10 * time.Minute

	// maxRateLimitEntries is the hard upper bound on tracked client IPs to
	// prevent unbounded memory growth from IP-spoofing or NAT exhaustion.
	maxRateLimitEntries = 100_000

	// corsMaxAgeSecs is the CORS preflight cache duration in seconds (12 hours).
	corsMaxAgeSecs = 43200

	// hstsMaxAgeSecs is the HSTS max-age in seconds (2 years).
	// 2 years is the HSTS preload list minimum (63072000).
	hstsMaxAgeSecs = 63072000

	// tokenCacheTTL is the default duration for which a validated token's claims are
	// cached to avoid re-validating the same JWT on every request.
	// Configurable via KUBEGLASS_AUTH_CACHE_TTL.
	tokenCacheTTL = 1 * time.Minute

	// tokenCacheMaxEntries is the default hard upper bound on cached token entries.
	// Configurable via KUBEGLASS_AUTH_CACHE_MAX.
	tokenCacheMaxEntries = 10_000

	// tokenCacheCleanupInterval is how often the token cache eviction loop runs.
	tokenCacheCleanupInterval = 30 * time.Second
)

// Context keys - used to pass values through the request context.
// Using a private type prevents collisions with keys from other packages.

// contextKey is a private type for context keys in this package.
type contextKey string

const (
	// ContextKeyRequestID is the context key for the unique request ID.
	ContextKeyRequestID contextKey = "request_id"

	// ContextKeyUserID is the context key for the authenticated user's identity.
	ContextKeyUserID contextKey = "user_id"

	// ContextKeyUserGroups is the context key for the authenticated user's groups.
	ContextKeyUserGroups contextKey = "user_groups"

	// contextKeyImpersonation is the context key for Kubernetes impersonation info.
	contextKeyImpersonation contextKey = "impersonation"

	// contextKeySignIn is the context key for the sign-in session a request
	// came with (SessionIdentity.Session).
	contextKeySignIn contextKey = "sign_in"
)

// ImpersonationInfo is the identity a request asked to act as ("Act As").
type ImpersonationInfo struct {
	// User is the Kubernetes username to act as.
	User string
	// Groups are the Kubernetes groups to act as.
	Groups []string
}

// GetImpersonation returns the Act As request, or nil if there is none.
func GetImpersonation(ctx context.Context) *ImpersonationInfo {
	if info, ok := ctx.Value(contextKeyImpersonation).(*ImpersonationInfo); ok {
		return info
	}
	return nil
}

// reqIDCounter is an atomic counter used as a fallback when crypto/rand is
// unavailable. Combined with a nanosecond timestamp it produces a unique-enough
// request ID without blocking on entropy.
var reqIDCounter uint64

// writeJSONError writes a JSON error response with the given HTTP status code
// and error message. It sets Content-Type to application/json before writing
// the status code to ensure correct headers. Optional extra headers (e.g.
// WWW-Authenticate, Retry-After) can be set by the caller before invoking this.
func writeJSONError(w http.ResponseWriter, statusCode int, msg string) {
	writeJSONErrorCode(w, statusCode, errorCodeFor(statusCode), msg)
}

// writeJSONErrorCode is writeJSONError with an error code of its own.
func writeJSONErrorCode(w http.ResponseWriter, statusCode int, code, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(statusCode)
	body := map[string]string{"error": code, "message": msg}
	if err := json.NewEncoder(w).Encode(body); err != nil {
		log.Debug().Err(err).Int("status", statusCode).Msg("Failed to write JSON error response")
	}
}

// errorCodeFor returns the API error code for a status the middleware
// rejects with, matching the codes the API handlers use.
func errorCodeFor(status int) string {
	switch status {
	case http.StatusUnauthorized:
		return "unauthorized"
	case http.StatusForbidden:
		return "forbidden"
	case http.StatusRequestEntityTooLarge:
		return "body_too_large"
	case http.StatusTooManyRequests:
		return "rate_limited"
	case http.StatusServiceUnavailable:
		return "unavailable"
	case http.StatusGatewayTimeout:
		return "timeout"
	}
	if status >= 500 {
		return "internal_error"
	}
	return "bad_request"
}

// RequestID generates a unique identifier for each incoming request and stores
// it in the request context. It also sets the X-Request-ID response header.
//
// The ID is a 16-byte (128-bit) random hex string, providing sufficient
// uniqueness to avoid collisions even at very high request rates.
func RequestID(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Common headers: X-Request-ID, X-Correlation-ID.
		requestID := r.Header.Get("X-Request-ID")
		if requestID == "" {
			// Generate a new random ID.
			b := make([]byte, requestIDBytes)
			if _, err := rand.Read(b); err != nil {
				// Fallback: use timestamp + atomic counter if crypto/rand fails
				// (extremely unlikely but we handle it defensively).
				log.Warn().Err(err).Msg("crypto/rand failed; falling back to atomic counter for request ID")
				requestID = fmt.Sprintf("fallback-%d-%d", time.Now().UnixNano(), atomic.AddUint64(&reqIDCounter, 1))
			} else {
				requestID = hex.EncodeToString(b)
			}
		}

		// Set the response header so the client can reference this ID.
		w.Header().Set("X-Request-ID", requestID)

		// Inject the ID into the request context for downstream use.
		ctx := context.WithValue(r.Context(), ContextKeyRequestID, requestID)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// GetRequestID extracts the request ID from the context.
// Returns an empty string if not set.
func GetRequestID(ctx context.Context) string {
	if id, ok := ctx.Value(ContextKeyRequestID).(string); ok {
		return id
	}
	return ""
}

// responseWriter wraps http.ResponseWriter to capture the status code and bytes
// written. This is necessary because the standard ResponseWriter doesn't expose
// these values after WriteHeader/Write have been called.
type responseWriter struct {
	http.ResponseWriter
	statusCode   int
	bytesWritten int
	wroteHeader  bool
}

// newResponseWriter wraps w with a default 200 status.
func newResponseWriter(w http.ResponseWriter) *responseWriter {
	return &responseWriter{
		ResponseWriter: w,
		statusCode:     http.StatusOK, // Default if WriteHeader is never called.
	}
}

// WriteHeader captures the status code before delegating to the real ResponseWriter.
// Duplicate calls are suppressed to avoid superfluous-WriteHeader warnings.
func (rw *responseWriter) WriteHeader(code int) {
	if rw.wroteHeader {
		return
	}
	rw.wroteHeader = true
	rw.statusCode = code
	rw.ResponseWriter.WriteHeader(code)
}

// Write captures the byte count before delegating to the real ResponseWriter.
// If WriteHeader has not been called yet, it implicitly records status 200
// (matching net/http behavior).
func (rw *responseWriter) Write(b []byte) (int, error) {
	if !rw.wroteHeader {
		rw.wroteHeader = true
		// net/http's ResponseWriter.Write implicitly sends 200;
		// record the same so the logger sees the correct status.
	}
	n, err := rw.ResponseWriter.Write(b)
	rw.bytesWritten += n
	return n, err
}

// Flush implements http.Flusher for streaming responses (SSE, chunked).
func (rw *responseWriter) Flush() {
	if f, ok := rw.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Hijack implements http.Hijacker for WebSocket upgrades.
func (rw *responseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if h, ok := rw.ResponseWriter.(http.Hijacker); ok {
		return h.Hijack()
	}
	return nil, nil, fmt.Errorf("hijack not supported by underlying writer")
}

// Unwrap returns the underlying [http.ResponseWriter]. This method is required
// for Go 1.20+ [http.ResponseController] compatibility. ResponseController
// calls Unwrap() to reach the original writer's optional interfaces
// ([http.Flusher], [http.Hijacker]) without requiring explicit type assertions
// in every middleware wrapper in the chain. Without Unwrap(), features like
// streaming flushes and WebSocket hijacking break when this wrapper is present.
func (rw *responseWriter) Unwrap() http.ResponseWriter {
	return rw.ResponseWriter
}

// statusClientClosedRequest is nginx's 499: the client went away before
// the answer.
const statusClientClosedRequest = 499

// RequestLogger logs every HTTP request with structured fields using zerolog.
//
// Health check endpoints (/healthz, /readyz) are logged at Trace level to avoid
// flooding the logs - these are called every few seconds by Kubernetes probes.
// Session IDs in the query are left out (RedactQuery).
func RequestLogger(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()

		// Wrap the ResponseWriter to capture status code and body size.
		wrapped := newResponseWriter(w)

		// Execute the next handler in the chain.
		next.ServeHTTP(wrapped, r)

		// Calculate the request duration.
		duration := time.Since(start)

		// Choose log level based on the path and status code.
		// Health check endpoints are demoted to Trace to reduce log noise.
		// A client that went away got no answer, whatever was written
		// (http.TimeoutHandler writes a 503 then): 499, as nginx logs it.
		status := wrapped.statusCode
		if errors.Is(r.Context().Err(), context.Canceled) {
			status = statusClientClosedRequest
		}
		var event *zerolog.Event
		switch {
		case r.URL.Path == "/healthz" || r.URL.Path == "/readyz":
			event = log.Trace()
		case status == statusClientClosedRequest:
			event = log.Debug()
		case wrapped.statusCode >= 500:
			event = log.Error()
		case wrapped.statusCode >= 400:
			event = log.Warn()
		default:
			event = log.Info()
		}

		event.
			Str("method", r.Method).
			Str("path", r.URL.Path).
			Str("query", RedactQuery(r.URL.RawQuery)).
			Int("status", status).
			Dur("duration_ms", duration).
			Int("bytes", wrapped.bytesWritten).
			Str("request_id", GetRequestID(r.Context()))

		// Inject trace correlation fields when OTel tracing is active.
		if sc := trace.SpanFromContext(r.Context()).SpanContext(); sc.IsValid() {
			event.
				Str("trace_id", sc.TraceID().String()).
				Str("span_id", sc.SpanID().String())
		}

		event.
			Str("remote_addr", r.RemoteAddr).
			Str("user_agent", r.UserAgent()).
			Msg("HTTP request")
	})
}

// RecoveryMiddleware catches panics in downstream handlers and converts them to
// HTTP 500 responses instead of crashing the entire server process.
//
// In production, this should be one of the outermost middleware so it
// catches panics from ALL subsequent handlers and middleware.
func RecoveryMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Wrap the ResponseWriter to track whether headers have been sent.
		// If the handler has already written a response before panicking,
		// we cannot send a 500 - the HTTP stream is already committed.
		rw := newResponseWriter(w)

		defer func() {
			if rec := recover(); rec != nil {
				// A handler aborts a response it can't finish, such as a
				// download that broke off midway, so the client sees it
				// broken rather than complete; net/http does that, quietly.
				if err, ok := rec.(error); ok && errors.Is(err, http.ErrAbortHandler) {
					panic(rec)
				}
				// Capture the stack trace immediately - it points to the panic site.
				stack := debug.Stack()

				// Log the panic with full context and stack for debugging.
				log.Error().
					Str("request_id", GetRequestID(r.Context())).
					Str("method", r.Method).
					Str("path", r.URL.Path).
					Interface("panic", rec).
					Bytes("stack", stack).
					Msg("Panic recovered in HTTP handler")

				// Only attempt to write 500 if headers haven't been flushed.
				// Once WriteHeader has been called, the HTTP status line and
				// headers are already on the wire and cannot be changed.
				if !rw.wroteHeader {
					reqID := GetRequestID(r.Context())

					// Extract the panic source location from the stack trace.
					// The stack typically starts with "goroutine N [running]:\n"
					// followed by the actual frames. We look for lines in
					// internal/ to find the KubeGlass code that panicked.
					panicSource := extractPanicSource(stack)

					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("X-Content-Type-Options", "nosniff")
					w.WriteHeader(http.StatusInternalServerError)
					resp := fmt.Sprintf(
						`{"error":"internal_error","message":"an unexpected panic occurred - please report this as a bug","requestId":%q,"source":%q,"detail":"panic recovered in HTTP handler"}`,
						reqID, panicSource,
					)
					_, _ = w.Write([]byte(resp))
				} else {
					log.Warn().
						Str("request_id", GetRequestID(r.Context())).
						Int("status", rw.statusCode).
						Msg("Panic after response headers sent - cannot write 500")
				}
			}
		}()

		next.ServeHTTP(rw, r)
	})
}

// extractPanicSource scans a runtime/debug.Stack() output for the first line
// referencing KubeGlass internal code (i.e. containing "/internal/"). Returns
// a short "package/file.go:line" string suitable for error responses. Falls
// back to "unknown" if no KubeGlass frame is found.
func extractPanicSource(stack []byte) string {
	for _, line := range strings.Split(string(stack), "\n") {
		line = strings.TrimSpace(line)
		if idx := strings.Index(line, "/internal/"); idx >= 0 {
			// Strip everything before "/internal/" and any trailing metadata.
			source := line[idx+len("/internal/"):]
			// Remove Go's " +0x..." hex offset suffix if present.
			if spaceIdx := strings.Index(source, " "); spaceIdx >= 0 {
				source = source[:spaceIdx]
			}
			return source
		}
	}
	return "unknown"
}

// CORSMiddleware returns a CORS handler, built on the rs/cors library, for
// allowedOrigins (config's CORSOrigins).
//
// The WebSocket endpoints need special CORS handling - the browser's WebSocket
// API doesn't enforce CORS, but the initial HTTP upgrade request does.
func CORSMiddleware(allowedOrigins []string) func(http.Handler) http.Handler {
	// SECURITY: AllowCredentials is always true (cookies/auth), so a
	// wildcard would let any site make credentialed requests. The config
	// refuses one; it is dropped here too.
	origins := slices.DeleteFunc(slices.Clone(allowedOrigins), func(o string) bool { return o == "*" })

	c := cors.New(cors.Options{
		// AllowedOrigins is the list of origins a cross-domain request can be
		// executed from. Use ["*"] to allow any origin.
		AllowedOrigins: origins,

		// AllowedMethods specifies the methods the client is allowed to use.
		AllowedMethods: []string{
			http.MethodGet,
			http.MethodPost,
			http.MethodPut,
			http.MethodPatch,
			http.MethodDelete,
			http.MethodOptions,
		},

		// AllowedHeaders specifies the headers the client is allowed to send.
		AllowedHeaders: []string{
			"Accept",
			"Authorization",
			"Content-Type",
			"X-Request-ID",
			"X-CSRF-Token",
			"X-Session-ID",
			"X-Impersonate-User",
			"X-Impersonate-Group",
			HeaderReadOnly,
			HeaderCluster,
			HeaderContext,
			// Helm installs, upgrades, rollbacks and uninstalls ask for
			// their operation at once (Prefer: respond-async).
			"Prefer",
		},

		// ExposedHeaders specifies the headers that are safe to expose to the
		// API of a CORS response.
		ExposedHeaders: []string{
			"X-Request-ID",
			"Content-Length",
			"X-Session-ID",
			"X-Trace-ID",
			"X-Span-ID",
			"Server-Timing",
			// Where a 202 says to follow a Helm operation.
			"Location",
		},

		// AllowCredentials indicates whether the request can include user
		// credentials like cookies, HTTP authentication, or client-side
		// SSL certificates.
		AllowCredentials: true,

		// MaxAge indicates how long (in seconds) the results of a preflight
		// request can be cached. 12 hours is a reasonable value.
		MaxAge: corsMaxAgeSecs,
	})

	return c.Handler
}

// tokenCacheEntry holds a cached set of validated claims along with the time
// the entry was inserted and the time it stops counting: the cache's TTL
// after that, or when the token expires (with the validator's clock skew),
// whichever comes first. Past it the token is validated again.
type tokenCacheEntry struct {
	claims     *auth.Claims
	cachedAt   time.Time
	validUntil time.Time
}

// newTokenCacheEntry is the entry for claims validated now.
func newTokenCacheEntry(claims *auth.Claims, now time.Time, ttl, skew time.Duration) *tokenCacheEntry {
	until := now.Add(ttl)
	if !claims.ExpiresAt.IsZero() && claims.ExpiresAt.Add(skew).Before(until) {
		until = claims.ExpiresAt.Add(skew)
	}
	return &tokenCacheEntry{claims: claims, cachedAt: now, validUntil: until}
}

// authState holds the per-server authentication state including the OIDC
// validator reference and the token validation cache. A single instance is
// created by AuthMiddleware and shared across all requests.
//
// The cache uses sync.RWMutex + plain map instead of sync.Map + atomic counter
// so that len(cacheMap) always reflects the exact entry count, preventing the
// counter-drift issue where concurrent Store/Delete on sync.Map caused the
// atomic counter to diverge from the real map size over time.
type authState struct {
	validator *auth.OIDCValidator
	cacheMu   sync.RWMutex
	cacheMap  map[string]*tokenCacheEntry // key = SHA-256 hex of raw token
	cacheTTL  time.Duration
	cacheMax  int
}

// hashToken computes a SHA-256 hash of the raw token string and returns it
// as a hex-encoded string. We hash the token rather than storing it directly
// to avoid holding raw credentials in memory.
func hashToken(token string) string {
	h := sha256.Sum256([]byte(token))
	return hex.EncodeToString(h[:])
}

// evictStale drops the cache entries that no longer count at now and
// says how many it dropped and how many are left.
func (s *authState) evictStale(now time.Time) (evicted, remaining int) {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	for key, entry := range s.cacheMap {
		if !now.Before(entry.validUntil) {
			delete(s.cacheMap, key)
			evicted++
		}
	}
	return evicted, len(s.cacheMap)
}

// AuthConfig holds the configuration for the [AuthMiddleware]. Grouping these
// parameters into a struct improves call-site readability, makes it easier to
// add future options without breaking signatures, and clarifies which fields
// are optional (zero values trigger defaults).
type AuthConfig struct {
	// AuthMode is one of "local", "oidc", "impersonation".
	AuthMode string
	// Validator is the OIDC token validator. Required when AuthMode is "oidc";
	// may be nil for other modes.
	Validator *auth.OIDCValidator
	// CacheTTL is how long validated token claims are cached. Use 0 for the default (1 min).
	CacheTTL time.Duration
	// CacheMax is the maximum number of cached token entries. Use 0 for the default (10 000).
	CacheMax int
	// TrustedProxies is the list of CIDR ranges representing trusted reverse
	// proxies. In impersonation mode, X-Forwarded-User/Groups headers are only
	// accepted from requests originating within these CIDRs. If nil or empty,
	// impersonation headers are trusted from any source (backward-compatible
	// but NOT recommended for production). Parse from the KUBEGLASS_TRUSTED_PROXIES
	// env var using [ParseTrustedProxies].
	TrustedProxies []*net.IPNet
	// Sessions signs browsers in from KubeGlass's own session cookie. It is
	// required in "token" mode, and in "oidc" mode serves requests without
	// an Authorization header.
	Sessions SessionAuthenticator
}

// SessionIdentity is who a sign-in session belongs to.
type SessionIdentity struct {
	User   string
	Groups []string
	// Token, when set, is the person's own bearer token: requests send it to
	// Cluster's API server instead of KubeGlass impersonating User.
	Token   string
	Cluster string
	// Session names the sign-in session, for what has to end with it, such
	// as its WebSockets (SignInSession). It is not the cookie's value and
	// doesn't work as one. Empty for a bearer token, which has no session.
	Session string
}

// SessionAuthenticator finds the sign-in session a request carries.
type SessionAuthenticator interface {
	// Authenticate returns the identity of r's session. It returns an error
	// that wraps ErrSignInRequired when r has no session or it ended,
	// ErrCookieConflict when r has more than one session cookie, and ErrCSRF
	// when r changes something without proof that KubeGlass's own page sent
	// it.
	Authenticate(r *http.Request) (SessionIdentity, error)
}

var (
	// ErrSignInRequired means the request needs a sign-in it doesn't have.
	ErrSignInRequired = errors.New("sign in required")
	// ErrCSRF means a request that changes something failed the
	// cross-site request forgery checks.
	ErrCSRF = errors.New("cross-site request refused")
	// ErrCookieConflict means the request brought more than one session
	// cookie, so none of them is believed. Signing in again doesn't help
	// while the other cookie stays, so it has an answer of its own.
	ErrCookieConflict = errors.New("more than one session cookie")
)

// WSCloseSignInRequired is the WebSocket close code for a socket opened
// without a sign-in, and for one whose sign-in ended while it was open: the
// reason is WSReasonSignedOut when the person signed out, and
// WSReasonSessionEnded when the session ended otherwise.
const WSCloseSignInRequired = 4401

// Close reasons of WSCloseSignInRequired for a socket whose sign-in ended.
const (
	WSReasonSignedOut    = "signed_out"
	WSReasonSessionEnded = "session_ended"
)

// reservedProxyGroups holds the reserved group names a sign-in proxy has
// sent, so each is logged as a warning once (up to a limit, so names that
// keep changing can't grow it).
var reservedProxyGroups = struct {
	sync.Mutex
	seen map[string]bool
}{seen: map[string]bool{}}

// firstReservedProxyGroup reports whether g is a reserved group the proxy
// hasn't sent before.
func firstReservedProxyGroup(g string) bool {
	reservedProxyGroups.Lock()
	defer reservedProxyGroups.Unlock()
	if reservedProxyGroups.seen[g] || len(reservedProxyGroups.seen) >= 64 {
		return false
	}
	reservedProxyGroups.seen[g] = true
	return true
}

// serveSession authenticates r from its sign-in session and runs next as
// that identity.
func serveSession(sessions SessionAuthenticator, next http.Handler, w http.ResponseWriter, r *http.Request) {
	if sessions == nil {
		log.Error().Msg("Auth error: no session authenticator - server misconfiguration")
		writeJSONError(w, http.StatusInternalServerError, "authentication service unavailable")
		return
	}
	id, err := sessions.Authenticate(r)
	switch {
	case errors.Is(err, ErrCSRF):
		log.Warn().
			Err(err).
			Str("request_id", GetRequestID(r.Context())).
			Str("method", r.Method).
			Str("path", r.URL.Path).
			Msg("Refused a request that failed the CSRF checks")
		writeJSONErrorCode(w, http.StatusForbidden, "csrf_failed", "This request didn't come from a KubeGlass page. Reload the page and try again.")
		return
	case errors.Is(err, ErrCookieConflict):
		if RefuseWS(w, r, WSCloseSignInRequired, "cookie_conflict") {
			return
		}
		writeJSONErrorCode(w, http.StatusUnauthorized, "cookie_conflict",
			"The browser sent more than one KubeGlass session cookie, so KubeGlass believes none of them. Delete this site's cookies in the browser, then sign in again.")
		return
	case err != nil:
		if RefuseWS(w, r, WSCloseSignInRequired, "sign in required") {
			return
		}
		writeJSONErrorCode(w, http.StatusUnauthorized, "sign_in_required", "Sign in to continue.")
		return
	}
	ctx := context.WithValue(r.Context(), ContextKeyUserID, id.User)
	ctx = context.WithValue(ctx, ContextKeyUserGroups, id.Groups)
	if id.Token != "" {
		ctx = k8s.WithUserToken(ctx, id.Token, id.Cluster)
	}
	if id.Session != "" {
		ctx = context.WithValue(ctx, contextKeySignIn, id.Session)
	}
	next.ServeHTTP(w, r.WithContext(ctx))
}

// SignInSession names the sign-in session the request came with
// (SessionIdentity.Session), or "" for none: a bearer token, or a mode
// without sign-in. A WebSocket keeps it, so it can be closed when the
// session ends.
func SignInSession(ctx context.Context) string {
	s, _ := ctx.Value(contextKeySignIn).(string)
	return s
}

// AuthMiddleware returns an authentication handler configured for the given
// auth mode and optional OIDC validator.
//
// Supported auth modes:
//   - "local": no authentication. Every request is the identity
//     "local-user", which acts with the kubeconfig's own credentials. Their
//     groups aren't known here (a ServiceAccount's are not an admin's), so
//     it has none. Only for local use and kubectl port-forward.
//   - "oidc": a browser's sign-in session cookie (cfg.Sessions), or the
//     Bearer token from the Authorization header, validated with the given
//     [auth.OIDCValidator]. Validated tokens are cached by SHA-256 hash for
//     cfg.CacheTTL (a minute by default), or until they expire if that is
//     sooner, which saves checking their signature on every request.
//   - "token": a sign-in session holding the person's own Kubernetes token,
//     or a bearer token in the Authorization header (cfg.Sessions checks
//     both). Requests send that token to the API server.
//   - "impersonation": takes the user from X-Forwarded-User and the groups
//     from the comma-separated X-Forwarded-Groups, set by a reverse proxy
//     (oauth2-proxy, Pomerium, Vouch). With TrustedProxies set, the headers
//     are only accepted from those addresses. Reserved user names
//     (system:*, local-user) are refused and system: groups dropped.
func AuthMiddleware(ctx context.Context, cfg AuthConfig) func(http.Handler) http.Handler {
	cacheTTL := cfg.CacheTTL
	cacheMax := cfg.CacheMax
	authMode := cfg.AuthMode

	if cacheTTL <= 0 {
		cacheTTL = tokenCacheTTL
	}
	if cacheMax <= 0 {
		cacheMax = tokenCacheMaxEntries
	}

	state := &authState{
		validator: cfg.Validator,
		cacheMap:  make(map[string]*tokenCacheEntry),
		cacheTTL:  cacheTTL,
		cacheMax:  cacheMax,
	}

	// Start a background goroutine to periodically evict stale cache entries.
	// The goroutine exits when the provided context is canceled.
	util.SafeGoNamed("token-cache-cleanup", func() {
		ticker := time.NewTicker(tokenCacheCleanupInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				log.Debug().Msg("Token cache cleanup goroutine stopped (context canceled)")
				return
			case <-ticker.C:
				if evicted, remaining := state.evictStale(time.Now()); evicted > 0 {
					log.Trace().
						Int("evicted", evicted).
						Int("remaining", remaining).
						Msg("Token cache cleanup completed")
				}
			}
		}
	})

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch authMode {
			case "local":
				// Local mode: no authentication, assign default identity.
				ctx := context.WithValue(r.Context(), ContextKeyUserID, "local-user")
				next.ServeHTTP(w, r.WithContext(ctx))
				return

			case "impersonation":
				// Impersonation mode: extract identity from reverse-proxy headers.

				// SECURITY: Validate that the request arrives from a trusted proxy
				// before trusting X-Forwarded-User/Groups headers. These headers
				// are trivially spoofable and must only be accepted from known
				// reverse proxies (oauth2-proxy, Pomerium, Vouch, etc.). With no
				// trusted proxy configured (the server refuses to start that
				// way) none is believed.
				if !fromTrustedProxy(r.RemoteAddr, cfg.TrustedProxies) {
					log.Warn().
						Str("request_id", GetRequestID(r.Context())).
						Str("remote_addr", r.RemoteAddr).
						Msg("Auth rejected: impersonation headers from untrusted source")
					writeJSONError(w, http.StatusForbidden, "impersonation headers rejected: source is not a trusted proxy")
					return
				}

				user := r.Header.Get("X-Forwarded-User")
				if user == "" {
					log.Debug().
						Str("request_id", GetRequestID(r.Context())).
						Str("remote_addr", r.RemoteAddr).
						Msg("Auth rejected: missing X-Forwarded-User header in impersonation mode")
					writeJSONError(w, http.StatusUnauthorized, "X-Forwarded-User header is required in impersonation mode")
					return
				}

				// KubeGlass impersonates this user with its own ServiceAccount,
				// so names Kubernetes reserves ("system:...") and KubeGlass's
				// own identity ("local-user", which gets KubeGlass's own
				// clients and skips its access checks) are refused, as the
				// OIDC claims mapping refuses them.
				if auth.ReservedUser(strings.TrimSpace(user)) {
					log.Warn().
						Str("request_id", GetRequestID(r.Context())).
						Str("remote_addr", r.RemoteAddr).
						Str("user", user).
						Msg("Auth rejected: the proxy sent a user name that is reserved")
					writeJSONError(w, http.StatusForbidden, "X-Forwarded-User names a reserved user (system:* or local-user)")
					return
				}

				// Parse groups from comma-separated header. Groups Kubernetes
				// reserves (system:masters and the like) are dropped.
				var groups []string
				if groupsHeader := r.Header.Get("X-Forwarded-Groups"); groupsHeader != "" {
					for _, g := range strings.Split(groupsHeader, ",") {
						g = strings.TrimSpace(g)
						if g != "" {
							groups = append(groups, g)
						}
					}
				}
				if auth.HasNUL(user) || auth.HasNUL(groups...) {
					writeJSONError(w, http.StatusBadRequest, "X-Forwarded-User and X-Forwarded-Groups must not contain NUL characters")
					return
				}
				var droppedGroups []string
				groups, droppedGroups = auth.SplitReservedGroups(groups)
				for _, g := range droppedGroups {
					// Once per group name: a proxy sends the same ones on
					// every request.
					ev := log.Debug()
					if firstReservedProxyGroup(g) {
						ev = log.Warn()
					}
					ev.Str("group", g).Msg("Ignoring a group from the proxy that Kubernetes reserves")
				}

				log.Debug().
					Str("request_id", GetRequestID(r.Context())).
					Str("user", user).
					Strs("groups", groups).
					Msg("Impersonation auth: identity extracted from proxy headers")

				ctx := context.WithValue(r.Context(), ContextKeyUserID, user)
				ctx = context.WithValue(ctx, ContextKeyUserGroups, groups)
				next.ServeHTTP(w, r.WithContext(ctx))
				return

			case "token":
				serveSession(cfg.Sessions, next, w, r)
				return

			case "oidc":
				// OIDC mode: a browser's sign-in session, or a Bearer token
				// from the Authorization header.

				// Extract the Authorization header.
				authHeader := r.Header.Get("Authorization")
				if authHeader == "" && cfg.Sessions != nil {
					serveSession(cfg.Sessions, next, w, r)
					return
				}
				if authHeader == "" {
					w.Header().Set("WWW-Authenticate", "Bearer")
					writeJSONError(w, http.StatusUnauthorized, "authorization header required")
					return
				}

				token, err := ParseBearer(authHeader)
				if err != nil {
					log.Debug().
						Err(err).
						Str("request_id", GetRequestID(r.Context())).
						Int("header_length", len(authHeader)).
						Msg("Auth rejected: no bearer token KubeGlass accepts")
					writeJSONError(w, http.StatusUnauthorized, err.Error())
					return
				}

				// Ensure the OIDC validator is available. This check comes after
				// token extraction so that obviously malformed requests still get
				// proper 401 responses rather than a misleading 500.
				if state.validator == nil {
					log.Error().
						Str("request_id", GetRequestID(r.Context())).
						Msg("Auth error: OIDC validator is nil - server misconfiguration")
					writeJSONError(w, http.StatusInternalServerError, "authentication service unavailable")
					return
				}

				// Check the token validation cache first to avoid redundant
				// cryptographic verification on every request.
				tokenHash := hashToken(token)
				state.cacheMu.RLock()
				entry, cacheHit := state.cacheMap[tokenHash]
				state.cacheMu.RUnlock()
				if cacheHit {
					// Past its TTL or the token's exp, an entry is stale:
					// validating again answers an expired token as it
					// answers one that was never cached.
					if time.Now().Before(entry.validUntil) {
						// Cache hit - inject the cached identity and proceed.
						ctx := context.WithValue(r.Context(), ContextKeyUserID, entry.claims.Subject)
						ctx = context.WithValue(ctx, ContextKeyUserGroups, entry.claims.Groups)
						next.ServeHTTP(w, r.WithContext(ctx))
						return
					}
					// Stale entry - remove it and re-validate.
					state.cacheMu.Lock()
					delete(state.cacheMap, tokenHash)
					state.cacheMu.Unlock()
				}

				claims, err := state.validator.ValidateToken(r.Context(), token)
				if err != nil {
					statusCode := http.StatusUnauthorized
					errMsg := "authentication failed"
					wwwAuth := `Bearer error="invalid_token"`

					// Differentiate expired tokens from other validation failures.
					// Expired tokens get a Token-Expired header so the frontend can
					// proactively trigger a silent refresh rather than a full re-login.
					if errors.Is(err, auth.ErrTokenExpired) {
						errMsg = "token has expired"
						wwwAuth = `Bearer error="invalid_token", error_description="token expired"`
						w.Header().Set("Token-Expired", "true")
					}

					log.Debug().
						Err(err).
						Str("request_id", GetRequestID(r.Context())).
						Str("remote_addr", r.RemoteAddr).
						Msg("OIDC token validation failed")

					w.Header().Set("WWW-Authenticate", wwwAuth)
					writeJSONError(w, statusCode, errMsg)
					return
				}

				// Cache the validated claims for future requests with the same token.
				// Enforce the max cache size to prevent unbounded memory growth.
				// When at capacity, evict the oldest entry (LRU) to make room.
				state.cacheMu.Lock()
				if len(state.cacheMap) >= state.cacheMax {
					// Evict the oldest entry by cachedAt timestamp.
					var oldestKey string
					var oldestTime time.Time
					for k, v := range state.cacheMap {
						if oldestKey == "" || v.cachedAt.Before(oldestTime) {
							oldestKey = k
							oldestTime = v.cachedAt
						}
					}
					if oldestKey != "" {
						delete(state.cacheMap, oldestKey)
						log.Debug().
							Int("count", len(state.cacheMap)).
							Int("max", state.cacheMax).
							Msg("Token cache at capacity - evicted oldest entry (LRU)")
					}
				}
				state.cacheMap[tokenHash] = newTokenCacheEntry(claims, time.Now(), state.cacheTTL, state.validator.ClockSkew())
				state.cacheMu.Unlock()

				log.Debug().
					Str("request_id", GetRequestID(r.Context())).
					Str("user_id", claims.Subject).
					Str("email", claims.Email).
					Strs("groups", claims.Groups).
					Msg("OIDC authentication successful")

				// Inject the authenticated identity into the context.
				ctx := context.WithValue(r.Context(), ContextKeyUserID, claims.Subject)
				ctx = context.WithValue(ctx, ContextKeyUserGroups, claims.Groups)
				next.ServeHTTP(w, r.WithContext(ctx))
				return

			default:
				// Unknown auth mode - reject the request. This should never
				// happen if config validation is working correctly.
				log.Error().
					Str("auth_mode", authMode).
					Msg("Unknown auth mode - rejecting request")
				writeJSONError(w, http.StatusInternalServerError, "authentication service misconfigured")
				return
			}
		})
	}
}

// GetUserID extracts the authenticated user ID from the request context.
// Returns an empty string if no user identity is set (e.g. unauthenticated
// request or middleware not applied).
func GetUserID(ctx context.Context) string {
	if id, ok := ctx.Value(ContextKeyUserID).(string); ok {
		return id
	}
	return ""
}

// GetUserGroups extracts the authenticated user's group memberships from the
// request context. Returns nil if no groups are set.
func GetUserGroups(ctx context.Context) []string {
	if groups, ok := ctx.Value(ContextKeyUserGroups).([]string); ok {
		return groups
	}
	return nil
}

// ImpersonationMiddleware records an "Act As" request: the signed-in user
// asking to see the cluster as another user and groups, like kubectl --as.
// The UI sends X-Impersonate-User and X-Impersonate-Group, or the as and
// asGroup query parameters on WebSocket URLs, where browsers can't set
// headers. Groups may repeat or be comma-separated.
//
// This only records the request. Clients are built by
// k8s.KubeManager.ClientsActingAs, which first checks that the signed-in
// user may impersonate the target, because KubeGlass's own credentials can
// impersonate anyone.
func ImpersonationMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// A name the header can't carry as it is comes encoded (HeaderName).
		asUser, userOK := HeaderName(r.Header.Get("X-Impersonate-User"))
		groups, groupsOK := HeaderNames(r.Header.Values("X-Impersonate-Group"))
		// Only WebSockets, which can't send headers, name it in the URL: a
		// link elsewhere can't make a request act as someone. A URL carries
		// any name, but asGroup is comma-separated as the header is, so a
		// group with a comma in it comes encoded there too.
		if asUser == "" && userOK && strings.HasPrefix(r.URL.Path, "/ws/") {
			q := r.URL.Query()
			asUser = strings.TrimSpace(q.Get("as"))
			groups, groupsOK = HeaderNames(q["asGroup"])
		}
		if !userOK || !groupsOK {
			writeJSONError(w, http.StatusBadRequest, "the user or groups to act as aren't names: an encoded value doesn't decode to UTF-8 without control characters")
			return
		}
		if asUser == "" || GetUserID(r.Context()) == "" {
			next.ServeHTTP(w, r)
			return
		}

		if auth.HasNUL(asUser) || auth.HasNUL(groups...) {
			writeJSONError(w, http.StatusBadRequest, "the user and groups to act as must not contain NUL characters")
			return
		}
		log.Debug().
			Str("authenticated_user", GetUserID(r.Context())).
			Str("act_as", asUser).
			Strs("act_as_groups", groups).
			Str("request_id", GetRequestID(r.Context())).
			Msg("Act As requested")

		ctx := context.WithValue(r.Context(), contextKeyImpersonation, &ImpersonationInfo{
			User:   asUser,
			Groups: groups,
		})
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// ActAs returns the identity the request asked to act as, or "" and nil.
func ActAs(ctx context.Context) (string, []string) {
	if info := GetImpersonation(ctx); info != nil {
		return info.User, info.Groups
	}
	return "", nil
}

// HeaderCluster names the cluster (kubeconfig context) a request is for
// when that isn't its session's: a list that shows several clusters loads
// and changes each row on the row's own cluster. QueryCluster is the same
// on WebSocket URLs, where browsers can't set headers; only /ws/ requests
// read it.
const (
	HeaderCluster = "X-KubeGlass-Cluster"
	QueryCluster  = "cluster"
)

// HeaderContext names the cluster the request's tab shows, which its
// session should be on. The server refuses a request whose session is on
// another, as it closes a WebSocket that says so in its ctx parameter
// (QueryContext). A new session starts on that cluster when it may
// (session.Registry.SetStartCheck).
const HeaderContext = "X-KubeGlass-Context"

// QueryContext is HeaderContext on WebSocket URLs, where browsers can't
// set headers.
const QueryContext = "ctx"

// encodedHeaderPrefix starts a header value that carries a name as
// percent-encoded UTF-8, as RFC 8187 writes an ext-value. Browsers send
// only Latin-1 in a header, and a Latin-1 byte isn't the name's UTF-8, so
// the UI encodes a name outside printable ASCII (a cluster called 本番 or
// café-prod), or with spaces at its ends. Other values are the name itself.
const encodedHeaderPrefix = "UTF-8''"

// HeaderName is the name header value v carries: decoded when it is
// encoded (encodedHeaderPrefix), and else v without the spaces at its
// ends, which HTTP drops anyway. ok is false for an encoding that doesn't
// decode to a name (decodedName).
func HeaderName(v string) (name string, ok bool) {
	if len(v) < len(encodedHeaderPrefix) || !strings.EqualFold(v[:len(encodedHeaderPrefix)], encodedHeaderPrefix) {
		return strings.TrimSpace(v), true
	}
	return decodedName(v[len(encodedHeaderPrefix):])
}

// HeaderNames is the names a header's values carry, each a comma-separated
// list; in an encoded value each name is encoded, so a comma in one is %2C.
// Empty names are left out. ok is false when one doesn't decode.
func HeaderNames(values []string) (names []string, ok bool) {
	for _, v := range values {
		if len(v) < len(encodedHeaderPrefix) || !strings.EqualFold(v[:len(encodedHeaderPrefix)], encodedHeaderPrefix) {
			names = append(names, listedNames(v)...)
			continue
		}
		for _, part := range strings.Split(v[len(encodedHeaderPrefix):], ",") {
			name, ok := decodedName(part)
			if !ok {
				return nil, false
			}
			if name != "" {
				names = append(names, name)
			}
		}
	}
	return names, true
}

// decodedName is the name encoded, percent-encoded UTF-8, carries, as it
// is: an encoded name keeps the spaces at its ends. ok is false for an
// encoding that doesn't decode to UTF-8, or to a control character, which
// a header couldn't carry before it was encoded either.
func decodedName(encoded string) (name string, ok bool) {
	// PathUnescape, as + is a + in a name, not a space.
	name, err := url.PathUnescape(encoded)
	if err != nil || !utf8.ValidString(name) || strings.ContainsFunc(name, unicode.IsControl) {
		return "", false
	}
	return name, true
}

// listedNames is the names in the comma-separated list v, without the
// spaces at their ends and the empty ones.
func listedNames(v string) []string {
	var names []string
	for _, part := range strings.Split(v, ",") {
		if part = strings.TrimSpace(part); part != "" {
			names = append(names, part)
		}
	}
	return names
}

// RequestedCluster is the cluster r names (HeaderCluster, or QueryCluster
// on a WebSocket), or "" when it names none. ClusterConflict refuses a
// request whose header doesn't decode.
func RequestedCluster(r *http.Request) string {
	if name, _ := HeaderName(r.Header.Get(HeaderCluster)); name != "" {
		return name
	}
	// A URL carries a name as it is, the spaces at its ends too.
	if strings.HasPrefix(r.URL.Path, "/ws/") {
		return r.URL.Query().Get(QueryCluster)
	}
	return ""
}

// ClusterConflict says why r names no single cluster, or is nil: its
// HeaderCluster doesn't decode (HeaderName), or it is a WebSocket that
// names one cluster in the header and another in QueryCluster.
// RequestedCluster takes the header's; the request is refused rather than
// run on either.
func ClusterConflict(r *http.Request) error {
	header, ok := HeaderName(r.Header.Get(HeaderCluster))
	if !ok {
		return fmt.Errorf("the %s header isn't a cluster name: its encoded value doesn't decode to UTF-8 without control characters", HeaderCluster)
	}
	if !strings.HasPrefix(r.URL.Path, "/ws/") {
		return nil
	}
	query := r.URL.Query().Get(QueryCluster)
	if header == "" || query == "" || header == query {
		return nil
	}
	return fmt.Errorf("the %s header names cluster %q and the %s parameter %q", HeaderCluster, header, QueryCluster, query)
}

// fromTrustedProxy reports whether remoteAddr (host:port, or an address)
// is in one of the trusted proxy ranges.
func fromTrustedProxy(remoteAddr string, trusted []*net.IPNet) bool {
	host := remoteAddr
	if h, _, err := net.SplitHostPort(remoteAddr); err == nil {
		host = h
	}
	ip := net.ParseIP(host)
	return ip != nil && slices.ContainsFunc(trusted, func(n *net.IPNet) bool { return n.Contains(ip) })
}

// CompressionMiddleware gzip-compresses responses for clients that accept it.
// Small bodies and already-compressed content types pass through unchanged.
func CompressionMiddleware(next http.Handler) http.Handler {
	return gzhttp.GzipHandler(next)
}

// HeaderOption changes what SecurityHeaders sends.
type HeaderOption func(*headerOptions)

type headerOptions struct {
	// hostOnlyHSTS leaves includeSubDomains out of HSTS.
	hostOnlyHSTS bool
}

// ForBasePath is for KubeGlass served under basePath ("" changes nothing).
// It shares the host with other sites then, so HSTS speaks for this host
// only: includeSubDomains would bind every subdomain of the host, on
// behalf of sites KubeGlass doesn't know about.
func ForBasePath(basePath string) HeaderOption {
	return func(o *headerOptions) { o.hostOnlyHSTS = basePath != "" }
}

// SecurityHeaders adds recommended security response headers.
//
// The trustedProxies parameter determines which source IPs are trusted for
// X-Forwarded-Proto. If nil or empty, only direct TLS (r.TLS != nil) triggers
// HSTS, preventing a spoofed X-Forwarded-Proto header from enabling HSTS on
// plain-HTTP deployments.
func SecurityHeaders(trustedProxies []*net.IPNet, opts ...HeaderOption) func(http.Handler) http.Handler {
	var o headerOptions
	for _, opt := range opts {
		opt(&o)
	}
	hsts := fmt.Sprintf("max-age=%d; includeSubDomains", hstsMaxAgeSecs)
	if o.hostOnlyHSTS {
		hsts = fmt.Sprintf("max-age=%d", hstsMaxAgeSecs)
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("X-Frame-Options", "DENY")
			// Only set HSTS when the connection is actually over TLS (direct or
			// via a trusted reverse proxy). Setting HSTS on plain HTTP responses
			// is a no-op per the RFC and can confuse security scanners.
			isTLS := r.TLS != nil
			if !isTLS && r.Header.Get("X-Forwarded-Proto") == "https" && len(trustedProxies) > 0 {
				// Verify that the request arrived from a trusted proxy before
				// trusting the X-Forwarded-Proto header.
				peerIP := r.RemoteAddr
				if host, _, err := net.SplitHostPort(peerIP); err == nil {
					peerIP = host
				}
				if parsed := net.ParseIP(peerIP); parsed != nil {
					for _, cidr := range trustedProxies {
						if cidr.Contains(parsed) {
							isTLS = true
							break
						}
					}
				}
			}
			if isTLS {
				// No "preload": that is the site owner's choice to submit
				// to browsers' lists, which is hard to undo.
				w.Header().Set("Strict-Transport-Security", hsts)
			}
			w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
			w.Header().Set("X-XSS-Protection", "0")
			// No other origin may embed KubeGlass's responses or keep a
			// handle on its window.
			w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
			w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
			// Permissions-Policy restricts access to powerful browser features that a
			// Kubernetes dashboard has no reason to use. interest-cohort=() opts out
			// of Google's FLoC/Topics tracking.
			w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), interest-cohort=()")
			next.ServeHTTP(w, r)
		})
	}
}

// MaxBodySize limits the size of incoming request bodies to prevent denial-of-
// service attacks via excessively large payloads. When the limit is exceeded,
// subsequent reads from the request body return an error and the server
// responds with HTTP 413 (Request Entity Too Large).
//
// This middleware wraps the request body with http.MaxBytesReader, which is the
// standard Go mechanism for body size enforcement. It integrates cleanly with
// json.Decoder and io.ReadAll - both return an error when the limit is reached.
//
// Only methods that typically carry a request body (POST, PUT, PATCH) are
// subject to the limit. GET, HEAD, OPTIONS, DELETE, and TRACE are exempt.
func MaxBodySize(maxBytes int64) func(http.Handler) http.Handler {
	return MaxBodySizeBy(func(*http.Request) int64 { return maxBytes })
}

// MaxBodySizeBy is MaxBodySize with the limit limit gives for each
// request: larger for a YAML apply, and none (a negative limit) for a file
// upload, whose handler applies a limit of its own.
func MaxBodySizeBy(limit func(*http.Request) int64) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.Method {
			case http.MethodPost, http.MethodPut, http.MethodPatch:
				if n := limit(r); r.Body != nil && n >= 0 {
					r.Body = http.MaxBytesReader(w, r.Body, n)
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}

// CSRFProtection guards mutating
// API endpoints. It requires that at least one of the following conditions is
// met on every state-changing request.
//
//   - An Authorization header is present (non-simple; triggers CORS preflight).
//   - An X-Requested-With header is present (standard AJAX CSRF marker).
//   - An X-CSRF-Token header is present (explicit CSRF token).
//   - The Content-Type starts with "application/json" (non-simple; preflight).
//
// Any of these headers cause the browser to issue a CORS preflight (OPTIONS)
// request before sending the actual request. Because the CORSMiddleware
// restricts allowed origins, a cross-origin attacker cannot pass the preflight
// and so cannot send a request with these headers.
//
// GET, HEAD and OPTIONS are exempt: they must not change anything.
func CSRFProtection(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Safe methods are exempt from CSRF checks.
		switch r.Method {
		case http.MethodGet, http.MethodHead, http.MethodOptions:
			next.ServeHTTP(w, r)
			return
		}

		// Accept the request if any non-simple header is present. Each of
		// these forces the browser to send a CORS preflight, which our CORS
		// configuration restricts to known origins.
		if r.Header.Get("Authorization") != "" ||
			r.Header.Get("X-Requested-With") != "" ||
			r.Header.Get("X-CSRF-Token") != "" {
			next.ServeHTTP(w, r)
			return
		}
		// Check Content-Type: only exact "application/json" (ignoring charset
		// suffixes) qualifies as a non-simple type that triggers CORS preflight.
		// Broader prefix matching (e.g. "application/json-patch+json") is
		// intentionally accepted as those are also non-simple content types.
		ct := strings.TrimSpace(r.Header.Get("Content-Type"))
		if ct != "" {
			mediaType := strings.SplitN(ct, ";", 2)[0]
			mediaType = strings.TrimSpace(strings.ToLower(mediaType))
			if mediaType == "application/json" ||
				mediaType == "application/json-patch+json" ||
				mediaType == "application/merge-patch+json" ||
				mediaType == "application/strategic-merge-patch+json" {
				next.ServeHTTP(w, r)
				return
			}
		}

		log.Warn().
			Str("request_id", GetRequestID(r.Context())).
			Str("method", r.Method).
			Str("path", r.URL.Path).
			Str("remote_addr", r.RemoteAddr).
			Str("content_type", r.Header.Get("Content-Type")).
			Msg("CSRF protection: blocked request missing required non-simple header")

		writeJSONError(w, http.StatusForbidden, "CSRF validation failed: mutating requests require Authorization, X-Requested-With, X-CSRF-Token, or Content-Type: application/json")
	})
}
