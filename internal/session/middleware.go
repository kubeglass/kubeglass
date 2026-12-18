// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package session

import (
	"context"
	"errors"
	"net/http"

	"github.com/google/uuid"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/middleware"
)

// Context key - used to pass session info through the request context.
// Using a private type prevents collisions with keys from other packages.

// sessionContextKey is a private type for the session context key.
type sessionContextKey string

const (
	// ContextKeySession is the context key under which the Session is
	// stored in each request's context.Context. Handlers retrieve it via
	// [GetSessionFromContext].
	ContextKeySession sessionContextKey = "kubeglass_session"
)

// HTTP header and cookie names.

const (
	// headerSessionID is the HTTP header name used to transmit the session ID
	// between the frontend and backend. The frontend sends it on every request;
	// the backend echoes it back (and sets it on session creation).
	headerSessionID = "X-Session-ID"

	// cookieSessionID is the cookie name used as a fallback when the header is
	// not present. Cookies survive across page refreshes even if the frontend
	// JavaScript hasn't loaded yet (e.g., initial HTML load).
	cookieSessionID = "kubeglass-session-id"

	// cookieMaxAge is the cookie lifetime in seconds (30 days). This is
	// intentionally longer than the server-side session TTL because the
	// cookie is just a hint - the server creates a fresh session if the
	// referenced one has expired.
	cookieMaxAge = 30 * 24 * 60 * 60 // 30 days
)

// maxSessionIDLength is the maximum allowed length for a client-supplied
// session ID. UUIDs in standard format are 36 characters. Any value longer
// than this is rejected to prevent memory abuse from a malicious client
// sending excessively long session identifiers.
const maxSessionIDLength = 128

// isValidSessionID checks that a client-supplied session ID is safe to use
// as a map key and in HTTP cookies. It must be non-empty, within the length
// limit ([maxSessionIDLength] = 128), and contain only alphanumeric
// characters, hyphens (-), and underscores (_).
//
// Characters with special meaning in cookies per RFC 6265 (such as ';', '=',
// '"', '\', and space) are explicitly rejected to prevent cookie injection
// and parsing ambiguity.
func isValidSessionID(id string) bool {
	if id == "" || len(id) > maxSessionIDLength {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		switch {
		case c >= 'a' && c <= 'z':
		case c >= 'A' && c <= 'Z':
		case c >= '0' && c <= '9':
		case c == '-' || c == '_':
		default:
			return false
		}
	}
	return true
}

// Middleware.

// querySessionID is the query parameter that carries the session ID on
// WebSocket URLs, where browsers can't set headers (WebSocketMiddleware).
const querySessionID = "sid"

// Middleware returns an HTTP middleware that manages per-request session
// context. It implements the following session lifecycle:
//
//  1. Extracts the session ID from the X-Session-ID header or the
//     kubeglass-session-id cookie. If neither is present, a new UUID v4 is
//     generated and set on both the response header and a Set-Cookie header.
//     Session IDs are validated to contain only alphanumeric characters,
//     hyphens, and underscores (max 128 chars); invalid IDs are discarded
//     and replaced with a fresh UUID.
//  2. Looks the session up for the signed-in user and groups. An ID that
//     belongs to someone else is replaced with a new one, as in step 1.
func Middleware(registry *Registry) func(http.Handler) http.Handler {
	return middlewareFor(registry, false)
}

// WebSocketMiddleware is Middleware for WebSocket upgrades: it also takes
// the session ID from the sid query parameter, because the browser can't
// send the X-Session-ID header on a WebSocket. Only /ws/ routes use it, so
// a session ID in an ordinary link does nothing.
func WebSocketMiddleware(registry *Registry) func(http.Handler) http.Handler {
	return middlewareFor(registry, true)
}

