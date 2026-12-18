// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package auth

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"
)

func idTokenValidator(t *testing.T, cfg OIDCConfig) (*OIDCValidator, func(map[string]any) string, string) {
	t.Helper()
	priv, pub := testRSAKeyPair(t)
	srv := buildMockOIDCServer(t, pub, "k1")
	t.Cleanup(srv.Close)
	cfg.IssuerURL = srv.URL
	if cfg.Audience == "" {
		cfg.Audience = "kubeglass"
	}
	v, err := NewOIDCValidator(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(v.Close)
	sign := func(claims map[string]any) string { return buildJWTRS256(t, priv, "k1", claims) }
	return v, sign, srv.URL
}

func baseClaims(issuer string) map[string]any {
	now := time.Now()
	return map[string]any{
		"iss": issuer, "sub": "u1", "aud": "kubeglass", "iat": now.Unix(), "exp": now.Add(time.Hour).Unix(),
		"nonce": "n-123", "email": "jane@example.com", "email_verified": true, "groups": []string{"devs"},
	}
}

func TestValidateIDToken(t *testing.T) {
	v, sign, issuer := idTokenValidator(t, OIDCConfig{})
	rules := IDTokenRules{ClientID: "kubeglass", Nonce: "n-123"}

	claims, err := v.ValidateIDToken(context.Background(), sign(baseClaims(issuer)), rules)
	if err != nil {
		t.Fatal(err)
	}
	if claims.Subject != "u1" || !slices.Equal(claims.Groups, []string{"devs"}) {
		t.Errorf("claims = %+v", claims)
	}

	for name, tc := range map[string]struct {
		change func(map[string]any)
		want   error
	}{
		"other audience":            {func(c map[string]any) { c["aud"] = "other-app" }, ErrInvalidAudience},
		"several audiences, no azp": {func(c map[string]any) { c["aud"] = []string{"kubeglass", "other-app"} }, ErrInvalidAudience},
		"azp of another client":     {func(c map[string]any) { c["azp"] = "other-app" }, ErrInvalidAudience},
		"wrong nonce":               {func(c map[string]any) { c["nonce"] = "n-456" }, ErrNonceMismatch},
		"no nonce":                  {func(c map[string]any) { delete(c, "nonce") }, ErrNonceMismatch},
		"no iat":                    {func(c map[string]any) { delete(c, "iat") }, ErrInvalidToken},
		"issued in the future":      {func(c map[string]any) { c["iat"] = time.Now().Add(time.Hour).Unix() }, ErrTokenNotYetValid},
		"expired":                   {func(c map[string]any) { c["exp"] = time.Now().Add(-time.Hour).Unix() }, ErrTokenExpired},
		"other issuer":              {func(c map[string]any) { c["iss"] = "https://evil.example.com" }, ErrInvalidIssuer},
	} {
		c := baseClaims(issuer)
		tc.change(c)
		if _, err := v.ValidateIDToken(context.Background(), sign(c), rules); !errors.Is(err, tc.want) {
			t.Errorf("%s: err = %v, want %v", name, err, tc.want)
		}
	}

	ok := baseClaims(issuer)
	ok["aud"] = []string{"kubeglass", "other-app"}
	ok["azp"] = "kubeglass"
	if _, err := v.ValidateIDToken(context.Background(), sign(ok), rules); err != nil {
		t.Errorf("several audiences with azp=kubeglass: %v", err)
	}
	// A refresh has no nonce to check.
	noNonce := baseClaims(issuer)
	delete(noNonce, "nonce")
	if _, err := v.ValidateIDToken(context.Background(), sign(noNonce), IDTokenRules{ClientID: "kubeglass"}); err != nil {
		t.Errorf("refreshed ID token without nonce: %v", err)
	}
	if _, err := v.ValidateIDToken(context.Background(), sign(baseClaims(issuer)), IDTokenRules{}); !errors.Is(err, ErrInvalidAudience) {
		t.Errorf("no client ID: err = %v", err)
	}
}

func TestIdentityMapping(t *testing.T) {
	v, sign, issuer := idTokenValidator(t, OIDCConfig{UserClaim: "email", UsernamePrefix: "oidc:", GroupsPrefix: "oidc:"})
	c := baseClaims(issuer)
	c["groups"] = []string{"devs", "system:masters"}
	claims, err := v.ValidateToken(context.Background(), sign(c))
	if err != nil {
		t.Fatal(err)
	}
	if claims.Subject != "oidc:jane@example.com" || !slices.Equal(claims.Groups, []string{"oidc:devs", "oidc:system:masters"}) {
		t.Errorf("with prefixes: user %q groups %v", claims.Subject, claims.Groups)
	}

	plain, sign2, issuer2 := idTokenValidator(t, OIDCConfig{UserClaim: "email"})
	c = baseClaims(issuer2)
	c["groups"] = []string{"devs", "system:masters"}
	claims, err = plain.ValidateToken(context.Background(), sign2(c))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(claims.Groups, []string{"devs"}) {
		t.Errorf("groups = %v, want system:masters dropped", claims.Groups)
	}

	for name, change := range map[string]func(map[string]any){
		"unverified email":    func(c map[string]any) { c["email_verified"] = false },
		"system: user":        func(c map[string]any) { c["email"] = "system:admin" },
		"KubeGlass's own":     func(c map[string]any) { c["email"] = "local-user" },
		"no user claim value": func(c map[string]any) { delete(c, "email") },
	} {
		c := baseClaims(issuer2)
		change(c)
		if _, err := plain.ValidateToken(context.Background(), sign2(c)); !errors.Is(err, ErrInvalidToken) {
			t.Errorf("%s: err = %v, want ErrInvalidToken", name, err)
		}
	}
	// email_verified absent is accepted, as the API server does.
	c = baseClaims(issuer2)
	delete(c, "email_verified")
	if _, err := plain.ValidateToken(context.Background(), sign2(c)); err != nil {
		t.Errorf("no email_verified claim: %v", err)
	}
}

func TestRequiredScopes(t *testing.T) {
	v, sign, issuer := idTokenValidator(t, OIDCConfig{RequiredScopes: []string{"kubeglass"}})
	c := baseClaims(issuer)
	if _, err := v.ValidateToken(context.Background(), sign(c)); !errors.Is(err, ErrInvalidToken) {
		t.Errorf("no scope claim: err = %v", err)
	}
	c["scope"] = "openid kubeglass"
	if _, err := v.ValidateToken(context.Background(), sign(c)); err != nil {
		t.Errorf("with the scope: %v", err)
	}
	// ID tokens carry no scopes, so sign-in doesn't require them.
	if _, err := v.ValidateIDToken(context.Background(), sign(baseClaims(issuer)), IDTokenRules{ClientID: "kubeglass", Nonce: "n-123"}); err != nil {
		t.Errorf("ID token: %v", err)
	}
}

func TestIsLoopbackURL(t *testing.T) {
	for raw, want := range map[string]bool{
		"http://127.0.0.1:5556/keys":     true,
		"http://localhost/keys":          true,
		"http://[::1]:8080/":             true,
		"http://localhost.evil.com/keys": false,
		"http://evil.com/?://localhost":  false,
		"https://dex.example.com":        false,
		"ftp://127.0.0.1/":               false,
	} {
		if got := IsLoopbackURL(raw); got != want {
			t.Errorf("IsLoopbackURL(%q) = %v, want %v", raw, got, want)
		}
	}
}

func TestEndpointsFromDiscovery(t *testing.T) {
	v, _, issuer := idTokenValidator(t, OIDCConfig{})
	if v.Issuer() != issuer {
		t.Errorf("Issuer() = %q", v.Issuer())
	}
	// buildMockOIDCServer lists only issuer and jwks_uri.
	if ep := v.Endpoints(); ep.AuthorizationEndpoint != "" || ep.TokenEndpoint != "" {
		t.Errorf("endpoints = %+v, want none", ep)
	}
}
