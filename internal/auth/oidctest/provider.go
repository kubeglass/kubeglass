// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package oidctest is an OpenID Connect provider for tests. It serves
// discovery, a JWKS, the authorization code flow with PKCE (S256 only, as
// RFC 9700 asks), refresh tokens that rotate, and RP-initiated logout, all
// in memory, and checks requests the way a strict provider does: exact
// redirect URIs, one-time codes, client authentication and the code
// verifier.
package oidctest

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html/template"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"
)

// User is who the provider signs in.
type User struct {
	Subject           string
	Email             string
	EmailVerified     bool
	Name              string
	PreferredUsername string
	Groups            []string
}

// Provider is the fake provider. Set the exported fields before Start and
// don't change them afterward; use the Set methods to change behavior
// while it runs.
type Provider struct {
	// ClientID and ClientSecret identify the one client. An empty secret
	// makes it a public client, which authenticates with PKCE alone.
	ClientID     string
	ClientSecret string
	// RedirectURIs are the registered redirect URIs, matched exactly.
	RedirectURIs []string
	// PostLogoutRedirectURIs are where /logout may send the browser.
	PostLogoutRedirectURIs []string
	// Interactive makes /authorize show a page with "Sign in" and "Deny"
	// instead of approving at once, for trying the flow in a browser.
	Interactive bool
	// NoEndSession leaves end_session_endpoint out of discovery.
	NoEndSession bool

	// URL is the issuer, set by Start.
	URL string

	srv *httptest.Server
	key *rsa.PrivateKey
	kid string
	mux *http.ServeMux

	mu          sync.Mutex
	user        User
	idTokenTTL  time.Duration
	nonce       *string
	failRefresh bool
	codes       map[string]*grant
	refresh     map[string]*grant // active refresh tokens
	retired     map[string]string // used refresh tokens: token -> family
	revoked     map[string]bool   // families revoked after a replay
	tokenForms  []url.Values
}

type grant struct {
	redirectURI string
	challenge   string
	nonce       string
	scope       string
	family      string
	created     time.Time
	used        bool
}

// New returns a provider for client "kubeglass" that signs in jane.
func New() *Provider {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		panic(err)
	}
	return &Provider{
		ClientID: "kubeglass",
		key:      key,
		kid:      "test-key",
		user: User{
			Subject: "user-1234", Email: "jane@example.com", EmailVerified: true,
			Name: "Jane Doe", PreferredUsername: "jane", Groups: []string{"developers", "platform"},
		},
		idTokenTTL: time.Hour,
		codes:      map[string]*grant{},
		refresh:    map[string]*grant{},
		retired:    map[string]string{},
		revoked:    map[string]bool{},
	}
}

// Start serves the provider on a loopback port and sets URL.
func (p *Provider) Start() {
	p.srv = httptest.NewServer(p.handler())
	p.URL = p.srv.URL
}

// Close stops the provider.
func (p *Provider) Close() { p.srv.Close() }

// SetUser changes who the next sign-in and refresh are for.
func (p *Provider) SetUser(u User) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.user = u
}

// SetNonce makes ID tokens from the code exchange carry nonce instead of
// the one the client sent, like a token injected from another sign-in.
func (p *Provider) SetNonce(nonce string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.nonce = &nonce
}

// SetFailRefresh makes refresh requests fail with invalid_grant, as when the
// person was removed at the provider.
func (p *Provider) SetFailRefresh(fail bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.failRefresh = fail
}

// TokenRequests returns the form of each /token request, with the client
// secret replaced by "<secret>" when it came in the form.
func (p *Provider) TokenRequests() []url.Values {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.tokenForms)
}

// Sign signs claims as an ID token with the provider's key.
func (p *Provider) Sign(claims map[string]any) string {
	header, _ := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT", "kid": p.kid})
	payload, _ := json.Marshal(claims)
	input := b64(header) + "." + b64(payload)
	sum := sha256.Sum256([]byte(input))
	sig, err := rsa.SignPKCS1v15(rand.Reader, p.key, crypto.SHA256, sum[:])
	if err != nil {
		panic(err)
	}
	return input + "." + b64(sig)
}

// IDToken returns a valid ID token for the current user, with nonce.
func (p *Provider) IDToken(nonce string) string {
	p.mu.Lock()
	u, ttl := p.user, p.idTokenTTL
	p.mu.Unlock()
	return p.Sign(p.idClaims(u, ttl, nonce))
}

func (p *Provider) idClaims(u User, ttl time.Duration, nonce string) map[string]any {
	now := time.Now()
	claims := map[string]any{
		"iss": p.URL, "sub": u.Subject, "aud": p.ClientID,
		"iat": now.Unix(), "exp": now.Add(ttl).Unix(),
		"email": u.Email, "email_verified": u.EmailVerified,
		"name": u.Name, "preferred_username": u.PreferredUsername, "groups": u.Groups,
	}
	if nonce != "" {
		claims["nonce"] = nonce
	}
	return claims
}

