// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package login

import (
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

// Cookie, header and form names.
const (
	// sessionCookie holds the session ID; see cookieName for its full name.
	sessionCookie = "kubeglass-auth"
	// loginCookie ties a sign-in in progress to the browser that started
	// it, so a callback URL from someone else's sign-in can't sign this
	// browser in as them (login CSRF).
	loginCookie = "kubeglass-login"
	csrfHeader  = "X-CSRF-Token"
	csrfField   = "csrf"
	signInPath  = "/sign-in"
)

// secure reports whether the browser reaches KubeGlass over HTTPS: the
// redirect URL says so, or the request came over TLS or through a proxy
// that terminated it.
func (m *Manager) secure(r *http.Request) bool {
	return (m.redirect != nil && m.redirect.Scheme == "https") || r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https"
}

// cookieName is the name of the cookie base on r. Both cookies are for the
// whole host (Path=/) and, on HTTPS, have the __Host- prefix, which only
// this host can set: a sibling subdomain can't plant or shadow them.
//
// Under a base path the names end with config.CookieSuffix, so a
// KubeGlass under /kubeglass, one under /kubeglass/staging and one at the
// root of the same host each keep their own. A narrower Path wouldn't do
// that: browsers send a cookie to longer paths too and don't keep cookies
// of one name apart by path (RFC 6265, 8.5), and __Host- requires Path=/.
// The session cookie so reaches every path on the host. That is the safer
// side: any page on this origin can already call KubeGlass's API with the
// browser's cookies.
func (m *Manager) cookieName(r *http.Request, base string) string {
	base += config.CookieSuffix(m.cfg.BasePath)
	if m.secure(r) {
		return "__Host-" + base
	}
	return base
}

// sessionID is the session ID r's cookie holds. A request with several
// cookies of that name is refused (middleware.ErrCookieConflict) and none
// of them believed: over plain HTTP, without __Host-, another site under
// the same domain can set one, and the browser sends the one with the
// longest Path first.
func (m *Manager) sessionID(r *http.Request) (string, error) {
	cookies := r.CookiesNamed(m.cookieName(r, sessionCookie))
	switch {
	case len(cookies) > 1:
		return "", fmt.Errorf("%w: %d cookies named %s", middleware.ErrCookieConflict, len(cookies), m.cookieName(r, sessionCookie))
	case len(cookies) == 0 || cookies[0].Value == "":
		return "", http.ErrNoCookie
	}
	return cookies[0].Value, nil
}

// setCookie sets an httpOnly, SameSite=Lax cookie for the host.
// Lax, not Strict: the provider's redirect back to /auth/callback is a
// cross-site navigation, and the login cookie must come with it.
func (m *Manager) setCookie(w http.ResponseWriter, r *http.Request, base, value string, maxAge time.Duration) {
	// Secure is set whenever the browser uses HTTPS; on plain HTTP (a
	// laptop, a port-forward) the browser would drop a Secure cookie.
	http.SetCookie(w, &http.Cookie{ //nolint:gosec // G124: Secure as above, httpOnly and Lax always
		Name:     m.cookieName(r, base),
		Value:    value,
		Path:     "/",
		MaxAge:   int(maxAge.Seconds()),
		HttpOnly: true,
		Secure:   m.secure(r),
		SameSite: http.SameSiteLaxMode,
	})
}

func (m *Manager) clearCookie(w http.ResponseWriter, r *http.Request, base string) {
	http.SetCookie(w, &http.Cookie{ //nolint:gosec // G124: as in setCookie
		Name:     m.cookieName(r, base),
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   m.secure(r),
		SameSite: http.SameSiteLaxMode,
	})
}

// SafeNext returns next when it is a page of KubeGlass to return to after
// signing in, and "/" otherwise. next is an app path, without the base path
// (the UI sends it so; see BasePath). It refuses anything a browser could
// read as another site ("//host", "/\host", a scheme), control characters,
// "." and ".." segments, escaped or not, which could climb out of the base
// path (/kubeglass/%2e%2e/grafana/ is /grafana/), and the sign-in pages
// themselves.
func SafeNext(next string) string {
	if next == "" || len(next) > 2048 || !strings.HasPrefix(next, "/") || strings.HasPrefix(next, "//") {
		return "/"
	}
	for i := 0; i < len(next); i++ {
		if c := next[i]; c < 0x20 || c == 0x7f || c == '\\' {
			return "/"
		}
	}
	u, err := url.Parse(next)
	if err != nil || u.Scheme != "" || u.Host != "" || u.User != nil || u.Opaque != "" {
		return "/"
	}
	// u.Path is decoded: %2e is ".", %2f "/" and %5c "\".
	if strings.HasPrefix(u.Path, "//") || strings.ContainsFunc(u.Path, func(r rune) bool { return r < 0x20 || r == 0x7f || r == '\\' }) {
		return "/"
	}
	for seg := range strings.SplitSeq(u.Path, "/") {
		if seg == "." || seg == ".." {
			return "/"
		}
	}
	if u.Path == signInPath || strings.HasPrefix(u.Path, "/auth/") {
		return "/"
	}
	return next
}

// signInURL is the sign-in page, showing error when it isn't empty and
// returning to next afterward.
func signInURL(errorCode, next string) string {
	q := url.Values{}
	if errorCode != "" {
		q.Set("error", errorCode)
	}
	if next != "" && next != "/" {
		q.Set("next", next)
	}
	if len(q) == 0 {
		return signInPath
	}
	return signInPath + "?" + q.Encode()
}

// noStore keeps responses that set or carry credentials out of caches and
// Referer headers.
func noStore(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("Referrer-Policy", "no-referrer")
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	noStore(w)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]string{"error": code, "message": message})
}

// bearerToken returns the token of an "Authorization: Bearer" header, if
// the request has one; middleware.CheckBearerToken says if it may be one.
func bearerToken(r *http.Request) (string, bool) {
	token, err := middleware.ParseBearer(r.Header.Get("Authorization"))
	return token, token != "" && !errors.Is(err, middleware.ErrNotBearer)
}

// endSessionPage posts the sign-out to the provider's end_session_endpoint
// (OpenID Connect RP-Initiated Logout 1.0, which providers must accept by
// POST), so the ID token used as the hint goes in a form body rather than
// a URL that lands in browser history and server logs.
var endSessionPage = template.Must(template.New("end-session").Parse(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Signing out - KubeGlass</title>
<style nonce="{{.Nonce}}">body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0}button{font:inherit;padding:.5rem 1rem}</style>
</head>
<body>
<form id="end-session" method="post" action="{{.Action}}">
<input type="hidden" name="client_id" value="{{.ClientID}}">
{{if .IDTokenHint}}<input type="hidden" name="id_token_hint" value="{{.IDTokenHint}}">{{end}}
<input type="hidden" name="post_logout_redirect_uri" value="{{.PostLogoutRedirectURI}}">
<p>Signing you out of {{.Provider}}…</p>
<noscript><button type="submit">Continue</button></noscript>
</form>
<script nonce="{{.Nonce}}">document.getElementById("end-session").submit();</script>
</body>
</html>
`))

type endSessionData struct {
	Action, ClientID, IDTokenHint, PostLogoutRedirectURI, Provider, Nonce string
}
