// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package login

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/auth"
	"github.com/kubeglass/kubeglass/internal/auth/oidctest"
	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

// under is a cookie's name under basePath.
func under(name, basePath string) string { return name + config.CookieSuffix(basePath) }

// Behind a base path the sign-in stays under it: the provider comes back to
// /kubeglass/auth/callback, which sends the browser on to the page it
// started from under /kubeglass, and signing out ends at
// /kubeglass/sign-in. The cookies are for the whole host, as at the root,
// with names of the base path's own.
func TestSignIn_UnderABasePath(t *testing.T) {
	h := newHarness(t, harnessOptions{basePath: "/kubeglass"})

	resp := h.get(h.url("/auth/login?next=" + url.QueryEscape("/resources/pods/default?view=table")))
	if resp.StatusCode != http.StatusFound {
		t.Fatalf("/kubeglass/auth/login: HTTP %d", resp.StatusCode)
	}
	if lc := setCookieNamed(resp, under(loginCookie, "/kubeglass")); lc == nil || lc.Path != "/" {
		t.Fatalf("login cookie = %+v, want %s with Path=/", lc, under(loginCookie, "/kubeglass"))
	}
	authURL, _ := url.Parse(resp.Header.Get("Location"))
	if got := authURL.Query().Get("redirect_uri"); got != h.url("/auth/callback") || !strings.HasSuffix(got, "/kubeglass/auth/callback") {
		t.Errorf("redirect_uri = %q, want %s", got, h.url("/auth/callback"))
	}

	resp = h.get(h.authorize(authURL).String())
	if resp.StatusCode != http.StatusSeeOther || resp.Header.Get("Location") != "/kubeglass/resources/pods/default?view=table" {
		t.Fatalf("callback: HTTP %d to %q, want 303 to the page under /kubeglass", resp.StatusCode, resp.Header.Get("Location"))
	}
	if sc := setCookieNamed(resp, under(sessionCookie, "/kubeglass")); sc == nil || sc.Path != "/" {
		t.Fatalf("session cookie = %+v, want %s with Path=/", sc, under(sessionCookie, "/kubeglass"))
	}
	if status, me := h.me(); status != http.StatusOK || me["user"] != "jane@example.com" {
		t.Fatalf("/kubeglass/api/me = %d %v", status, me)
	}

	csrf := h.session().CSRFToken
	resp = h.do(http.MethodPost, h.url("/auth/logout"), strings.NewReader(url.Values{"csrf": {csrf}}.Encode()),
		map[string]string{"Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin"})
	if c := setCookieNamed(resp, under(sessionCookie, "/kubeglass")); c == nil || c.MaxAge >= 0 || c.Path != "/" {
		t.Errorf("logout cleared %+v, want the session cookie", c)
	}
	page, _ := io.ReadAll(resp.Body)
	if want := `name="post_logout_redirect_uri" value="` + h.url("/sign-in") + `"`; !strings.Contains(string(page), want) {
		t.Errorf("logout page lacks %s", want)
	}
	if h.session().SignedIn {
		t.Error("still signed in after logout")
	}
}

func TestSignIn_ErrorsUnderABasePath(t *testing.T) {
	h := newHarness(t, harnessOptions{basePath: "/kubeglass", noEndSession: true})

	resp := h.get(h.url("/auth/callback?state=unknown&code=x"))
	if resp.StatusCode != http.StatusSeeOther || resp.Header.Get("Location") != "/kubeglass/sign-in?error=state" {
		t.Errorf("a stale callback: HTTP %d to %q, want 303 to /kubeglass/sign-in?error=state", resp.StatusCode, resp.Header.Get("Location"))
	}

	h.signIn("/")
	csrf := h.session().CSRFToken
	resp = h.do(http.MethodPost, h.url("/auth/logout"), strings.NewReader(url.Values{"csrf": {csrf}}.Encode()),
		map[string]string{"Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin"})
	if resp.StatusCode != http.StatusSeeOther || resp.Header.Get("Location") != "/kubeglass/sign-in" {
		t.Errorf("logout: HTTP %d to %q, want 303 to /kubeglass/sign-in", resp.StatusCode, resp.Header.Get("Location"))
	}
}