func (p *Provider) handler() http.Handler {
	p.mux = http.NewServeMux()
	p.mux.HandleFunc("GET /.well-known/openid-configuration", p.discovery)
	p.mux.HandleFunc("GET /keys", p.keys)
	p.mux.HandleFunc("GET /authorize", p.authorize)
	p.mux.HandleFunc("POST /authorize", p.authorize)
	p.mux.HandleFunc("POST /token", p.token)
	p.mux.HandleFunc("/logout", p.logout)
	return p.mux
}

func (p *Provider) discovery(w http.ResponseWriter, _ *http.Request) {
	doc := map[string]any{
		"issuer":                                         p.URL,
		"authorization_endpoint":                         p.URL + "/authorize",
		"token_endpoint":                                 p.URL + "/token",
		"jwks_uri":                                       p.URL + "/keys",
		"response_types_supported":                       []string{"code"},
		"subject_types_supported":                        []string{"public"},
		"id_token_signing_alg_values_supported":          []string{"RS256"},
		"code_challenge_methods_supported":               []string{"S256"},
		"token_endpoint_auth_methods_supported":          []string{"client_secret_basic", "client_secret_post", "none"},
		"scopes_supported":                               []string{"openid", "profile", "email", "groups", "offline_access"},
		"authorization_response_iss_parameter_supported": true,
	}
	if !p.NoEndSession {
		doc["end_session_endpoint"] = p.URL + "/logout"
	}
	writeJSON(w, http.StatusOK, doc)
}

func (p *Provider) keys(w http.ResponseWriter, _ *http.Request) {
	pub := p.key.PublicKey
	writeJSON(w, http.StatusOK, map[string]any{"keys": []map[string]string{{
		"kty": "RSA", "kid": p.kid, "use": "sig", "alg": "RS256",
		"n": b64(pub.N.Bytes()), "e": b64(big.NewInt(int64(pub.E)).Bytes()),
	}}})
}

