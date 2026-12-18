// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package login

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/auth"
	"github.com/kubeglass/kubeglass/internal/auth/oidctest"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/store"
)

// clock is a settable time source for sessions.
type clock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *clock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

// harness is KubeGlass's sign-in in front of a protected API, signed in to
// by a browser (a client with a cookie jar that follows no redirects by
// itself) against the fake provider.
type harness struct {
	t      *testing.T
	idp    *oidctest.Provider
	m      *Manager
	app    *httptest.Server
	client *http.Client
	clock  *clock
	store  *store.Store
	key    []byte
	base   string // the base path the app is served under
}

type harnessOptions struct {
	clientSecret string
	noEndSession bool
	scopes       []string
	dataDir      string
	key          []byte
	basePath     string
}

func newHarness(t *testing.T, opts harnessOptions) *harness {
	t.Helper()
	h := &harness{t: t, clock: &clock{now: time.Now()}, base: opts.basePath}

	var handler http.Handler
	h.app = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { handler.ServeHTTP(w, r) }))
	appURL := "http://" + h.app.Listener.Addr().String() + opts.basePath

	h.idp = oidctest.New()
	h.idp.ClientSecret = opts.clientSecret
	h.idp.RedirectURIs = []string{appURL + "/auth/callback"}
	h.idp.PostLogoutRedirectURIs = []string{appURL + "/sign-in"}
	h.idp.NoEndSession = opts.noEndSession
	h.idp.Start()
	t.Cleanup(h.idp.Close)

	validator, err := auth.NewOIDCValidator(context.Background(), auth.OIDCConfig{
		IssuerURL: h.idp.URL, Audience: "kubeglass", UserClaim: "email", GroupsPrefix: "oidc:",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(validator.Close)

	dataDir := opts.dataDir
	if dataDir == "" {
		dataDir = t.TempDir()
	}
	h.store, err = store.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = h.store.Close() })
	h.key = opts.key
	if h.key == nil {
		h.key, err = LoadKey("", dataDir)
		if err != nil {
			t.Fatal(err)
		}
	}
	scopes := opts.scopes
	if scopes == nil {
		scopes = []string{"openid", "email", "profile", "offline_access"}
	}
	h.m, err = New(Config{
		Mode: ModeOIDC, Validator: validator, ClientID: "kubeglass", ClientSecret: opts.clientSecret,
		Scopes: scopes, RedirectURL: appURL + "/auth/callback",
		IdleTimeout: 4 * time.Hour, Lifetime: 24 * time.Hour,
		Store: h.store, Key: h.key, Now: h.clock.Now, BasePath: opts.basePath,
	})
	if err != nil {
		t.Fatal(err)
	}
	handler = middleware.BasePath(opts.basePath, middleware.RootPaths{})(appHandler(h.m, validator))
	h.app.Start()
	t.Cleanup(h.app.Close)

	jar, _ := cookiejar.New(nil)
	h.client = &http.Client{Jar: jar, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return h
}

// appHandler is KubeGlass in miniature: the /auth/ routes and an API behind
// the auth middleware that says who the request is for.
func appHandler(m *Manager, validator *auth.OIDCValidator) http.Handler {
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	api := http.NewServeMux()
	api.HandleFunc("GET /api/me", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"user": middleware.GetUserID(r.Context()), "groups": middleware.GetUserGroups(r.Context())})
	})
	api.HandleFunc("POST /api/change", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mode := m.cfg.Mode
	mux.Handle("/api/", middleware.AuthMiddleware(context.Background(), middleware.AuthConfig{
		AuthMode: mode, Validator: validator, Sessions: m,
	})(api))
	return middleware.RequestLogger(mux)
}

func (h *harness) url(path string) string { return h.app.URL + h.base + path }

func (h *harness) do(method, rawURL string, body io.Reader, header map[string]string) *http.Response {
	h.t.Helper()
	req, err := http.NewRequest(method, rawURL, body)
	if err != nil {
		h.t.Fatal(err)
	}
	for k, v := range header {
		req.Header.Set(k, v)
	}
	resp, err := h.client.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	h.t.Cleanup(func() { _ = resp.Body.Close() })
	return resp
}

func (h *harness) get(rawURL string) *http.Response { return h.do(http.MethodGet, rawURL, nil, nil) }

// startLogin opens /auth/login and returns the provider URL it redirects to.
func (h *harness) startLogin(next string) *url.URL {
	h.t.Helper()
	resp := h.get(h.url("/auth/login?next=" + url.QueryEscape(next)))
	if resp.StatusCode != http.StatusFound {
		h.t.Fatalf("/auth/login: HTTP %d", resp.StatusCode)
	}
	loc, err := url.Parse(resp.Header.Get("Location"))
	if err != nil {
		h.t.Fatal(err)
	}
	return loc
}

