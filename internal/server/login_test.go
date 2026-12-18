// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/auth/oidctest"
	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/store"
)

func loginTestServer(t *testing.T, cfg *config.AppConfig) *Server {
	t.Helper()
	cs := fake.NewSimpleClientset()
	km := k8s.NewTestKubeManager(cs, nil)
	cfg.DataDir = t.TempDir()
	cfg.Port = 0
	st, err := store.Open(cfg.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	s, err := NewServer(cfg, km, nil, st)
	if err != nil {
		_ = st.Close()
		t.Fatalf("NewServer: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = s.Shutdown(ctx)
	})
	return s
}

func TestNewServer_TokenModeSignsIn(t *testing.T) {
	s := loginTestServer(t, &config.AppConfig{AuthMode: "token"})
	if s.login == nil || s.sessionAuthenticator() == nil {
		t.Fatal("token mode needs sign-in sessions")
	}
	info, err := os.Stat(filepath.Join(s.config.DataDir, "session.key"))
	if err != nil {
		t.Fatalf("no session key generated: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Errorf("session.key mode = %o, want 600", info.Mode().Perm())
	}
}

func TestNewServer_OIDCModeSignsIn(t *testing.T) {
	idp := oidctest.New()
	idp.Start()
	t.Cleanup(idp.Close)
	s := loginTestServer(t, &config.AppConfig{
		AuthMode: "oidc", OIDCIssuerURL: idp.URL, OIDCClientID: "kubeglass",
		OIDCRedirectURL: "http://127.0.0.1:8090/auth/callback", OIDCScopes: "openid email",
		OIDCUserClaim: "email", CORSAllowedOrigins: "https://dashboards.example.com",
	})
	s.registerAuthRoutes()

	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/auth/login?next=/apps", nil))
	if rec.Code != http.StatusFound || !strings.HasPrefix(rec.Header().Get("Location"), idp.URL+"/authorize?") {
		t.Fatalf("/auth/login = %d to %q", rec.Code, rec.Header().Get("Location"))
	}
	rec = httptest.NewRecorder()
	s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/auth/session", nil))
	if !strings.Contains(rec.Body.String(), `"signedIn":false`) || rec.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("/auth/session = %s (Cache-Control %q)", rec.Body.String(), rec.Header().Get("Cache-Control"))
	}
}

// Each sign-in started holds server memory until it ends, so starting
// them is limited per address, as pasting tokens is.
func TestNewServer_SignInStartsAreLimitedPerAddress(t *testing.T) {
	idp := oidctest.New()
	idp.Start()
	t.Cleanup(idp.Close)
	s := loginTestServer(t, &config.AppConfig{
		AuthMode: "oidc", OIDCIssuerURL: idp.URL, OIDCClientID: "kubeglass",
		OIDCRedirectURL: "http://127.0.0.1:8090/auth/callback", OIDCScopes: "openid email", OIDCUserClaim: "email",
	})
	s.registerAuthRoutes()

	limited := false
	for range 50 {
		req := httptest.NewRequest(http.MethodGet, "/auth/login", nil)
		req.RemoteAddr = "203.0.113.7:4000"
		rec := httptest.NewRecorder()
		s.mux.ServeHTTP(rec, req)
		if rec.Code == http.StatusTooManyRequests {
			limited = true
			break
		}
	}
	if !limited {
		t.Fatal("50 sign-ins from one address in a row were all started")
	}
	req := httptest.NewRequest(http.MethodGet, "/auth/login", nil)
	req.RemoteAddr = "198.51.100.9:4000"
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusFound {
		t.Errorf("another address: /auth/login = %d, want 302", rec.Code)
	}
}

// An oidc setup from before browser sign-in (issuer and audience, no
// redirect URI) starts as it did: bearer tokens work, and there are no
// sign-in routes or sessions. /auth/session says sign-in isn't set up,
// unless the request carries a valid bearer token.
func TestNewServer_OIDCBearerOnly(t *testing.T) {
	idp := oidctest.New()
	idp.Start()
	t.Cleanup(idp.Close)
	s := loginTestServer(t, &config.AppConfig{AuthMode: "oidc", OIDCIssuerURL: idp.URL, OIDCAudience: "kubeglass", OIDCUserClaim: "sub"})
	if s.login != nil || s.sessionAuthenticator() != nil {
		t.Fatal("oidc without a redirect URI must not have sign-in sessions")
	}
	if s.oidcValidator == nil {
		t.Fatal("oidc without a redirect URI still checks bearer tokens")
	}
	s.registerAuthRoutes()

	session := func(authorization string) string {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/auth/session", nil)
		if authorization != "" {
			req.Header.Set("Authorization", authorization)
		}
		rec := httptest.NewRecorder()
		s.mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("/auth/session = %d (Cache-Control %q)", rec.Code, rec.Header().Get("Cache-Control"))
		}
		return strings.TrimSpace(rec.Body.String())
	}
	if got, want := session(""), `{"mode":"oidc","signedIn":false,"browserSignIn":false}`; got != want {
		t.Errorf("without a token: /auth/session = %s, want %s", got, want)
	}
	if got, want := session("Bearer "+idp.IDToken("")), `{"mode":"oidc","signedIn":true,"user":"user-1234","browserSignIn":false}`; got != want {
		t.Errorf("with a valid token: /auth/session = %s, want %s", got, want)
	}
	if got := session("Bearer not-a-jwt"); !strings.Contains(got, `"signedIn":false`) {
		t.Errorf("with a bad token: /auth/session = %s, want signed out", got)
	}
	for _, path := range []string{"/auth/login", "/auth/callback?code=x&state=y"} {
		rec := httptest.NewRecorder()
		s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusNotFound {
			t.Errorf("%s = %d, want 404 without browser sign-in", path, rec.Code)
		}
	}

	// The API takes a bearer token, as before, and without one says so.
	api := middleware.AuthMiddleware(context.Background(), middleware.AuthConfig{
		AuthMode: "oidc", Validator: s.oidcValidator, Sessions: s.sessionAuthenticator(),
	})(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(middleware.GetUserID(r.Context())))
	}))
	req := httptest.NewRequest(http.MethodGet, "/api/v1/namespaces", nil)
	req.Header.Set("Authorization", "Bearer "+idp.IDToken(""))
	rec := httptest.NewRecorder()
	api.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Body.String() != "user-1234" {
		t.Errorf("with a bearer token: %d %q, want 200 as user-1234", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	api.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/namespaces", nil))
	if rec.Code != http.StatusUnauthorized || strings.Contains(rec.Body.String(), "sign_in_required") {
		t.Errorf("without a token: %d %s, want 401 that doesn't ask to sign in", rec.Code, rec.Body.String())
	}
}

func TestNewServer_LocalModeHasNoSessions(t *testing.T) {
	s := loginTestServer(t, &config.AppConfig{AuthMode: "local"})
	if s.login != nil || s.sessionAuthenticator() != nil {
		t.Error("local mode has no sign-in sessions")
	}
}

func TestIsBackendPath_Auth(t *testing.T) {
	t.Parallel()
	if !isBackendPath("/auth/whatever") || !isBackendPath("/auth") || isBackendPath("/authors") || isBackendPath("/sign-in") {
		t.Error("/auth/ is the server's; /sign-in and /authors are the UI's")
	}
}
