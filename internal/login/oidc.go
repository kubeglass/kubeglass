// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package login

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/kubeglass/kubeglass/internal/auth"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

// Error codes the sign-in page explains (see web/src/lib/auth.ts).
const (
	errState    = "state"    // the sign-in expired, was started elsewhere, or was already used
	errDenied   = "denied"   // the person or the provider declined
	errProvider = "provider" // the provider answered with an error
	errExchange = "exchange" // the code couldn't be exchanged for tokens
	errToken    = "token"    // the ID token failed a check
	errInternal = "internal" // KubeGlass couldn't save the session
)

// handleLogin starts a sign-in: it remembers a new state, nonce and PKCE
// code verifier on the server, ties them to this browser with a login
// cookie, and sends the browser to the provider.
func (m *Manager) handleLogin(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	now := m.cfg.Now()
	next := SafeNext(r.URL.Query().Get("next"))
	state := randomString(32)
	browser := randomString(32)
	pl := &pendingLogin{
		verifier: randomString(32), // 43 characters, as RFC 7636 asks at least
		nonce:    randomString(32),
		next:     next,
		browser:  sha256.Sum256([]byte(browser)),
		created:  now,
	}
	m.pending.add(state, pl, now)
	m.setCookie(w, r, loginCookie, browser, pendingLoginTTL)

	challenge := sha256.Sum256([]byte(pl.verifier))
	authURL, err := url.Parse(m.endpoints.AuthorizationEndpoint)
	if err != nil {
		m.logger.Error().Err(err).Msg("The provider's authorization endpoint is not a URL")
		http.Redirect(w, r, signInURL(errProvider, next), http.StatusSeeOther)
		return
	}
	q := authURL.Query()
	q.Set("response_type", "code")
	q.Set("client_id", m.cfg.ClientID)
	q.Set("redirect_uri", m.cfg.RedirectURL)
	q.Set("scope", strings.Join(m.cfg.Scopes, " "))
	q.Set("state", state)
	q.Set("nonce", pl.nonce)
	q.Set("code_challenge", base64.RawURLEncoding.EncodeToString(challenge[:]))
	q.Set("code_challenge_method", "S256")
	authURL.RawQuery = q.Encode()
	http.Redirect(w, r, authURL.String(), http.StatusFound)
}

// handleCallback finishes a sign-in: the provider sends the browser here
// with a code (or an error) and the state from handleLogin.
func (m *Manager) handleCallback(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	q := r.URL.Query()
	// The state works once, whatever happens next.
	pl := m.pending.take(q.Get("state"))
	m.clearCookie(w, r, loginCookie)
	fail := func(code, next string, err error) {
		m.logger.Warn().Err(err).Str("reason", code).Msg("Sign-in failed")
		http.Redirect(w, r, signInURL(code, next), http.StatusSeeOther)
	}
	if pl == nil {
		fail(errState, "", errors.New("unknown, used or expired state"))
		return
	}
	if c, err := r.Cookie(m.cookieName(r, loginCookie)); err != nil {
		fail(errState, pl.next, errors.New("the browser has no login cookie"))
		return
	} else if got := sha256.Sum256([]byte(c.Value)); subtle.ConstantTimeCompare(got[:], pl.browser[:]) != 1 {
		fail(errState, pl.next, errors.New("the sign-in was started in another browser"))
		return
	}
	if m.cfg.Now().Sub(pl.created) > pendingLoginTTL {
		fail(errState, pl.next, errors.New("the sign-in took longer than 10 minutes"))
		return
	}
	// RFC 9207: the response names the provider that sent it, which
	// defeats mix-up attacks; when the provider says it does this, the
	// parameter must be there.
	if iss, ok := q["iss"]; ok || m.endpoints.ResponseIssParameter {
		if !ok || len(iss) != 1 || iss[0] != m.cfg.Validator.Issuer() {
			fail(errProvider, pl.next, fmt.Errorf("the response came from issuer %q", q.Get("iss")))
			return
		}
	}
	if code := q.Get("error"); code != "" {
		reason := errProvider
		if code == "access_denied" {
			reason = errDenied
		}
		fail(reason, pl.next, fmt.Errorf("the provider answered %s: %.200s", code, q.Get("error_description")))
		return
	}
	code := q.Get("code")
	if code == "" {
		fail(errProvider, pl.next, errors.New("the response has no code"))
		return
	}

	ctx, cancel := detached(r.Context())
	defer cancel()
	tok, err := m.tokenRequest(ctx, url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {m.cfg.RedirectURL},
		"code_verifier": {pl.verifier},
	})
	if err != nil {
		fail(errExchange, pl.next, err)
		return
	}
	if tok.IDToken == "" {
		fail(errToken, pl.next, errors.New("the token response has no ID token; is openid among the scopes?"))
		return
	}
	claims, err := m.cfg.Validator.ValidateIDToken(ctx, tok.IDToken, auth.IDTokenRules{ClientID: m.cfg.ClientID, Nonce: pl.nonce})
	if err != nil {
		fail(errToken, pl.next, err)
		return
	}
	sub, _ := claims.Raw["sub"].(string)
	if sub == "" {
		fail(errToken, pl.next, errors.New("the ID token has no sub"))
		return
	}

	now := m.cfg.Now()
	s := session{
		Mode: ModeOIDC, User: claims.Subject, Groups: claims.Groups,
		CSRF: randomString(32), Created: now, LastSeen: now, Expires: now.Add(m.cfg.Lifetime),
		Subject: sub, Nonce: pl.nonce, IDToken: tok.IDToken, RefreshToken: tok.RefreshToken,
		TokenIssued: now, TokenExpiry: claims.ExpiresAt,
	}
	// A new session ID at every sign-in (no session fixation), and the
	// session this browser had before ends.
	if old, err := m.sessionID(r); err == nil {
		m.sessions.delete(old, false)
	}
	id, err := m.sessions.create(s)
	if err != nil {
		fail(errInternal, pl.next, err)
		return
	}
	m.setCookie(w, r, sessionCookie, id, m.cfg.Lifetime)
	m.logger.Info().
		Str("user", s.User).
		Strs("groups", s.Groups).
		Bool("refresh_token", s.RefreshToken != "").
		Time("token_expiry", s.TokenExpiry).
		Msg("Signed in")
	http.Redirect(w, r, pl.next, http.StatusSeeOther)
}

// endPresentedSessions ends every session that a session cookie of r
// names, for a sign-out that brought more than one, and returns the ID
// token for signing out at the provider when exactly one of those sessions
// had one. With two, the provider sign-out is skipped: it could sign the
// browser out of another person's account there.
func (m *Manager) endPresentedSessions(r *http.Request) string {
	var idTokens []string
	for _, c := range r.CookiesNamed(m.cookieName(r, sessionCookie)) {
		e, _ := m.sessions.get(c.Value)
		if e == nil {
			continue
		}
		e.mu.Lock()
		user, idToken := e.s.User, e.s.IDToken
		e.mu.Unlock()
		m.sessions.delete(c.Value, true)
		m.logger.Info().Str("user", user).Msg("Signed out; the request had more than one session cookie")
		if idToken != "" {
			idTokens = append(idTokens, idToken)
		}
	}
	if len(idTokens) == 1 {
		return idTokens[0]
	}
	return ""
}

// tokenResponse is the provider's token endpoint response (RFC 6749 5.1).
type tokenResponse struct {
	AccessToken      string      `json:"access_token"`
	TokenType        string      `json:"token_type"`
	ExpiresIn        json.Number `json:"expires_in"`
	RefreshToken     string      `json:"refresh_token"`
	IDToken          string      `json:"id_token"`
	Error            string      `json:"error"`
	ErrorDescription string      `json:"error_description"`
}

// tokenError is an error response from the token endpoint.
type tokenError struct {
	status      int
	code        string
	description string
}

func (e *tokenError) Error() string {
	if e.code == "" {
		return fmt.Sprintf("token endpoint answered HTTP %d", e.status)
	}
	return fmt.Sprintf("token endpoint answered HTTP %d %s: %.200s", e.status, e.code, e.description)
}

// isInvalidGrant reports whether the provider no longer honors the refresh
// token.
func isInvalidGrant(err error) bool {
	var te *tokenError
	return errors.As(err, &te) && te.code == "invalid_grant"
}