// authorize follows the provider's /authorize and returns the callback URL
// it sends the browser to.
func (h *harness) authorize(authURL *url.URL) *url.URL {
	h.t.Helper()
	resp := h.get(authURL.String())
	if resp.StatusCode != http.StatusFound {
		b, _ := io.ReadAll(resp.Body)
		h.t.Fatalf("provider /authorize: HTTP %d %s", resp.StatusCode, b)
	}
	loc, _ := url.Parse(resp.Header.Get("Location"))
	return loc
}

// signIn signs in and returns the callback's response.
func (h *harness) signIn(next string) *http.Response {
	h.t.Helper()
	return h.get(h.authorize(h.startLogin(next)).String())
}

func (h *harness) me() (int, map[string]any) {
	h.t.Helper()
	resp := h.get(h.url("/api/me"))
	var body map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&body)
	return resp.StatusCode, body
}

func (h *harness) session() sessionInfo {
	h.t.Helper()
	var info sessionInfo
	if err := json.NewDecoder(h.get(h.url("/auth/session")).Body).Decode(&info); err != nil {
		h.t.Fatal(err)
	}
	return info
}

func (h *harness) cookie(name string) *http.Cookie {
	u, _ := url.Parse(h.url("/"))
	for _, c := range h.client.Jar.Cookies(u) {
		if c.Name == name {
			return c
		}
	}
	return nil
}

func setCookieNamed(resp *http.Response, name string) *http.Cookie {
	for _, c := range resp.Cookies() {
		if c.Name == name {
			return c
		}
	}
	return nil
}

func expectSignInError(t *testing.T, resp *http.Response, code string) {
	t.Helper()
	if resp.StatusCode != http.StatusSeeOther {
		t.Fatalf("HTTP %d, want 303 to the sign-in page", resp.StatusCode)
	}
	loc, _ := url.Parse(resp.Header.Get("Location"))
	if loc.Path != "/sign-in" || loc.Query().Get("error") != code {
		t.Fatalf("redirected to %s, want /sign-in with error=%s", loc, code)
	}
	if c := setCookieNamed(resp, sessionCookie); c != nil && c.MaxAge >= 0 {
		t.Fatalf("a failed sign-in set a session cookie")
	}
}

func TestSignIn_AuthorizationCodeFlowWithPKCE(t *testing.T) {
	h := newHarness(t, harnessOptions{clientSecret: "s3cret/with+chars"})

	resp := h.get(h.url("/auth/login?next=" + url.QueryEscape("/resources/pods/default?view=table")))
	if resp.StatusCode != http.StatusFound {
		t.Fatalf("/auth/login: HTTP %d", resp.StatusCode)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("/auth/login Cache-Control = %q, want no-store", got)
	}
	lc := setCookieNamed(resp, loginCookie)
	if lc == nil || !lc.HttpOnly || lc.SameSite != http.SameSiteLaxMode || lc.Path != "/" || lc.MaxAge != 600 || lc.Secure {
		t.Fatalf("login cookie = %+v, want httpOnly, SameSite=Lax, Path=/, 10 minutes, not Secure on http", lc)
	}

	authURL, _ := url.Parse(resp.Header.Get("Location"))
	q := authURL.Query()
	if !strings.HasPrefix(authURL.String(), h.idp.URL+"/authorize?") {
		t.Fatalf("redirected to %s, want the provider", authURL)
	}
	for k, want := range map[string]string{
		"response_type": "code", "client_id": "kubeglass", "redirect_uri": h.url("/auth/callback"),
		"scope": "openid email profile offline_access", "code_challenge_method": "S256",
	} {
		if q.Get(k) != want {
			t.Errorf("authorize %s = %q, want %q", k, q.Get(k), want)
		}
	}
	for _, k := range []string{"state", "nonce", "code_challenge"} {
		if len(q.Get(k)) < 43 {
			t.Errorf("authorize %s = %q, want at least 256 bits", k, q.Get(k))
		}
	}
	if q.Get("state") == q.Get("nonce") {
		t.Error("state and nonce must differ")
	}

	callback := h.authorize(authURL)
	resp = h.get(callback.String())
	if resp.StatusCode != http.StatusSeeOther || resp.Header.Get("Location") != "/resources/pods/default?view=table" {
		t.Fatalf("callback: HTTP %d to %q, want 303 back to the page", resp.StatusCode, resp.Header.Get("Location"))
	}
	sc := setCookieNamed(resp, sessionCookie)
	if sc == nil || !sc.HttpOnly || sc.SameSite != http.SameSiteLaxMode || sc.Path != "/" || sc.Secure || sc.MaxAge != int((24*time.Hour).Seconds()) {
		t.Fatalf("session cookie = %+v, want httpOnly, SameSite=Lax, Path=/, the session lifetime", sc)
	}
	if len(sc.Value) < 43 {
		t.Errorf("session ID %q is shorter than 256 bits", sc.Value)
	}
	if c := setCookieNamed(resp, loginCookie); c == nil || c.MaxAge >= 0 {
		t.Error("the callback must clear the login cookie")
	}

	// The token request proved possession of the verifier and authenticated
	// the client with HTTP Basic, the secret form-encoded.
	reqs := h.idp.TokenRequests()
	if len(reqs) != 1 {
		t.Fatalf("token requests = %d, want 1", len(reqs))
	}
	form := reqs[0]
	sum := sha256.Sum256([]byte(form.Get("code_verifier")))
	if base64.RawURLEncoding.EncodeToString(sum[:]) != q.Get("code_challenge") {
		t.Error("the code_verifier doesn't match the code_challenge")
	}
	if form.Get("redirect_uri") != h.url("/auth/callback") || form.Get("grant_type") != "authorization_code" || form.Has("client_secret") {
		t.Errorf("token form = %v", form)
	}

	status, me := h.me()
	if status != http.StatusOK || me["user"] != "jane@example.com" {
		t.Fatalf("/api/me = %d %v", status, me)
	}
	if groups, _ := me["groups"].([]any); len(groups) != 2 || groups[0] != "oidc:developers" {
		t.Errorf("groups = %v, want the provider's groups with the prefix", me["groups"])
	}
	info := h.session()
	if !info.SignedIn || info.User != "jane@example.com" || len(info.CSRFToken) < 43 || info.Mode != "oidc" {
		t.Errorf("/auth/session = %+v", info)
	}
}

