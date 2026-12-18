// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package login signs people in to KubeGlass in the browser, in auth modes
// "oidc" and "token".
//
// In oidc mode it runs the OpenID Connect authorization code flow with PKCE
// (S256), state and nonce, as OAuth 2.0 Security Best Current Practice
// (RFC 9700) asks: /auth/login sends the browser to the provider,
// /auth/callback exchanges the code for tokens and checks the ID token, and
// /auth/logout ends the session, at the provider too when it supports
// RP-initiated logout. In token mode the sign-in page posts a Kubernetes
// bearer token to /auth/token, which is checked against the API server.
//
// Either way the browser gets only an httpOnly session cookie holding a
// random session ID. Tokens stay on the server, in sessions sealed with
// AES-256-GCM before they reach the data directory, and are never put in
// a URL or a log line. Requests that change something must come from
// KubeGlass's own pages: Fetch Metadata and Origin checks
// (http.CrossOriginProtection) plus a per-session CSRF token.
package login

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/auth"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Modes.
const (
	ModeOIDC  = "oidc"
	ModeToken = "token"
)

// Persister keeps sealed sessions; *store.Store is one.
type Persister interface {
	PutLoginSession(key, sealed []byte, expires time.Time) error
	LoginSession(key []byte) ([]byte, error)
	DeleteLoginSession(key []byte) error
}

// Config configures a Manager.
type Config struct {
	// Mode is ModeOIDC or ModeToken.
	Mode string

	// Validator checks ID tokens and holds the provider's endpoints (oidc).
	Validator *auth.OIDCValidator
	// ClientID and ClientSecret are KubeGlass's client at the provider. An
	// empty secret makes it a public client, which PKCE alone protects.
	ClientID     string
	ClientSecret string
	// Scopes are asked for at sign-in; "openid" must be one.
	Scopes []string
	// RedirectURL is the redirect URI registered at the provider, sent
	// exactly as configured (never built from request headers).
	RedirectURL string
	// ProviderName is shown on the sign-in button. Empty guesses it from
	// the issuer.
	ProviderName string

	// BasePath is the path KubeGlass is served under, such as "/kubeglass"
	// ("" for the root): the cookies are scoped to it, and the provider
	// sends the browser back under it after signing out. Redirects to
	// KubeGlass's own pages are written without it, as app paths
	// ("/sign-in"); the server puts it in front (middleware.BasePath).
	BasePath string

	// Kube checks pasted tokens with the API server (token mode).
	Kube *k8s.KubeManager

	// IdleTimeout ends a session nobody used for this long; Lifetime ends
	// every session this long after sign-in.
	IdleTimeout time.Duration
	Lifetime    time.Duration
	// Store keeps sessions across restarts, sealed with Key (32 bytes).
	// Without a Store sessions live in memory.
	Store Persister
	Key   []byte
	// TrustedOrigins are other origins whose pages may send requests that
	// change something (cors_allowed_origins).
	TrustedOrigins []string
	// HTTPClient talks to the provider. Nil uses one with a 10 s timeout.
	HTTPClient *http.Client
	// Now is the clock; nil is time.Now.
	Now func() time.Time
}

// Manager runs sign-in, sign-out and sessions. It implements
// middleware.SessionAuthenticator.
type Manager struct {
	cfg          Config
	redirect     *url.URL
	publicOrigin string
	endpoints    auth.ProviderEndpoints
	cop          *http.CrossOriginProtection
	sessions     *sessionStore
	pending      *pendingLogins
	bearer       *bearerCache
	httpClient   *http.Client
	logger       zerolog.Logger
}

var _ middleware.SessionAuthenticator = (*Manager)(nil)