func middlewareFor(registry *Registry, fromQuery bool) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// resolve the session ID.
			sessionID := r.Header.Get(headerSessionID)
			if sessionID == "" && fromQuery {
				sessionID = r.URL.Query().Get(querySessionID)
			}
			if sessionID == "" {
				// Fall back to the cookie, when there is one. Several can only
				// mean another site under this domain set one too; none of
				// them is used.
				if cookies := r.CookiesNamed(registry.CookieName(r)); len(cookies) == 1 && cookies[0].Value != "" {
					sessionID = cookies[0].Value
				}
			}

			isNew := false
			if sessionID == "" {
				// No session ID from client - generate a new one.
				sessionID = uuid.New().String()
				isNew = true
			} else if !isValidSessionID(sessionID) {
				// Malformed or excessively long session ID - discard it and
				// generate a fresh one to prevent map-key abuse.
				log.Debug().
					Int("length", len(sessionID)).
					Msg("Discarding invalid session ID from client")
				sessionID = uuid.New().String()
				isNew = true
			}

			// resolve the authenticated user ID (set by auth middleware).
			userID := middleware.GetUserID(r.Context())
			if userID == "" {
				userID = "local-user"
			}
			groups := middleware.GetUserGroups(r.Context())

			// get or create the session. A new one starts on the cluster the
			// tab shows when it may, so a tab whose session KubeGlass lost (a
			// restart, a dropped session) comes back where it was; a session
			// that exists and is elsewhere is left alone, and the clients
			// middleware refuses the request (409).
			// A name the header can't carry as it is comes encoded; one
			// that doesn't decode starts nowhere in particular, and the
			// clients middleware refuses the request.
			want, _ := middleware.HeaderName(r.Header.Get(middleware.HeaderContext))
			if want == "" && fromQuery {
				want = r.URL.Query().Get(middleware.QueryContext)
			}
			start := func() string { return registry.startOn(r, want) }
			sc, err := registry.GetOrCreateSessionOn(sessionID, userID, groups, start)
			if errors.Is(err, ErrNotOwner) {
				// Another identity's session: this caller gets its own.
				log.Warn().
					Str("user_id", userID).
					Msg("Session ID belongs to another user; starting a new session")
				sessionID = uuid.New().String()
				isNew = true
				sc, err = registry.GetOrCreateSessionOn(sessionID, userID, groups, start)
			}

			// Always echo the session ID back in the response header so the
			// frontend can capture it (even on the very first request).
			w.Header().Set(headerSessionID, sessionID)

			// Set the cookie on new sessions so later requests that carry no
			// session ID still find this one.
			if isNew {
				setSessionCookie(w, r, registry.CookieName(r), sessionID)
			}

			if err != nil {
				// Log the error but do NOT fail the request. Graceful degradation:
				// handlers that check for a session will fall back to the global
				// context when GetSessionFromContext returns nil.
				log.Warn().
					Err(err).
					Msg("Failed to initialize session - request will use global context as fallback")
				next.ServeHTTP(w, r)
				return
			}

			// inject the session into the request context.
			ctx := context.WithValue(r.Context(), ContextKeySession, sc)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// secureRequest reports whether r arrived over HTTPS: direct TLS, or a
// TLS-terminating reverse proxy that sets X-Forwarded-Proto.
func secureRequest(r *http.Request) bool {
	return r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https"
}

// setSessionCookie sets the session cookie name to sessionID.
func setSessionCookie(w http.ResponseWriter, r *http.Request, name, sessionID string) {
	isSecure := secureRequest(r)

	// SameSite=Strict matches the setting in auth/session.go for
	// defense-in-depth. Strict mode prevents the browser from
	// sending this cookie on ANY cross-origin request, mitigating
	// CSRF attacks. Lax mode would allow the cookie on top-level
	// navigations, which is unnecessary for an API-driven SPA.
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    sessionID,
		Path:     "/",
		MaxAge:   cookieMaxAge,
		HttpOnly: true,
		Secure:   isSecure,
		SameSite: http.SameSiteStrictMode,
	})
}

// Context helpers.

// GetSessionFromContext extracts the Session from the request context.
//
// Returns nil if no session is present (e.g., when the session middleware is
// not installed, or session initialization failed). Callers MUST handle the
// nil case - typically by falling back to the global KubeManager context.
//
// Important: Downstream handlers MUST nil-check the return value. The session
// middleware sets the context value only on success; if session initialization
// fails (e.g., KubeManager is unreachable), the request proceeds without a
// session and this function returns nil.
func GetSessionFromContext(ctx context.Context) *Session {
	if sc, ok := ctx.Value(ContextKeySession).(*Session); ok {
		return sc
	}
	return nil
}