func TestSignIn_PublicClient(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	if resp := h.signIn("/"); resp.StatusCode != http.StatusSeeOther || resp.Header.Get("Location") != "/" {
		t.Fatalf("callback: HTTP %d to %s", resp.StatusCode, resp.Header.Get("Location"))
	}
	form := h.idp.TokenRequests()[0]
	if form.Get("client_id") != "kubeglass" || form.Has("client_secret") {
		t.Errorf("a public client sends its ID and no secret: %v", form)
	}
	if status, _ := h.me(); status != http.StatusOK {
		t.Errorf("/api/me = %d", status)
	}
}

func TestCallback_Refusals(t *testing.T) {
	t.Run("unknown state", func(t *testing.T) {
		h := newHarness(t, harnessOptions{})
		callback := h.authorize(h.startLogin("/"))
		q := callback.Query()
		q.Set("state", "forged")
		callback.RawQuery = q.Encode()
		expectSignInError(t, h.get(callback.String()), errState)
	})
	t.Run("used twice", func(t *testing.T) {
		h := newHarness(t, harnessOptions{})
		callback := h.authorize(h.startLogin("/"))
		lc := h.cookie(loginCookie)
		if resp := h.get(callback.String()); resp.StatusCode != http.StatusSeeOther || strings.Contains(resp.Header.Get("Location"), "error") {
			t.Fatalf("first use failed: %s", resp.Header.Get("Location"))
		}
		// Even with the login cookie back, the state is gone.
		u, _ := url.Parse(h.app.URL)
		h.client.Jar.SetCookies(u, []*http.Cookie{lc})
		expectSignInError(t, h.get(callback.String()), errState)
	})
	t.Run("another browser", func(t *testing.T) {
		// The attacker starts a sign-in and sends the victim the callback.
		h := newHarness(t, harnessOptions{})
		callback := h.authorize(h.startLogin("/"))
		victimJar, _ := cookiejar.New(nil)
		h.client.Jar = victimJar
		expectSignInError(t, h.get(callback.String()), errState)
	})
	t.Run("another browser that is signing in too", func(t *testing.T) {
		h := newHarness(t, harnessOptions{})
		attackerCallback := h.authorize(h.startLogin("/"))
		victimJar, _ := cookiejar.New(nil)
		h.client.Jar = victimJar
		h.startLogin("/") // the victim has a login cookie of their own
		expectSignInError(t, h.get(attackerCallback.String()), errState)
	})
	t.Run("too slow", func(t *testing.T) {
		h := newHarness(t, harnessOptions{})
		callback := h.authorize(h.startLogin("/"))
		h.clock.Advance(11 * time.Minute)
		expectSignInError(t, h.get(callback.String()), errState)
	})
	t.Run("other issuer", func(t *testing.T) {
		h := newHarness(t, harnessOptions{})
		callback := h.authorize(h.startLogin("/"))
		q := callback.Query()
		q.Set("iss", "https://evil.example.com")
		callback.RawQuery = q.Encode()
		expectSignInError(t, h.get(callback.String()), errProvider)
	})
	t.Run("missing iss the provider promised", func(t *testing.T) {
		h := newHarness(t, harnessOptions{})
		callback := h.authorize(h.startLogin("/"))
		q := callback.Query()
		q.Del("iss")
		callback.RawQuery = q.Encode()
		expectSignInError(t, h.get(callback.String()), errProvider)
	})
	t.Run("denied", func(t *testing.T) {
		h := newHarness(t, harnessOptions{})
		authURL := h.startLogin("/apps")
		q := authURL.Query()
		q.Set("decision", "deny")
		authURL.RawQuery = q.Encode()
		resp := h.get(h.authorize(authURL).String())
		expectSignInError(t, resp, errDenied)
		loc, _ := url.Parse(resp.Header.Get("Location"))
		if loc.Query().Get("next") != "/apps" {
			t.Errorf("the sign-in page should still return to /apps: %s", loc)
		}
	})
	t.Run("wrong nonce", func(t *testing.T) {
		h := newHarness(t, harnessOptions{})
		h.idp.SetNonce("nonce-of-another-sign-in")
		expectSignInError(t, h.signIn("/"), errToken)
	})
	t.Run("tampered verifier", func(t *testing.T) {
		h := newHarness(t, harnessOptions{})
		authURL := h.startLogin("/")
		// An attacker who stole the code can't redeem it: the provider wants
		// the verifier of the challenge KubeGlass sent.
		q := authURL.Query()
		q.Set("code_challenge", base64.RawURLEncoding.EncodeToString(make([]byte, 32)))
		authURL.RawQuery = q.Encode()
		expectSignInError(t, h.get(h.authorize(authURL).String()), errExchange)
	})
	t.Run("unverified email", func(t *testing.T) {
		h := newHarness(t, harnessOptions{})
		h.idp.SetUser(oidctest.User{Subject: "u2", Email: "mallory@example.com", EmailVerified: false})
		expectSignInError(t, h.signIn("/"), errToken)
	})
	t.Run("reserved user name", func(t *testing.T) {
		h := newHarness(t, harnessOptions{})
		h.idp.SetUser(oidctest.User{Subject: "u3", Email: "system:admin", EmailVerified: true})
		expectSignInError(t, h.signIn("/"), errToken)
	})
}