var signInPage = template.Must(template.New("signin").Parse(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Test identity provider</title>
<style>body{font-family:system-ui;max-width:28rem;margin:4rem auto;padding:0 1rem}button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}</style>
</head><body><h1>Test identity provider</h1><p>Sign in to <b>{{.Client}}</b> as <b>{{.User}}</b>?</p>
<form method="post" action="/authorize">{{range $k, $v := .Params}}<input type="hidden" name="{{$k}}" value="{{index $v 0}}">{{end}}
<button name="decision" value="approve">Sign in</button><button name="decision" value="deny">Deny</button></form></body></html>`))

func (p *Provider) authorize(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseForm(); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	q := r.Form

	// Without a known client and an exact redirect URI the provider must
	// not redirect anywhere (RFC 6749 4.1.2.1).
	if q.Get("client_id") != p.ClientID {
		http.Error(w, "unknown client_id", http.StatusBadRequest)
		return
	}
	redirectURI := q.Get("redirect_uri")
	if !slices.Contains(p.RedirectURIs, redirectURI) {
		http.Error(w, "redirect_uri is not registered", http.StatusBadRequest)
		return
	}
	state := q.Get("state")
	fail := func(code, desc string) {
		v := url.Values{"error": {code}, "error_description": {desc}, "iss": {p.URL}}
		if state != "" {
			v.Set("state", state)
		}
		http.Redirect(w, r, redirectURI+"?"+v.Encode(), http.StatusFound) //nolint:gosec // G710: a registered redirect URI, checked above
	}
	switch {
	case q.Get("response_type") != "code":
		fail("unsupported_response_type", "only code is supported")
		return
	case !slices.Contains(strings.Fields(q.Get("scope")), "openid"):
		fail("invalid_scope", "openid is required")
		return
	case q.Get("code_challenge") == "" || q.Get("code_challenge_method") != "S256":
		fail("invalid_request", "PKCE with S256 is required")
		return
	}

	if p.Interactive && r.Method == http.MethodGet {
		p.mu.Lock()
		u := p.user
		p.mu.Unlock()
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		params := cloneValues(q)
		_ = signInPage.Execute(w, map[string]any{"Client": p.ClientID, "User": u.Email, "Params": params})
		return
	}
	if q.Get("decision") == "deny" {
		fail("access_denied", "the user declined")
		return
	}

	code := random()
	p.mu.Lock()
	p.codes[code] = &grant{
		redirectURI: redirectURI, challenge: q.Get("code_challenge"), nonce: q.Get("nonce"),
		scope: q.Get("scope"), family: random(), created: time.Now(),
	}
	p.mu.Unlock()
	v := url.Values{"code": {code}, "state": {state}, "iss": {p.URL}}
	http.Redirect(w, r, redirectURI+"?"+v.Encode(), http.StatusFound) //nolint:gosec // G710: a registered redirect URI, checked above
}

func (p *Provider) token(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseForm(); err != nil {
		tokenError(w, http.StatusBadRequest, "invalid_request")
		return
	}
	form := cloneValues(r.PostForm)
	if form.Has("client_secret") {
		form.Set("client_secret", "<secret>")
	}
	p.mu.Lock()
	p.tokenForms = append(p.tokenForms, form)
	p.mu.Unlock()

	if !p.clientAuthenticated(r) {
		w.Header().Set("WWW-Authenticate", `Basic realm="token"`)
		tokenError(w, http.StatusUnauthorized, "invalid_client")
		return
	}

	switch r.PostForm.Get("grant_type") {
	case "authorization_code":
		p.codeGrant(w, r)
	case "refresh_token":
		p.refreshGrant(w, r)
	default:
		tokenError(w, http.StatusBadRequest, "unsupported_grant_type")
	}
}

// clientAuthenticated checks client_secret_basic, client_secret_post, or
// none for a public client. Basic credentials are form-encoded before
// base64 (RFC 6749 2.3.1).
func (p *Provider) clientAuthenticated(r *http.Request) bool {
	if user, pass, ok := r.BasicAuth(); ok {
		id, err1 := url.QueryUnescape(user)
		secret, err2 := url.QueryUnescape(pass)
		if r.PostForm.Has("client_secret") {
			return false // one method per request
		}
		return err1 == nil && err2 == nil && p.ClientSecret != "" &&
			id == p.ClientID && subtle.ConstantTimeCompare([]byte(secret), []byte(p.ClientSecret)) == 1
	}
	if r.PostForm.Get("client_id") != p.ClientID {
		return false
	}
	if p.ClientSecret == "" {
		return !r.PostForm.Has("client_secret")
	}
	return subtle.ConstantTimeCompare([]byte(r.PostForm.Get("client_secret")), []byte(p.ClientSecret)) == 1
}

func (p *Provider) codeGrant(w http.ResponseWriter, r *http.Request) {
	code := r.PostForm.Get("code")
	p.mu.Lock()
	defer p.mu.Unlock()
	g, ok := p.codes[code]
	if !ok || time.Since(g.created) > time.Minute {
		tokenErrorLocked(w, "invalid_grant")
		return
	}
	if g.used {
		// A code used twice: revoke what the first use issued (RFC 6749 4.1.2).
		p.revoked[g.family] = true
		tokenErrorLocked(w, "invalid_grant")
		return
	}
	g.used = true
	if r.PostForm.Get("redirect_uri") != g.redirectURI {
		tokenErrorLocked(w, "invalid_grant")
		return
	}
	verifier := r.PostForm.Get("code_verifier")
	sum := sha256.Sum256([]byte(verifier))
	if len(verifier) < 43 || len(verifier) > 128 || subtle.ConstantTimeCompare([]byte(b64(sum[:])), []byte(g.challenge)) != 1 {
		tokenErrorLocked(w, "invalid_grant")
		return
	}
	nonce := g.nonce
	if p.nonce != nil {
		nonce = *p.nonce
	}
	p.issueLocked(w, g, nonce)
}

func (p *Provider) refreshGrant(w http.ResponseWriter, r *http.Request) {
	token := r.PostForm.Get("refresh_token")
	p.mu.Lock()
	defer p.mu.Unlock()
	if family, used := p.retired[token]; used {
		// A rotated refresh token came back: someone has a copy.
		p.revoked[family] = true
		tokenErrorLocked(w, "invalid_grant")
		return
	}
	g, ok := p.refresh[token]
	if !ok || p.failRefresh || p.revoked[g.family] {
		tokenErrorLocked(w, "invalid_grant")
		return
	}
	delete(p.refresh, token)
	p.retired[token] = g.family
	p.issueLocked(w, g, "")
}

func (p *Provider) issueLocked(w http.ResponseWriter, g *grant, nonce string) {
	resp := map[string]any{
		"access_token": random(),
		"token_type":   "Bearer",
		"expires_in":   int(p.idTokenTTL.Seconds()),
		"id_token":     p.Sign(p.idClaims(p.user, p.idTokenTTL, nonce)),
		"scope":        g.scope,
	}
	if slices.Contains(strings.Fields(g.scope), "offline_access") {
		rt := random()
		p.refresh[rt] = g
		resp["refresh_token"] = rt
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, resp)
}

func (p *Provider) logout(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseForm(); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if to := r.Form.Get("post_logout_redirect_uri"); to != "" && slices.Contains(p.PostLogoutRedirectURIs, to) {
		http.Redirect(w, r, to, http.StatusFound) //nolint:gosec // G710: a registered post-logout URI
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_, _ = fmt.Fprintln(w, "You are signed out of the test identity provider.")
}

func tokenError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

func tokenErrorLocked(w http.ResponseWriter, code string) {
	tokenError(w, http.StatusBadRequest, code)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func cloneValues(v url.Values) url.Values {
	out := url.Values{}
	for k, vs := range v {
		if k == "decision" {
			continue
		}
		out[k] = slices.Clone(vs)
	}
	return out
}

func random() string {
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	return b64(b)
}

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }
