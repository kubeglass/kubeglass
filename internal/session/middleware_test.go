// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package session

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestGetSessionFromContext_WithSession(t *testing.T) {
	t.Parallel()
	sc := &Session{
		SessionID:     "test-session",
		UserID:        "local-user",
		ActiveContext: "default",
	}
	ctx := context.WithValue(context.Background(), ContextKeySession, sc)
	got := GetSessionFromContext(ctx)
	if got == nil {
		t.Fatal("expected non-nil session")
	}
	if got.SessionID != "test-session" {
		t.Errorf("SessionID = %q, want %q", got.SessionID, "test-session")
	}
}

func TestGetSessionFromContext_NilContext(t *testing.T) {
	t.Parallel()
	got := GetSessionFromContext(context.Background())
	if got != nil {
		t.Error("expected nil session from empty context")
	}
}

func TestGetSessionFromContext_WrongType(t *testing.T) {
	t.Parallel()
	ctx := context.WithValue(context.Background(), ContextKeySession, "not-a-session")
	got := GetSessionFromContext(ctx)
	if got != nil {
		t.Error("expected nil when value is wrong type")
	}
}

// TestSessionMiddleware_InjectsSessionContext verifies that when a session
// already exists in the registry, the middleware injects it into the context.
func TestSessionMiddleware_InjectsSessionContext(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")

	now := time.Now()
	sc := &Session{
		SessionID:     "preloaded-session",
		UserID:        "local-user",
		ActiveContext: "default",
		CreatedAt:     now,
	}
	sc.LastAccessedAt.Store(now.UnixNano())
	injectSession(reg, sc)

	var capturedSession *Session
	handler := Middleware(reg)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedSession = GetSessionFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodGet, "/api/test", nil)
	req.Header.Set(headerSessionID, "preloaded-session")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if capturedSession == nil {
		t.Fatal("expected session to be injected into context")
	}
	if capturedSession.SessionID != "preloaded-session" {
		t.Errorf("SessionID = %q, want %q", capturedSession.SessionID, "preloaded-session")
	}
}

// TestSessionMiddleware_EchoesSessionID verifies the middleware echoes the
// session ID back in the response header when the session already exists.
func TestSessionMiddleware_EchoesSessionID(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")

	sc := &Session{
		SessionID: "echo-session",
		UserID:    "local-user",
		CreatedAt: time.Now(),
	}
	sc.LastAccessedAt.Store(time.Now().UnixNano())
	injectSession(reg, sc)

	handler := Middleware(reg)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodGet, "/api/test", nil)
	req.Header.Set(headerSessionID, "echo-session")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	sid := rec.Header().Get(headerSessionID)
	if sid != "echo-session" {
		t.Errorf("X-Session-ID = %q, want %q", sid, "echo-session")
	}
}

// TestSessionMiddleware_CookieFallback verifies the middleware reads session
// ID from cookie when header is absent.
func TestSessionMiddleware_CookieFallback(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")

	sc := &Session{
		SessionID: "cookie-session",
		UserID:    "local-user",
		CreatedAt: time.Now(),
	}
	sc.LastAccessedAt.Store(time.Now().UnixNano())
	injectSession(reg, sc)

	var capturedSession *Session
	handler := Middleware(reg)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedSession = GetSessionFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodGet, "/api/test", nil)
	req.AddCookie(&http.Cookie{
		Name:  cookieSessionID,
		Value: "cookie-session",
	})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if capturedSession == nil {
		t.Fatal("expected session to be injected from cookie fallback")
	}
	if capturedSession.SessionID != "cookie-session" {
		t.Errorf("SessionID = %q, want %q", capturedSession.SessionID, "cookie-session")
	}
}

// TestSessionMiddleware_HeaderPrecedence verifies X-Session-ID header takes
// precedence over the cookie.
func TestSessionMiddleware_HeaderPrecedence(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")

	hdrSc := &Session{
		SessionID: "header-session",
		UserID:    "local-user",
		CreatedAt: time.Now(),
	}
	hdrSc.LastAccessedAt.Store(time.Now().UnixNano())
	injectSession(reg, hdrSc)

	cookieSc := &Session{
		SessionID: "cookie-session",
		UserID:    "local-user",
		CreatedAt: time.Now(),
	}
	cookieSc.LastAccessedAt.Store(time.Now().UnixNano())
	injectSession(reg, cookieSc)

	var capturedSession *Session
	handler := Middleware(reg)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedSession = GetSessionFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodGet, "/api/test", nil)
	req.Header.Set(headerSessionID, "header-session")
	req.AddCookie(&http.Cookie{
		Name:  cookieSessionID,
		Value: "cookie-session",
	})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if capturedSession == nil {
		t.Fatal("expected session")
	}
	if capturedSession.SessionID != "header-session" {
		t.Errorf("SessionID = %q, want 'header-session' (header should take precedence)", capturedSession.SessionID)
	}
}

// TestSessionMiddleware_NoCookieOnExistingSession verifies that no Set-Cookie
// is emitted when the session ID came from a header (not a new session).
func TestSessionMiddleware_NoCookieOnExistingSession(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")

	sc := &Session{
		SessionID: "existing-session",
		UserID:    "local-user",
		CreatedAt: time.Now(),
	}
	sc.LastAccessedAt.Store(time.Now().UnixNano())
	injectSession(reg, sc)

	handler := Middleware(reg)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodGet, "/api/test", nil)
	req.Header.Set(headerSessionID, "existing-session")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	cookies := rec.Result().Cookies()
	for _, c := range cookies {
		if c.Name == cookieSessionID {
			t.Error("should NOT set session cookie when ID came from header")
		}
	}
}

// Under a base path the session cookie has a name of the base path's own
// and is for the whole host, as at the root: a path keeps no cookies apart.
func TestSessionMiddleware_CookieUnderTheBasePath(t *testing.T) {
	t.Parallel()
	for _, tt := range []struct{ suffix, want string }{{"", cookieSessionID}, {"-0a1b2c3d", cookieSessionID + "-0a1b2c3d"}} {
		reg := testRegistryWithKM(t)
		reg.SetCookieSuffix(tt.suffix)
		handler := Middleware(reg)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/test", nil))
		cookies := rec.Result().Cookies()
		if len(cookies) != 1 || cookies[0].Name != tt.want || cookies[0].Path != "/" {
			t.Errorf("suffix %q: cookies %v, want one %s with Path=/", tt.suffix, cookies, tt.want)
		}

		// It reads its own cookie and not another KubeGlass's on the host.
		var got string
		read := Middleware(reg)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if sc := GetSessionFromContext(r.Context()); sc != nil {
				got = sc.SessionID
			}
		}))
		req := httptest.NewRequest(http.MethodGet, "/api/test", nil)
		req.AddCookie(&http.Cookie{Name: tt.want, Value: cookies[0].Value})
		req.AddCookie(&http.Cookie{Name: cookieSessionID + "-ffffffff", Value: "another-kubeglass"})
		read.ServeHTTP(httptest.NewRecorder(), req)
		if got != cookies[0].Value {
			t.Errorf("suffix %q: used session %q, want its own %q", tt.suffix, got, cookies[0].Value)
		}
	}
}

// Two session cookies can only mean another site under the domain set one;
// neither is used, and the request gets a session of its own.
func TestSessionMiddleware_SeveralCookiesAreIgnored(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)
	for _, id := range []string{"planted", "cookie-session"} {
		sc := &Session{SessionID: id, UserID: "local-user", CreatedAt: time.Now()}
		sc.LastAccessedAt.Store(time.Now().UnixNano())
		injectSession(reg, sc)
	}
	var got string
	handler := Middleware(reg)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if sc := GetSessionFromContext(r.Context()); sc != nil {
			got = sc.SessionID
		}
		w.WriteHeader(http.StatusOK)
	}))
	req := httptest.NewRequest(http.MethodGet, "/api/test", nil)
	req.AddCookie(&http.Cookie{Name: cookieSessionID, Value: "planted"})
	req.AddCookie(&http.Cookie{Name: cookieSessionID, Value: "cookie-session"})
	handler.ServeHTTP(httptest.NewRecorder(), req)
	if got == "planted" || got == "cookie-session" {
		t.Errorf("used the session cookie %q of two", got)
	}
}

// Over HTTPS under a base path the cookie is a __Host- one, which another
// host can't set; at the root its name stays what it was. The middleware
// reads the cookie by the same name it sets.
func TestSessionMiddleware_CookieOverHTTPS(t *testing.T) {
	t.Parallel()
	for _, tt := range []struct{ suffix, want string }{
		{"", cookieSessionID},
		{"-0a1b2c3d", "__Host-" + cookieSessionID + "-0a1b2c3d"},
	} {
		reg := testRegistryWithKM(t)
		reg.SetCookieSuffix(tt.suffix)
		var got string
		handler := Middleware(reg)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if sc := GetSessionFromContext(r.Context()); sc != nil {
				got = sc.SessionID
			}
		}))
		req := httptest.NewRequest(http.MethodGet, "https://tools.example.com/kubeglass/api/test", nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		cookies := rec.Result().Cookies()
		if len(cookies) != 1 || cookies[0].Name != tt.want || cookies[0].Path != "/" || !cookies[0].Secure {
			t.Fatalf("suffix %q: cookies %v, want one Secure %s with Path=/", tt.suffix, cookies, tt.want)
		}

		req = httptest.NewRequest(http.MethodGet, "https://tools.example.com/kubeglass/api/test", nil)
		req.AddCookie(&http.Cookie{Name: tt.want, Value: cookies[0].Value})
		handler.ServeHTTP(httptest.NewRecorder(), req)
		if got != cookies[0].Value {
			t.Errorf("suffix %q: read session %q, want %q from %s", tt.suffix, got, cookies[0].Value, tt.want)
		}
	}
}