func TestSignIn_DropsReservedGroups(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	h.m.cfg.Validator = mustValidator(t, h.idp.URL, auth.OIDCConfig{UserClaim: "email"})
	h.idp.SetUser(oidctest.User{Subject: "u4", Email: "eve@example.com", EmailVerified: true, Groups: []string{"system:masters", "devs"}})
	h.signIn("/")
	_, me := h.me()
	if groups, _ := me["groups"].([]any); len(groups) != 1 || groups[0] != "devs" {
		t.Errorf("groups = %v, want system:masters dropped", me["groups"])
	}
}

func mustValidator(t *testing.T, issuer string, cfg auth.OIDCConfig) *auth.OIDCValidator {
	t.Helper()
	cfg.IssuerURL, cfg.Audience = issuer, "kubeglass"
	v, err := auth.NewOIDCValidator(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(v.Close)
	return v
}

func TestSafeNext(t *testing.T) {
	t.Parallel()
	for in, want := range map[string]string{
		"":                              "/",
		"/":                             "/",
		"/resources/pods":               "/resources/pods",
		"/apps?tab=helm#top":            "/apps?tab=helm#top",
		"//evil.example.com":            "/",
		"/\\evil.example.com":           "/",
		"https://evil.example.com":      "/",
		"javascript:alert(1)":           "/",
		"/a\nb":                         "/",
		"/sign-in":                      "/",
		"/auth/logout":                  "/",
		"/" + strings.Repeat("a", 3000): "/",
		// Out of the base path, escaped or not.
		"/../grafana/":           "/",
		"/%2e%2e/grafana/":       "/",
		"/%2E%2E/grafana/":       "/",
		"/.%2e/grafana/":         "/",
		"/%2e./grafana/":         "/",
		"/resources/../../x":     "/",
		"/resources/%2e%2e%2f..": "/",
		"/./resources":           "/",
		"/resources/.":           "/",
		"/%2fevil.example.com":   "/",
		"/%5cevil.example.com":   "/",
		"/%0aevil":               "/",
		"/%73ign-in":             "/",
		"/%E0%A4%A":              "/",
		// Dots that aren't segments of their own are names.
		"/resources/configmaps/shop/app.config": "/resources/configmaps/shop/app.config",
		"/resources/x/..y":                      "/resources/x/..y",
		"/timeline?q=../x":                      "/timeline?q=../x",
	} {
		if got := SafeNext(in); got != want {
			t.Errorf("SafeNext(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestLogin_OpenRedirectIsRefused(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	resp := h.signIn("//evil.example.com/steal")
	if resp.Header.Get("Location") != "/" {
		t.Errorf("redirected to %q after sign-in, want /", resp.Header.Get("Location"))
	}
}

func TestRefresh(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	h.signIn("/")
	before := h.sessionEntry().s.RefreshToken
	if before == "" {
		t.Fatal("offline_access should have given a refresh token")
	}

	// Two minutes before the ID token expires, a request refreshes it.
	h.clock.Advance(58 * time.Minute)
	if status, _ := h.me(); status != http.StatusOK {
		t.Fatalf("/api/me = %d after a refresh", status)
	}
	reqs := h.idp.TokenRequests()
	if last := reqs[len(reqs)-1]; last.Get("grant_type") != "refresh_token" || last.Get("refresh_token") != before {
		t.Fatalf("last token request = %v, want a refresh with the old refresh token", last)
	}
	e := h.sessionEntry()
	if e.s.RefreshToken == before || e.s.RefreshToken == "" {
		t.Error("the rotated refresh token wasn't kept")
	}
	if !e.s.TokenIssued.Equal(h.clock.Now()) {
		t.Error("the new token's issue time wasn't recorded")
	}

	// The person is removed at the provider: the next refresh fails and the
	// session ends once the token is near expiry.
	h.idp.SetFailRefresh(true)
	h.clock.Advance(58 * time.Minute)
	status, body := h.me()
	if status != http.StatusUnauthorized || body["error"] != "sign_in_required" {
		t.Fatalf("/api/me = %d %v, want 401 sign_in_required", status, body)
	}
	if h.session().SignedIn {
		t.Error("the session should have ended")
	}
}

func TestRefresh_GroupsFollowTheProvider(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	h.signIn("/")
	h.idp.SetUser(oidctest.User{Subject: "user-1234", Email: "jane@example.com", EmailVerified: true, Groups: []string{"admins"}})
	h.clock.Advance(58 * time.Minute)
	_, me := h.me()
	if groups, _ := me["groups"].([]any); len(groups) != 1 || groups[0] != "oidc:admins" {
		t.Errorf("groups after refresh = %v", me["groups"])
	}

	// A refreshed ID token for another subject ends the session.
	h.idp.SetUser(oidctest.User{Subject: "someone-else", Email: "jane@example.com", EmailVerified: true})
	h.clock.Advance(58 * time.Minute)
	if status, _ := h.me(); status != http.StatusUnauthorized {
		t.Errorf("/api/me = %d, want 401 when the subject changes", status)
	}
}

func TestRefresh_ProviderUnreachable(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	h.signIn("/")
	h.m.httpClient = &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		return nil, errors.New("connection refused")
	})}
	// Still signed in while the ID token lasts.
	h.clock.Advance(58 * time.Minute)
	if status, _ := h.me(); status != http.StatusOK {
		t.Fatalf("/api/me = %d, want 200 while the ID token is valid", status)
	}
	h.clock.Advance(3 * time.Minute)
	if status, _ := h.me(); status != http.StatusUnauthorized {
		t.Fatalf("/api/me = %d, want 401 once the ID token expired", status)
	}
}

func TestSession_WithoutRefreshTokenEndsWithTheIDToken(t *testing.T) {
	h := newHarness(t, harnessOptions{scopes: []string{"openid", "email"}})
	h.signIn("/")
	if h.sessionEntry().s.RefreshToken != "" {
		t.Fatal("no offline_access, so no refresh token expected")
	}
	h.clock.Advance(59 * time.Minute)
	if status, _ := h.me(); status != http.StatusOK {
		t.Fatalf("/api/me = %d before expiry", status)
	}
	h.clock.Advance(2 * time.Minute)
	if status, _ := h.me(); status != http.StatusUnauthorized {
		t.Fatalf("/api/me = %d after expiry, want 401", status)
	}
}

func TestSession_IdleTimeoutAndLifetime(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	h.signIn("/")
	h.clock.Advance(4*time.Hour + time.Second)
	if status, _ := h.me(); status != http.StatusUnauthorized {
		t.Fatalf("/api/me = %d after 4 idle hours, want 401", status)
	}

	h.signIn("/")
	for range 23 {
		h.clock.Advance(time.Hour)
		if status, _ := h.me(); status != http.StatusOK {
			t.Fatalf("/api/me = %d while active within the lifetime", status)
		}
	}
	h.clock.Advance(time.Hour)
	if status, _ := h.me(); status != http.StatusUnauthorized {
		t.Fatalf("/api/me = %d after 24 hours, want 401", status)
	}
}

func TestSweep(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	h.signIn("/")
	key := h.sessionEntry().key
	if n := h.m.Sweep(); n != 0 {
		t.Fatalf("Sweep removed %d live sessions", n)
	}
	h.clock.Advance(5 * time.Hour)
	if n := h.m.Sweep(); n != 1 {
		t.Fatalf("Sweep removed %d, want the idle session", n)
	}
	if sealed, _ := h.store.LoginSession(key[:]); sealed != nil {
		t.Error("the idle session is still in the store")
	}
}

func TestCSRF(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	h.signIn("/")
	token := h.session().CSRFToken

	post := func(header map[string]string) (int, string) {
		resp := h.do(http.MethodPost, h.url("/api/change"), strings.NewReader("{}"), header)
		var body map[string]string
		_ = json.NewDecoder(resp.Body).Decode(&body)
		return resp.StatusCode, body["error"]
	}
	for name, tc := range map[string]struct {
		header map[string]string
		status int
	}{
		"no token":         {map[string]string{"Content-Type": "application/json", "Sec-Fetch-Site": "same-origin"}, http.StatusForbidden},
		"wrong token":      {map[string]string{csrfHeader: "guess", "Sec-Fetch-Site": "same-origin"}, http.StatusForbidden},
		"cross-site":       {map[string]string{csrfHeader: token, "Sec-Fetch-Site": "cross-site"}, http.StatusForbidden},
		"same-site":        {map[string]string{csrfHeader: token, "Sec-Fetch-Site": "same-site"}, http.StatusForbidden},
		"foreign origin":   {map[string]string{csrfHeader: token, "Origin": "http://evil.example.com"}, http.StatusForbidden},
		"same origin":      {map[string]string{csrfHeader: token, "Sec-Fetch-Site": "same-origin"}, http.StatusNoContent},
		"origin matches":   {map[string]string{csrfHeader: token, "Origin": h.app.URL}, http.StatusNoContent},
		"non-browser tool": {map[string]string{csrfHeader: token}, http.StatusNoContent},
	} {
		status, code := post(tc.header)
		if status != tc.status {
			t.Errorf("%s: HTTP %d (%s), want %d", name, status, code, tc.status)
		}
		if tc.status == http.StatusForbidden && code != "csrf_failed" {
			t.Errorf("%s: error %q, want csrf_failed", name, code)
		}
	}
	if status, _ := h.me(); status != http.StatusOK {
		t.Errorf("GET needs no CSRF token: %d", status)
	}
}

func TestUnauthenticated(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	status, body := h.me()
	if status != http.StatusUnauthorized || body["error"] != "sign_in_required" {
		t.Fatalf("/api/me = %d %v, want 401 sign_in_required", status, body)
	}
	info := h.session()
	if info.SignedIn || info.CSRFToken != "" || info.Provider == "" {
		t.Errorf("/auth/session = %+v, want signed out, no CSRF token, the provider's name", info)
	}

	// A bearer token still works for scripts and the MCP server.
	req, _ := http.NewRequest(http.MethodGet, h.url("/api/me"), nil)
	req.Header.Set("Authorization", "Bearer "+h.idp.IDToken(""))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Errorf("bearer token: HTTP %d", resp.StatusCode)
	}
}