// On HTTPS both cookies have the __Host- prefix, under a base path too,
// which a sibling subdomain can't set: they are for the whole host, with
// names of the base path's own.
func TestCookies_HostPrefixUnderABasePath(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	newManager := func(base string) *Manager {
		m, err := New(Config{
			Mode: ModeOIDC, Validator: h.m.cfg.Validator, ClientID: "kubeglass", Scopes: []string{"openid"},
			RedirectURL: "https://tools.example.com" + base + "/auth/callback", BasePath: base,
		})
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	m := newManager("/kubeglass")
	rec := httptest.NewRecorder()
	m.handleLogin(rec, httptest.NewRequest(http.MethodGet, "/auth/login", nil))
	c := setCookieNamed(rec.Result(), "__Host-"+under(loginCookie, "/kubeglass"))
	if c == nil || !c.Secure || !c.HttpOnly || c.Path != "/" || c.Domain != "" || c.SameSite != http.SameSiteLaxMode {
		t.Fatalf("login cookie over HTTPS = %+v, want __Host-, Secure, httpOnly, Path=/, no Domain, Lax", c)
	}
	rec = httptest.NewRecorder()
	m.setCookie(rec, httptest.NewRequest(http.MethodGet, "/auth/callback", nil), sessionCookie, "id", time.Hour)
	c = setCookieNamed(rec.Result(), "__Host-"+under(sessionCookie, "/kubeglass"))
	if c == nil || !c.Secure || !c.HttpOnly || c.Path != "/" || c.Domain != "" {
		t.Fatalf("session cookie over HTTPS = %+v, want __Host-, Secure, httpOnly, Path=/, no Domain", c)
	}
	// At the root the names are what they always were.
	rec = httptest.NewRecorder()
	newManager("").setCookie(rec, httptest.NewRequest(http.MethodGet, "/auth/callback", nil), sessionCookie, "id", time.Hour)
	if c := setCookieNamed(rec.Result(), "__Host-"+sessionCookie); c == nil || c.Path != "/" {
		t.Fatalf("session cookie at the root = %+v, want __Host-%s, Path=/", rec.Result().Cookies(), sessionCookie)
	}
}

// One host, plain HTTP, three KubeGlasses: at the root, under /kubeglass
// and under /kubeglass/staging. One browser signs in to each; each keeps
// its own sign-in, and signing out of one leaves the others signed in.
func TestSignIn_SeveralKubeGlassesOnOneHost(t *testing.T) {
	bases := []string{"", "/kubeglass", "/kubeglass/staging"}
	mux := http.NewServeMux()
	app := httptest.NewServer(mux)
	t.Cleanup(app.Close)

	idp := oidctest.New()
	for _, base := range bases {
		idp.RedirectURIs = append(idp.RedirectURIs, app.URL+base+"/auth/callback")
		idp.PostLogoutRedirectURIs = append(idp.PostLogoutRedirectURIs, app.URL+base+"/sign-in")
	}
	idp.NoEndSession = true
	idp.Start()
	t.Cleanup(idp.Close)
	validator, err := auth.NewOIDCValidator(context.Background(), auth.OIDCConfig{IssuerURL: idp.URL, Audience: "kubeglass", UserClaim: "email"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(validator.Close)
	for _, base := range bases {
		m, err := New(Config{
			Mode: ModeOIDC, Validator: validator, ClientID: "kubeglass", Scopes: []string{"openid", "email"},
			RedirectURL: app.URL + base + "/auth/callback", BasePath: base,
		})
		if err != nil {
			t.Fatal(err)
		}
		mux.Handle(base+"/", middleware.BasePath(base, middleware.RootPaths{})(appHandler(m, validator)))
	}

	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	get := func(u string) *http.Response {
		t.Helper()
		resp, err := client.Get(u)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = resp.Body.Close() })
		return resp
	}
	signedIn := func(base string) bool {
		t.Helper()
		return get(app.URL+base+"/api/me").StatusCode == http.StatusOK
	}
	for _, base := range bases {
		authURL, _ := url.Parse(get(app.URL + base + "/auth/login?next=/").Header.Get("Location"))
		callback, _ := url.Parse(get(authURL.String()).Header.Get("Location"))
		if resp := get(callback.String()); resp.StatusCode != http.StatusSeeOther || resp.Header.Get("Location") != base+"/" {
			t.Fatalf("%q: callback HTTP %d to %q", base, resp.StatusCode, resp.Header.Get("Location"))
		}
	}
	for _, base := range bases {
		if !signedIn(base) {
			t.Errorf("%q: signed out by signing in to the others", base)
		}
	}

	var info sessionInfo
	_ = json.NewDecoder(get(app.URL + "/kubeglass/auth/session").Body).Decode(&info)
	req, _ := http.NewRequest(http.MethodPost, app.URL+"/kubeglass/auth/logout", strings.NewReader(url.Values{"csrf": {info.CSRFToken}}.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	for _, base := range bases {
		if want := base != "/kubeglass"; signedIn(base) != want {
			t.Errorf("%q: signed in = %v after signing out of /kubeglass, want %v", base, !want, want)
		}
	}
}

// Over plain HTTP, another site under the domain can set a cookie with the
// session cookie's name, and the browser sends it with KubeGlass's own. A
// request that brings two is refused with an answer of its own,
// cookie_conflict, rather than one of them believed or a sign-in asked
// for, which wouldn't help; the sign-in page is told too.
func TestSessions_SeveralSessionCookiesAreRefused(t *testing.T) {
	h := newHarness(t, harnessOptions{basePath: "/kubeglass"})
	h.signIn("/")
	name := under(sessionCookie, "/kubeglass")
	ours := h.cookie(name)
	if ours == nil {
		t.Fatal("no session cookie")
	}
	send := func(path string) *http.Response {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, h.url(path), nil)
		req.AddCookie(&http.Cookie{Name: name, Value: "planted-by-a-sibling"})
		req.AddCookie(ours)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = resp.Body.Close() })
		return resp
	}
	resp := send("/api/me")
	var body map[string]string
	_ = json.NewDecoder(resp.Body).Decode(&body)
	if resp.StatusCode != http.StatusUnauthorized || body["error"] != "cookie_conflict" {
		t.Errorf("a request with two session cookies: HTTP %d %v, want 401 cookie_conflict", resp.StatusCode, body)
	}
	var info sessionInfo
	_ = json.NewDecoder(send("/auth/session").Body).Decode(&info)
	if info.SignedIn || !info.CookieConflict {
		t.Errorf("/auth/session with two session cookies = %+v, want signed out with cookieConflict", info)
	}
	if status, _ := h.me(); status != http.StatusOK {
		t.Errorf("the session cookie alone: HTTP %d, want 200", status)
	}
}