// New returns a Manager for cfg.
func New(cfg Config) (*Manager, error) {
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.IdleTimeout <= 0 {
		cfg.IdleTimeout = 4 * time.Hour
	}
	if cfg.Lifetime <= 0 {
		cfg.Lifetime = 24 * time.Hour
	}
	m := &Manager{
		cfg:     cfg,
		cop:     http.NewCrossOriginProtection(),
		pending: newPendingLogins(),
		bearer:  newBearerCache(),
		logger:  log.With().Str("component", "login").Logger(),
	}
	m.httpClient = cfg.HTTPClient
	if m.httpClient == nil {
		m.httpClient = &http.Client{
			Timeout: 10 * time.Second,
			// A redirect from the token endpoint would resend the code or
			// the client secret somewhere else.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}
	}

	switch cfg.Mode {
	case ModeOIDC:
		if err := m.checkOIDCConfig(); err != nil {
			return nil, err
		}
	case ModeToken:
		if cfg.Kube == nil {
			return nil, errors.New("login: token mode needs the cluster to check tokens with")
		}
	default:
		return nil, fmt.Errorf("login: unknown mode %q", cfg.Mode)
	}

	for _, o := range cfg.TrustedOrigins {
		if err := m.cop.AddTrustedOrigin(o); err != nil {
			return nil, fmt.Errorf("login: trusted origin %q: %w", o, err)
		}
	}
	if m.publicOrigin != "" {
		// Requests through a proxy that rewrites Host still come from here.
		if err := m.cop.AddTrustedOrigin(m.publicOrigin); err != nil {
			return nil, fmt.Errorf("login: origin of the redirect URL: %w", err)
		}
	}

	sessions, err := newSessionStore(cfg.Store, cfg.Key)
	if err != nil {
		return nil, err
	}
	m.sessions = sessions
	return m, nil
}

func (m *Manager) checkOIDCConfig() error {
	cfg := m.cfg
	if cfg.Validator == nil {
		return errors.New("login: oidc mode needs the provider's validator")
	}
	if cfg.ClientID == "" {
		return errors.New("login: oidc mode needs a client ID")
	}
	u, err := url.Parse(cfg.RedirectURL)
	if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") {
		return fmt.Errorf("login: redirect URL %q must be an absolute http or https URL", cfg.RedirectURL)
	}
	m.redirect = u
	m.publicOrigin = u.Scheme + "://" + u.Host

	m.endpoints = cfg.Validator.Endpoints()
	ep := m.endpoints
	if ep.AuthorizationEndpoint == "" || ep.TokenEndpoint == "" {
		return errors.New("login: the provider's discovery document has no authorization_endpoint or token_endpoint")
	}
	for name, endpoint := range map[string]string{
		"authorization_endpoint": ep.AuthorizationEndpoint,
		"token_endpoint":         ep.TokenEndpoint,
		"end_session_endpoint":   ep.EndSessionEndpoint,
	} {
		if endpoint != "" && !strings.HasPrefix(endpoint, "https://") && !auth.IsLoopbackURL(endpoint) {
			return fmt.Errorf("login: the provider's %s %q doesn't use HTTPS", name, endpoint)
		}
	}
	if len(ep.CodeChallengeMethods) > 0 && !containsFold(ep.CodeChallengeMethods, "S256") {
		m.logger.Warn().Strs("methods", ep.CodeChallengeMethods).Msg("The provider doesn't list PKCE S256; KubeGlass sends it anyway")
	}
	if !containsFold(cfg.Scopes, "openid") {
		return errors.New("login: the scopes must include openid")
	}
	if m.cfg.ProviderName == "" {
		m.cfg.ProviderName = guessProviderName(cfg.Validator.Issuer())
	}
	return nil
}

// RegisterRoutes adds the /auth/ routes to mux.
func (m *Manager) RegisterRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /auth/session", m.handleSession)
	mux.HandleFunc("POST /auth/logout", m.handleLogout)
	switch m.cfg.Mode {
	case ModeOIDC:
		mux.HandleFunc("GET /auth/login", m.handleLogin)
		mux.HandleFunc("GET /auth/callback", m.handleCallback)
	case ModeToken:
		mux.HandleFunc("POST /auth/token", m.handleToken)
	}
}

// Authenticate implements middleware.SessionAuthenticator.
func (m *Manager) Authenticate(r *http.Request) (middleware.SessionIdentity, error) {
	if m.cfg.Mode == ModeToken {
		if token, ok := bearerToken(r); ok {
			return m.authenticateBearer(r.Context(), token)
		}
	}
	e, err := m.current(r)
	if err != nil {
		return middleware.SessionIdentity{}, err
	}
	defer e.mu.Unlock()
	if err := m.checkCSRF(r, r.Header.Get(csrfHeader), e.s.CSRF); err != nil {
		return middleware.SessionIdentity{}, err
	}
	return e.identity(), nil
}