func TestLogout(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	h.signIn("/")
	info := h.session()
	idToken := h.sessionEntry().s.IDToken
	sid := h.cookie(sessionCookie).Value

	form := func(csrf string) io.Reader { return strings.NewReader(url.Values{"csrf": {csrf}}.Encode()) }
	formHeader := map[string]string{"Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin"}

	if resp := h.do(http.MethodPost, h.url("/auth/logout"), form("wrong"), formHeader); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("logout with a wrong CSRF token: HTTP %d, want 403", resp.StatusCode)
	}
	cross := map[string]string{"Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "cross-site"}
	if resp := h.do(http.MethodPost, h.url("/auth/logout"), form(info.CSRFToken), cross); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("logout from another site: HTTP %d, want 403", resp.StatusCode)
	}
	if !h.session().SignedIn {
		t.Fatal("a refused logout signed out")
	}

	resp := h.do(http.MethodPost, h.url("/auth/logout"), form(info.CSRFToken), formHeader)
	if resp.StatusCode != http.StatusOK || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/html") {
		t.Fatalf("logout: HTTP %d %s, want the page that posts to the provider", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	if c := setCookieNamed(resp, sessionCookie); c == nil || c.MaxAge >= 0 {
		t.Error("logout must clear the session cookie")
	}
	page, _ := io.ReadAll(resp.Body)
	csp := resp.Header.Get("Content-Security-Policy")
	nonce := regexp.MustCompile(`'nonce-([^']+)'`).FindStringSubmatch(csp)
	if len(nonce) < 2 || !strings.Contains(string(page), `<script nonce="`+nonce[1]+`">`) || !strings.Contains(csp, "default-src 'none'") {
		t.Errorf("CSP %q doesn't allow just the page's own script", csp)
	}
	for _, want := range []string{
		`action="` + h.idp.URL + `/logout"`,
		`name="id_token_hint" value="` + idToken + `"`,
		`name="post_logout_redirect_uri" value="` + h.url("/sign-in") + `"`,
		`name="client_id" value="kubeglass"`,
	} {
		if !strings.Contains(string(page), want) {
			t.Errorf("logout page lacks %s", want)
		}
	}
	if resp.Header.Get("Cache-Control") != "no-store" {
		t.Error("the logout page carries the ID token and must not be cached")
	}

	if h.session().SignedIn {
		t.Error("still signed in after logout")
	}
	// The old cookie no longer works anywhere.
	req, _ := http.NewRequest(http.MethodGet, h.url("/api/me"), nil)
	req.AddCookie(&http.Cookie{Name: sessionCookie, Value: sid})
	r2, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer r2.Body.Close()
	if r2.StatusCode != http.StatusUnauthorized {
		t.Errorf("the signed-out session ID still works: HTTP %d", r2.StatusCode)
	}
}