// tokenRequest posts form to the token endpoint, authenticating the client
// with its secret when it has one (client_secret_basic unless the provider
// supports only client_secret_post).
func (m *Manager) tokenRequest(ctx context.Context, form url.Values) (*tokenResponse, error) {
	basic := false
	switch {
	case m.cfg.ClientSecret == "":
		form.Set("client_id", m.cfg.ClientID)
	case len(m.endpoints.TokenEndpointAuthMethods) == 0 || containsFold(m.endpoints.TokenEndpointAuthMethods, "client_secret_basic"):
		basic = true
	default:
		form.Set("client_id", m.cfg.ClientID)
		form.Set("client_secret", m.cfg.ClientSecret)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.endpoints.TokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, fmt.Errorf("token request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	if basic {
		// RFC 6749 2.3.1: form-encode the ID and secret before base64.
		req.SetBasicAuth(url.QueryEscape(m.cfg.ClientID), url.QueryEscape(m.cfg.ClientSecret))
	}
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("token request: %w", err)
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		_ = resp.Body.Close()
	}()
	var tok tokenResponse
	decodeErr := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&tok)
	if resp.StatusCode != http.StatusOK {
		return nil, &tokenError{status: resp.StatusCode, code: tok.Error, description: tok.ErrorDescription}
	}
	if decodeErr != nil {
		return nil, fmt.Errorf("token response: %w", decodeErr)
	}
	if !strings.EqualFold(tok.TokenType, "bearer") {
		return nil, fmt.Errorf("token response: token_type %q, want Bearer", tok.TokenType)
	}
	return &tok, nil
}

// refreshTimeout bounds a token refresh a request waits for.
const refreshTimeout = 15 * time.Second

// refreshMargin is how long before its ID token expires a session gets
// new tokens: a quarter of the token's life, from 30 seconds to 5 minutes.
func refreshMargin(s *session) time.Duration {
	life := s.TokenExpiry.Sub(s.TokenIssued)
	return min(max(life/4, 30*time.Second), 5*time.Minute)
}

// keepFresh refreshes e's tokens shortly before its ID token expires. A
// session ends when the provider refuses the refresh token, or when the ID
// token expires without one. If the provider can't be reached, the session
// keeps working until the ID token expires and the refresh is retried.
// A refresh takes at most timeout. The caller holds e.mu.
func (m *Manager) keepFresh(ctx context.Context, e *entry, now time.Time, timeout time.Duration) error {
	if now.Before(e.s.TokenExpiry.Add(-refreshMargin(&e.s))) {
		return nil
	}
	if e.s.RefreshToken != "" && !now.Before(e.retryRefresh) {
		err := m.refresh(ctx, e, now, timeout)
		switch {
		case err == nil:
			return nil
		case isInvalidGrant(err) || errors.Is(err, errIdentityChanged):
			m.logger.Info().Err(err).Str("user", e.s.User).Msg("Sign-in session ended: the provider refused to refresh it")
			return fmt.Errorf("%w: %w", middleware.ErrSignInRequired, err)
		default:
			e.retryRefresh = now.Add(30 * time.Second)
			m.logger.Warn().Err(err).Str("user", e.s.User).Msg("Could not refresh a sign-in session; trying again in 30 s")
		}
	}
	if !now.Before(e.s.TokenExpiry) {
		m.logger.Info().Str("user", e.s.User).Bool("refresh_token", e.s.RefreshToken != "").Msg("Sign-in session ended: its ID token expired")
		return fmt.Errorf("%w: the ID token expired", middleware.ErrSignInRequired)
	}
	return nil
}

var errIdentityChanged = errors.New("the refreshed ID token is for someone else")

// refresh gets new tokens with e's refresh token and checks the new ID
// token as OpenID Connect Core 12.2 asks: same issuer, sub and client, and
// the original nonce if it has one, within timeout, also when ctx's
// request is gone. The caller holds e.mu.
func (m *Manager) refresh(ctx context.Context, e *entry, now time.Time, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), timeout)
	defer cancel()
	tok, err := m.tokenRequest(ctx, url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {e.s.RefreshToken},
	})
	if err != nil {
		return err
	}
	if tok.IDToken != "" {
		claims, err := m.cfg.Validator.ValidateIDToken(ctx, tok.IDToken, auth.IDTokenRules{ClientID: m.cfg.ClientID})
		if err != nil {
			return fmt.Errorf("%w: %w", errIdentityChanged, err)
		}
		if sub, _ := claims.Raw["sub"].(string); sub != e.s.Subject {
			return errIdentityChanged
		}
		if nonce, ok := claims.Raw["nonce"].(string); ok && nonce != e.s.Nonce {
			return fmt.Errorf("%w: nonce changed", errIdentityChanged)
		}
		e.s.User, e.s.Groups = claims.Subject, claims.Groups
		e.s.IDToken = tok.IDToken
		e.s.TokenExpiry = claims.ExpiresAt
	} else {
		// No new ID token (allowed for refreshes): the provider still
		// honors the sign-in, for as long as the new access token lasts.
		seconds, _ := tok.ExpiresIn.Int64()
		if seconds <= 0 {
			seconds = 300
		}
		e.s.TokenExpiry = now.Add(time.Duration(seconds) * time.Second)
	}
	e.s.TokenIssued = now
	if tok.RefreshToken != "" {
		e.s.RefreshToken = tok.RefreshToken // rotated
	}
	if err := m.sessions.save(e); err != nil {
		m.logger.Error().Err(err).Msg("Failed to save a refreshed sign-in session")
	}
	m.logger.Debug().Str("user", e.s.User).Time("token_expiry", e.s.TokenExpiry).Msg("Refreshed a sign-in session")
	return nil
}

// handleLogout ends the browser's session. The sign-in page's form posts
// here with the session's CSRF token. When the provider supports
// RP-initiated logout, the answer is a page that posts on to it, so the
// person is signed out there too; otherwise it goes to the sign-in page.
func (m *Manager) handleLogout(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	r.Body = http.MaxBytesReader(w, r.Body, 4<<10)
	got := r.Header.Get(csrfHeader)
	if got == "" {
		got = r.PostFormValue(csrfField)
	}

	var idToken string
	sid, err := m.sessionID(r)
	if errors.Is(err, middleware.ErrCookieConflict) {
		// Several session cookies: none of their sessions could tell the
		// page its CSRF token, so the browser's own word that the request
		// came from this site has to do. Signing out ends every session the
		// cookies name, which only ever signs people out.
		if err := m.cop.Check(r); err != nil {
			m.logger.Warn().Err(err).Msg("Refused a sign-out that failed the CSRF checks")
			writeError(w, http.StatusForbidden, "csrf_failed", "This sign-out didn't come from a KubeGlass page.")
			return
		}
		idToken = m.endPresentedSessions(r)
	} else if err == nil {
		e, _ := m.sessions.get(sid)
		if e != nil {
			e.mu.Lock()
			err := m.checkCSRF(r, got, e.s.CSRF)
			user := e.s.User
			idToken = e.s.IDToken
			e.mu.Unlock()
			if err != nil {
				m.logger.Warn().Err(err).Msg("Refused a sign-out that failed the CSRF checks")
				writeError(w, http.StatusForbidden, "csrf_failed", "This sign-out didn't come from a KubeGlass page.")
				return
			}
			m.sessions.delete(sid, true)
			m.logger.Info().Str("user", user).Msg("Signed out")
		}
	}
	m.clearCookie(w, r, sessionCookie)

	if m.cfg.Mode != ModeOIDC || m.endpoints.EndSessionEndpoint == "" || idToken == "" {
		http.Redirect(w, r, signInPath, http.StatusSeeOther)
		return
	}
	nonce := randomString(16)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; base-uri 'none'; frame-ancestors 'none'")
	_ = endSessionPage.Execute(w, endSessionData{
		Action:                m.endpoints.EndSessionEndpoint,
		ClientID:              m.cfg.ClientID,
		IDTokenHint:           idToken,
		PostLogoutRedirectURI: m.publicOrigin + m.cfg.BasePath + signInPath,
		Provider:              m.cfg.ProviderName,
		Nonce:                 nonce,
	})
}