// current returns r's session, refreshed and marked used, with its lock
// held; the caller unlocks it.
func (m *Manager) current(r *http.Request) (*entry, error) {
	id, err := m.sessionID(r)
	if errors.Is(err, middleware.ErrCookieConflict) {
		m.logger.Warn().Err(err).Msg("Refused a request with more than one session cookie; another site under this domain may have set one")
		return nil, err
	}
	if err != nil {
		return nil, fmt.Errorf("%w: no session cookie", middleware.ErrSignInRequired)
	}
	e, err := m.sessions.get(id)
	if err != nil {
		m.logger.Error().Err(err).Msg("Failed to read a sign-in session")
	}
	if e == nil {
		return nil, fmt.Errorf("%w: unknown session", middleware.ErrSignInRequired)
	}
	e.mu.Lock()
	if e.gone {
		// Ended while this request waited for it.
		e.mu.Unlock()
		return nil, fmt.Errorf("%w: unknown session", middleware.ErrSignInRequired)
	}
	now := m.cfg.Now()
	if reason := m.ended(e, now); reason != "" {
		user := e.s.User
		e.mu.Unlock()
		m.sessions.delete(id, false)
		m.logger.Info().Str("user", user).Str("reason", reason).Msg("Sign-in session ended")
		return nil, fmt.Errorf("%w: session %s", middleware.ErrSignInRequired, reason)
	}
	if m.cfg.Mode == ModeOIDC {
		if err := m.keepFresh(r.Context(), e, now, refreshTimeout); err != nil {
			e.mu.Unlock()
			m.sessions.delete(id, false)
			return nil, err
		}
	}
	e.s.LastSeen = now
	if now.Sub(e.saved) >= time.Minute {
		if err := m.sessions.save(e); err != nil {
			m.logger.Error().Err(err).Msg("Failed to save a sign-in session")
		}
	}
	return e, nil
}

// OnSessionEnd has fn told of every sign-in session that ends: by its
// name (middleware.SessionIdentity.Session), and whether the person signed
// out (in oidc or token mode, or with several session cookies at once)
// rather than the session running out, failing to refresh or being
// replaced by a new sign-in. What was opened with the session, such as
// its WebSockets, can then end too. fn must not block.
func (m *Manager) OnSessionEnd(fn func(session string, signedOut bool)) {
	m.sessions.ended.Store(&fn)
}

// touchRefreshTimeout bounds a token refresh that shell input starts
// (Touch): it holds the session's lock, which the session's requests wait
// for.
const touchRefreshTimeout = 5 * time.Second

// Touch marks the sign-in session named session
// (middleware.SessionIdentity.Session) used now, as a request does, so
// what someone types into a shell keeps the session from ending as idle
// while the page makes no requests (a tab in the background). In oidc mode
// it also refreshes the tokens as a request would, once they are due, off
// the caller's goroutine: a shell kept in use must not keep a session the
// provider refuses. It never waits: a request that holds the session (and
// may be refreshing it) is use already. It doesn't revive a session that
// has ended or look in the store for one that isn't in memory.
func (m *Manager) Touch(session string) {
	raw, err := hex.DecodeString(session)
	if err != nil || len(raw) != len([32]byte{}) {
		return
	}
	e := m.sessions.inMemory([32]byte(raw))
	if e == nil || !e.mu.TryLock() {
		return
	}
	now := m.cfg.Now()
	if e.gone || m.ended(e, now) != "" {
		e.mu.Unlock()
		return
	}
	e.s.LastSeen = now
	if now.Sub(e.saved) >= time.Minute {
		if err := m.sessions.save(e); err != nil {
			m.logger.Error().Err(err).Msg("Failed to save a sign-in session")
		}
	}
	due := m.cfg.Mode == ModeOIDC && !now.Before(e.s.TokenExpiry.Add(-refreshMargin(&e.s)))
	e.mu.Unlock()
	if due && e.freshening.CompareAndSwap(false, true) {
		util.SafeGoNamed("sign-in-touch-refresh", func() {
			defer e.freshening.Store(false)
			m.freshen(e)
		})
	}
}

// freshen refreshes e's tokens for Touch, as a request does (keepFresh),
// and ends the session when the provider refuses it or its ID token has
// expired; the ended hook then closes its sockets. A request holding e is
// doing the same, so then it does nothing.
func (m *Manager) freshen(e *entry) {
	if !e.mu.TryLock() {
		return
	}
	if e.gone {
		e.mu.Unlock()
		return
	}
	err := m.keepFresh(context.Background(), e, m.cfg.Now(), touchRefreshTimeout)
	user := e.s.User
	e.mu.Unlock()
	if err != nil {
		m.sessions.deleteKey(e.key, false)
		m.logger.Info().Err(err).Str("user", user).Msg("Sign-in session ended while a shell was in use")
	}
}

// Sweep removes the sessions that ended without anyone using them since, so
// their tokens don't stay in memory or in the data directory. Run it now
// and then.
func (m *Manager) Sweep() int {
	now := m.cfg.Now()
	return m.sessions.sweep(func(e *entry) bool {
		if m.ended(e, now) != "" {
			return true
		}
		// Without a refresh token the session can't outlive its ID token.
		return m.cfg.Mode == ModeOIDC && e.s.RefreshToken == "" && !now.Before(e.s.TokenExpiry)
	})
}

// ended says why e's session is over, or "" when it isn't.
func (m *Manager) ended(e *entry, now time.Time) string {
	switch {
	case e.s.Mode != m.cfg.Mode:
		// KubeGlass restarted in another mode: an oidc session has no token
		// for token mode, and a token session no ID token for oidc.
		return "was made in another sign-in mode"
	case !now.Before(e.s.Expires):
		return "reached its lifetime"
	case now.Sub(e.s.LastSeen) >= m.cfg.IdleTimeout:
		return "was idle too long"
	}
	return ""
}

// checkCSRF refuses a request that changes something unless KubeGlass's
// own page sent it: the browser says it is same-origin (Sec-Fetch-Site, or
// an Origin that matches), and got is the session's CSRF token, want.
func (m *Manager) checkCSRF(r *http.Request, got, want string) error {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return nil
	}
	if err := m.cop.Check(r); err != nil {
		return fmt.Errorf("%w: %w", middleware.ErrCSRF, err)
	}
	if !equalSecret(got, want) {
		return fmt.Errorf("%w: missing or wrong CSRF token", middleware.ErrCSRF)
	}
	return nil
}

// sessionInfo is the body of GET /auth/session.
type sessionInfo struct {
	Mode     string `json:"mode"`
	Provider string `json:"provider,omitempty"`
	SignedIn bool   `json:"signedIn"`
	User     string `json:"user,omitempty"`
	// BrowserSignIn says whether KubeGlass signs people in itself. It is
	// false in oidc mode without a redirect URI, where only bearer tokens
	// work, so the sign-in page says sign-in isn't set up.
	BrowserSignIn bool `json:"browserSignIn"`
	// CSRFToken goes in the X-CSRF-Token header of requests that change
	// something.
	CSRFToken string `json:"csrfToken,omitempty"`
	// CookieConflict says the browser sent more than one session cookie,
	// which KubeGlass refuses (sessionID), so the sign-in page can say why
	// signing in doesn't stick.
	CookieConflict bool `json:"cookieConflict,omitempty"`
}

func (m *Manager) handleSession(w http.ResponseWriter, r *http.Request) {
	info := sessionInfo{Mode: m.cfg.Mode, BrowserSignIn: true}
	if m.cfg.Mode == ModeOIDC {
		info.Provider = m.cfg.ProviderName
	}
	if e, err := m.current(r); err == nil {
		info.SignedIn = true
		info.User = e.s.User
		info.CSRFToken = e.s.CSRF
		e.mu.Unlock()
	} else {
		info.CookieConflict = errors.Is(err, middleware.ErrCookieConflict)
	}
	w.Header().Set("Vary", "Cookie")
	writeJSON(w, http.StatusOK, info)
}

// ModeInfo answers GET /auth/session for the auth modes without sign-in
// sessions (local and impersonation), so the UI can tell it needn't show a
// sign-in page.
func ModeInfo(mode string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, sessionInfo{Mode: mode, SignedIn: true})
	}
}

// BearerOnlyInfo answers GET /auth/session in oidc mode when browser
// sign-in isn't set up and only bearer tokens work. A request with a valid
// bearer token (one a proxy in front adds, say) is signed in; for any other
// the sign-in page says that sign-in isn't set up.
func BearerOnlyInfo(v *auth.OIDCValidator) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		info := sessionInfo{Mode: ModeOIDC}
		if token, ok := bearerToken(r); ok && middleware.CheckBearerToken(token) == nil && v != nil {
			if claims, err := v.ValidateToken(r.Context(), token); err == nil {
				info.SignedIn, info.User = true, claims.Subject
			}
		}
		w.Header().Set("Vary", "Authorization")
		writeJSON(w, http.StatusOK, info)
	}
}

// detached returns a context for a call to the provider that must finish
// even when the browser goes away: a refresh token the provider rotated
// but KubeGlass never stored would end the session.
func detached(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
}

func guessProviderName(issuer string) string {
	u, err := url.Parse(issuer)
	if err != nil {
		return ""
	}
	host := strings.ToLower(u.Hostname())
	switch {
	case host == "accounts.google.com":
		return "Google"
	case host == "login.microsoftonline.com" || strings.HasSuffix(host, ".ciamlogin.com"):
		return "Microsoft"
	case strings.HasSuffix(host, ".okta.com") || strings.HasSuffix(host, ".oktapreview.com"):
		return "Okta"
	case strings.HasSuffix(host, ".auth0.com"):
		return "Auth0"
	case host == "gitlab.com":
		return "GitLab"
	case strings.Contains(u.Path, "/realms/"):
		return "Keycloak"
	case strings.Contains(host, "dex"):
		return "Dex"
	}
	return u.Hostname()
}

func containsFold(list []string, want string) bool {
	for _, s := range list {
		if strings.EqualFold(s, want) {
			return true
		}
	}
	return false
}