func TestLogout_ProviderWithoutEndSession(t *testing.T) {
	h := newHarness(t, harnessOptions{noEndSession: true})
	h.signIn("/")
	csrf := h.session().CSRFToken
	resp := h.do(http.MethodPost, h.url("/auth/logout"), strings.NewReader(url.Values{"csrf": {csrf}}.Encode()),
		map[string]string{"Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin"})
	if resp.StatusCode != http.StatusSeeOther || resp.Header.Get("Location") != "/sign-in" {
		t.Fatalf("logout: HTTP %d to %s, want 303 to /sign-in", resp.StatusCode, resp.Header.Get("Location"))
	}
	if h.session().SignedIn {
		t.Error("still signed in")
	}
}

func TestSessions_SealedAtRestAndSurviveRestarts(t *testing.T) {
	dataDir := t.TempDir()
	h := newHarness(t, harnessOptions{dataDir: dataDir})
	h.signIn("/")
	e := h.sessionEntry()
	secrets := map[string]string{
		"session ID": h.cookie(sessionCookie).Value, "ID token": e.s.IDToken,
		"refresh token": e.s.RefreshToken, "CSRF token": e.s.CSRF, "user": e.s.User,
	}
	path := h.store.Path()
	if err := h.store.Close(); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for name, secret := range secrets {
		if secret == "" || strings.Contains(string(raw), secret) {
			t.Errorf("the database holds the %s in the clear (or it is empty)", name)
		}
	}

	// A new KubeGlass process with the same data directory.
	st, err := store.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	restarted := func(key []byte) int {
		m, err := New(Config{
			Mode: ModeOIDC, Validator: h.m.cfg.Validator, ClientID: "kubeglass", Scopes: []string{"openid"},
			RedirectURL: h.m.cfg.RedirectURL, Store: st, Key: key, Now: h.clock.Now,
		})
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
		req.AddCookie(h.cookie(sessionCookie))
		rec := httptest.NewRecorder()
		appHandler(m, h.m.cfg.Validator).ServeHTTP(rec, req)
		return rec.Code
	}
	if code := restarted(h.key); code != http.StatusOK {
		t.Errorf("after a restart with the same key: HTTP %d, want the session to continue", code)
	}
	if code := restarted(make([]byte, 32)); code != http.StatusUnauthorized {
		t.Errorf("a different key opened the session: HTTP %d", code)
	}
}