// A next that climbs out of the base path, escaped so the browser resolves
// it only after the redirect, returns to KubeGlass's home instead.
func TestSignIn_NextStaysUnderTheBasePath(t *testing.T) {
	h := newHarness(t, harnessOptions{basePath: "/kubeglass"})
	for _, next := range []string{"/%2e%2e/grafana/", "/.%2E/grafana/", "/../grafana/"} {
		resp := h.signIn(next)
		if got := resp.Header.Get("Location"); got != "/kubeglass/" {
			t.Errorf("signed in with next=%q: redirected to %q, want /kubeglass/", next, got)
		}
	}
}

// Signing out with two session cookies ends the real session too: every
// session the cookies name goes, and the provider's sign-out uses the one
// ID token among them. From another site it is refused.
func TestLogout_WithTwoSessionCookies(t *testing.T) {
	h := newHarness(t, harnessOptions{basePath: "/kubeglass"})
	h.signIn("/")
	name := under(sessionCookie, "/kubeglass")
	ours := h.cookie(name)
	if ours == nil {
		t.Fatal("no session cookie")
	}
	idToken := h.sessionByID(ours.Value).s.IDToken
	logout := func(site string) *http.Response {
		t.Helper()
		req, _ := http.NewRequest(http.MethodPost, h.url("/auth/logout"), strings.NewReader(url.Values{"csrf": {""}}.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("Sec-Fetch-Site", site)
		req.AddCookie(&http.Cookie{Name: name, Value: "planted-by-a-sibling"})
		req.AddCookie(ours)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = resp.Body.Close() })
		return resp
	}

	if resp := logout("cross-site"); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("a sign-out from another site: HTTP %d, want 403", resp.StatusCode)
	}
	if e, _ := h.m.sessions.get(ours.Value); e == nil {
		t.Fatal("a refused sign-out ended the session")
	}

	resp := logout("same-origin")
	page, _ := io.ReadAll(resp.Body)
	if e, _ := h.m.sessions.get(ours.Value); e != nil {
		t.Error("the real session is still in the store after signing out")
	}
	if !strings.Contains(string(page), `name="id_token_hint" value="`+idToken+`"`) {
		t.Errorf("the sign-out doesn't go on to the provider with the session's ID token:\n%s", page)
	}
}

// sessionByID is the session with ID id, which must exist.
func (h *harness) sessionByID(id string) *entry {
	h.t.Helper()
	e, err := h.m.sessions.get(id)
	if err != nil || e == nil {
		h.t.Fatalf("no session %s: %v", id, err)
	}
	return e
}