// A session lasts only in the sign-in mode that made it: after a restart in
// token mode, a browser's oidc session doesn't sign it in (it has no token,
// so its requests would be made by impersonating its user).
func TestSessions_EndWhenTheModeChanges(t *testing.T) {
	dataDir := t.TempDir()
	h := newHarness(t, harnessOptions{dataDir: dataDir})
	h.signIn("/")
	if err := h.store.Close(); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	km := k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil)
	m, err := New(Config{Mode: ModeToken, Kube: km, Store: st, Key: h.key, Now: h.clock.Now})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	req.AddCookie(h.cookie(sessionCookie))
	if id, err := m.Authenticate(req); !errors.Is(err, middleware.ErrSignInRequired) {
		t.Errorf("token mode took an oidc session: %+v, %v", id, err)
	}
}

func TestCookies_SecureOverHTTPS(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	m, err := New(Config{
		Mode: ModeOIDC, Validator: h.m.cfg.Validator, ClientID: "kubeglass", Scopes: []string{"openid"},
		RedirectURL: "https://kubeglass.example.com/auth/callback",
	})
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	m.handleLogin(rec, httptest.NewRequest(http.MethodGet, "/auth/login", nil))
	resp := rec.Result()
	c := setCookieNamed(resp, "__Host-"+loginCookie)
	if c == nil || !c.Secure || !c.HttpOnly || c.Path != "/" || c.Domain != "" || c.SameSite != http.SameSiteLaxMode {
		t.Fatalf("login cookie over HTTPS = %+v, want __Host-, Secure, httpOnly, Path=/, no Domain, Lax", c)
	}
	authURL, _ := url.Parse(resp.Header.Get("Location"))
	if authURL.Query().Get("redirect_uri") != "https://kubeglass.example.com/auth/callback" {
		t.Errorf("redirect_uri = %q, want exactly the configured URL", authURL.Query().Get("redirect_uri"))
	}

	// A forged Host header doesn't change the redirect URI.
	req := httptest.NewRequest(http.MethodGet, "/auth/login", nil)
	req.Host = "evil.example.com"
	rec = httptest.NewRecorder()
	m.handleLogin(rec, req)
	loc, _ := url.Parse(rec.Result().Header.Get("Location"))
	if loc.Query().Get("redirect_uri") != "https://kubeglass.example.com/auth/callback" {
		t.Errorf("redirect_uri followed the Host header: %q", loc.Query().Get("redirect_uri"))
	}
}

// The table of sign-ins in progress is bounded, and a full one makes room:
// sign-ins started and never finished must not stop anyone else's.
func TestPendingLogins_Bounded(t *testing.T) {
	p := newPendingLogins()
	now := time.Now()
	p.add("first", &pendingLogin{created: now}, now)
	for i := range maxPending - 1 {
		p.add(fmt.Sprintf("flood-%d", i), &pendingLogin{created: now.Add(time.Second)}, now.Add(time.Second))
	}
	p.add("one-more", &pendingLogin{created: now.Add(time.Minute)}, now.Add(time.Minute))
	if p.m["one-more"] == nil {
		t.Fatal("a full table refused a new sign-in")
	}
	if p.m["first"] != nil {
		t.Error("the oldest sign-in should have made room")
	}
	if n := len(p.m); n != maxPending {
		t.Errorf("%d sign-ins kept, want %d", n, maxPending)
	}
	// Expired ones go first: the flood is, one-more isn't yet.
	p.add("later", &pendingLogin{created: now.Add(11 * time.Minute)}, now.Add(11*time.Minute))
	if len(p.m) != 2 || p.m["one-more"] == nil || p.m["later"] == nil {
		t.Errorf("expired sign-ins should make room: %d kept", len(p.m))
	}
}

func TestGuessProviderName(t *testing.T) {
	t.Parallel()
	for issuer, want := range map[string]string{
		"https://accounts.google.com":                   "Google",
		"https://login.microsoftonline.com/tenant/v2.0": "Microsoft",
		"https://example.okta.com/oauth2/default":       "Okta",
		"https://sso.example.com/realms/platform":       "Keycloak",
		"https://dex.example.com":                       "Dex",
		"https://id.example.com":                        "id.example.com",
	} {
		if got := guessProviderName(issuer); got != want {
			t.Errorf("guessProviderName(%q) = %q, want %q", issuer, got, want)
		}
	}
}

// sessionEntry returns the harness browser's session.
func (h *harness) sessionEntry() *entry {
	h.t.Helper()
	c := h.cookie(sessionCookie)
	if c == nil {
		h.t.Fatal("no session cookie")
	}
	e, err := h.m.sessions.get(c.Value)
	if err != nil || e == nil {
		h.t.Fatalf("no session: %v", err)
	}
	return e
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
