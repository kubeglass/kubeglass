// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package auth

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// Helper: create an RSA-signed JWT for testing.

// testRSAKeyPair generates a 2048-bit RSA key pair for test use.
func testRSAKeyPair(t *testing.T) (*rsa.PrivateKey, *rsa.PublicKey) {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("failed to generate RSA key: %v", err)
	}
	return priv, &priv.PublicKey
}

// testECKeyPair generates a P-256 ECDSA key pair for test use.
func testECKeyPair(t *testing.T) (*ecdsa.PrivateKey, *ecdsa.PublicKey) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("failed to generate EC key: %v", err)
	}
	return priv, &priv.PublicKey
}

// b64url encodes bytes as base64url without padding.
func b64url(data []byte) string {
	return base64.RawURLEncoding.EncodeToString(data)
}

// buildJWTRS256 constructs a properly signed RS256 JWT with the given claims.
func buildJWTRS256(t *testing.T, key *rsa.PrivateKey, kid string, claims map[string]any) string {
	t.Helper()

	header := map[string]string{
		"alg": "RS256",
		"typ": "JWT",
		"kid": kid,
	}
	headerJSON, _ := json.Marshal(header)
	claimsJSON, _ := json.Marshal(claims)

	headerB64 := b64url(headerJSON)
	payloadB64 := b64url(claimsJSON)

	signedInput := headerB64 + "." + payloadB64
	h := sha256.Sum256([]byte(signedInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, h[:])
	if err != nil {
		t.Fatalf("failed to sign JWT: %v", err)
	}

	return headerB64 + "." + payloadB64 + "." + b64url(sig)
}

// buildMockOIDCServer creates a test OIDC discovery + JWKS server.
func buildMockOIDCServer(t *testing.T, rsaPub *rsa.PublicKey, kid string) *httptest.Server {
	t.Helper()

	mux := http.NewServeMux()

	mux.HandleFunc("/keys", func(w http.ResponseWriter, r *http.Request) {
		nBytes := rsaPub.N.Bytes()
		eBytes := big.NewInt(int64(rsaPub.E)).Bytes()

		jwks := map[string]any{
			"keys": []map[string]any{
				{
					"kty": "RSA",
					"kid": kid,
					"use": "sig",
					"alg": "RS256",
					"n":   b64url(nBytes),
					"e":   b64url(eBytes),
				},
			},
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(jwks)
	})

	srv := httptest.NewServer(mux)

	// Discovery endpoint - must reference the JWKS URL on the same server.
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		disco := map[string]string{
			"issuer":   srv.URL,
			"jwks_uri": srv.URL + "/keys",
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(disco)
	})

	return srv
}

// base64URLDecode tests

func TestBase64URLDecode(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		input   string
		want    string
		wantErr bool
	}{
		{"standard padding", b64url([]byte("hello")), "hello", false},
		{"no padding needed", b64url([]byte("ab")), "ab", false},
		{"single pad", b64url([]byte("abc")), "abc", false},
		{"empty string", "", "", false},
		{"invalid chars", "!!!invalid!!!", "", true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got, err := base64URLDecode(tt.input)
			if (err != nil) != tt.wantErr {
				t.Errorf("base64URLDecode(%q) error = %v, wantErr %v", tt.input, err, tt.wantErr)
				return
			}
			if !tt.wantErr && string(got) != tt.want {
				t.Errorf("base64URLDecode(%q) = %q, want %q", tt.input, string(got), tt.want)
			}
		})
	}
}

// extractAudience tests

func TestExtractAudience(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		claims map[string]any
		want   int // expected length
	}{
		{"single string aud", map[string]any{"aud": "kubeglass"}, 1},
		{"array aud", map[string]any{"aud": []any{"a", "b"}}, 2},
		{"missing aud", map[string]any{}, 0},
		{"numeric aud ignored", map[string]any{"aud": 42}, 0},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := extractAudience(tt.claims)
			if len(got) != tt.want {
				t.Errorf("extractAudience() len = %d, want %d", len(got), tt.want)
			}
		})
	}
}

// extractStringClaim tests

func TestExtractStringClaim(t *testing.T) {
	t.Parallel()

	claims := map[string]any{
		"sub":   "user123",
		"email": "user@example.com",
		"num":   42,
	}

	tests := []struct {
		name string
		key  string
		want string
	}{
		{"existing string claim", "sub", "user123"},
		{"missing claim", "missing", ""},
		{"non-string claim", "num", ""},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := extractStringClaim(claims, tt.key)
			if got != tt.want {
				t.Errorf("extractStringClaim(%q) = %q, want %q", tt.key, got, tt.want)
			}
		})
	}
}

// extractStringSliceClaim tests

func TestExtractStringSliceClaim(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		claims map[string]any
		key    string
		want   int
	}{
		{"array of strings", map[string]any{"groups": []any{"admin", "dev"}}, "groups", 2},
		{"single string", map[string]any{"groups": "admin"}, "groups", 1},
		{"missing", map[string]any{}, "groups", 0},
		{"empty array", map[string]any{"groups": []any{}}, "groups", 0},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := extractStringSliceClaim(tt.claims, tt.key)
			if len(got) != tt.want {
				t.Errorf("extractStringSliceClaim() len = %d, want %d", len(got), tt.want)
			}
		})
	}
}

// extractScopes tests

func TestExtractScopes(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		claims map[string]any
		want   int
	}{
		{"space-delimited scope", map[string]any{"scope": "openid profile email"}, 3},
		{"scp array", map[string]any{"scp": []any{"openid", "profile"}}, 2},
		{"no scope", map[string]any{}, 0},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := extractScopes(tt.claims)
			if len(got) != tt.want {
				t.Errorf("extractScopes() len = %d, want %d", len(got), tt.want)
			}
		})
	}
}

// containsString tests

func TestContainsString(t *testing.T) {
	t.Parallel()

	if !containsString([]string{"a", "b", "c"}, "b") {
		t.Error("containsString should find 'b'")
	}
	if containsString([]string{"a", "b"}, "x") {
		t.Error("containsString should not find 'x'")
	}
	if containsString(nil, "x") {
		t.Error("containsString on nil should return false")
	}
}

// OIDCConfig validation tests

func TestNewOIDCValidator_RequiresIssuerURL(t *testing.T) {
	t.Parallel()
	_, err := NewOIDCValidator(context.Background(), OIDCConfig{
		Audience: "test",
	})
	if err == nil {
		t.Error("expected error for empty IssuerURL")
	}
}

func TestNewOIDCValidator_RequiresAudience(t *testing.T) {
	t.Parallel()
	_, err := NewOIDCValidator(context.Background(), OIDCConfig{
		IssuerURL: "https://example.com",
	})
	if err == nil {
		t.Error("expected error for empty Audience")
	}
}

func TestNewOIDCValidator_SkipAudienceCheck(t *testing.T) {
	t.Parallel()
	// Should fail on discovery, not on audience check.
	_, err := NewOIDCValidator(context.Background(), OIDCConfig{
		IssuerURL:         "https://nonexistent.invalid",
		SkipAudienceCheck: true,
	})
	if err == nil {
		t.Error("expected error (discovery should fail)")
	}
}

// parseRSAJWK tests

func TestParseRSAJWK(t *testing.T) {
	t.Parallel()

	_, pub := testRSAKeyPair(t)

	key := jwkKey{
		KeyType: "RSA",
		KeyID:   "test-kid",
		N:       b64url(pub.N.Bytes()),
		E:       b64url(big.NewInt(int64(pub.E)).Bytes()),
	}

	parsed, alg, err := parseRSAJWK(key)
	if err != nil {
		t.Fatalf("parseRSAJWK failed: %v", err)
	}
	if alg != "RS256" {
		t.Errorf("alg = %q, want RS256", alg)
	}
	if parsed.N.Cmp(pub.N) != 0 {
		t.Error("parsed modulus doesn't match")
	}
}

func TestParseRSAJWK_MissingParams(t *testing.T) {
	t.Parallel()

	_, _, err := parseRSAJWK(jwkKey{KeyType: "RSA"})
	if err == nil {
		t.Error("expected error for missing N and E")
	}
}

// parseECJWK tests

func TestParseECJWK(t *testing.T) {
	t.Parallel()

	_, pub := testECKeyPair(t)
	point, err := pub.Bytes() // 0x04 || X || Y
	if err != nil {
		t.Fatal(err)
	}

	key := jwkKey{
		KeyType: "EC",
		KeyID:   "ec-kid",
		Curve:   "P-256",
		X:       b64url(point[1:33]),
		Y:       b64url(point[33:]),
	}

	parsed, alg, err := parseECJWK(key)
	if err != nil {
		t.Fatalf("parseECJWK failed: %v", err)
	}
	if alg != "ES256" {
		t.Errorf("alg = %q, want ES256", alg)
	}
	if !parsed.Equal(pub) {
		t.Error("parsed EC key doesn't match")
	}

	// A point that is not on the curve must be rejected (invalid-curve attack).
	key.Y = key.X
	if _, _, err := parseECJWK(key); err == nil {
		t.Error("parseECJWK accepted a point that is not on the curve")
	}
}

func TestParseECJWK_MissingParams(t *testing.T) {
	t.Parallel()

	_, _, err := parseECJWK(jwkKey{KeyType: "EC"})
	if err == nil {
		t.Error("expected error for missing EC params")
	}
}

func TestParseECJWK_UnsupportedCurve(t *testing.T) {
	t.Parallel()

	_, _, err := parseECJWK(jwkKey{
		KeyType: "EC",
		Curve:   "P-999",
		X:       b64url([]byte{1}),
		Y:       b64url([]byte{1}),
	})
	if err == nil {
		t.Error("expected error for unsupported curve")
	}
}

// Full integration test: OIDC discovery + JWKS + token validation

func TestOIDCValidator_FullFlow(t *testing.T) {
	t.Parallel()

	// Generate RSA key pair.
	privKey, pubKey := testRSAKeyPair(t)
	kid := "test-key-1"

	// Start a mock OIDC server.
	srv := buildMockOIDCServer(t, pubKey, kid)
	defer srv.Close()

	// Create the validator targeting our mock server.
	validator, err := NewOIDCValidator(context.Background(), OIDCConfig{
		IssuerURL:              srv.URL,
		Audience:               "kubeglass",
		JWKSRefreshInterval:    1 * time.Hour, // Don't refresh during test.
		JWKSForceFetchCooldown: 1 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewOIDCValidator failed: %v", err)
	}
	defer validator.Close()

	// Build a valid JWT.
	now := time.Now()
	claims := map[string]any{
		"iss":    srv.URL,
		"aud":    "kubeglass",
		"sub":    "user@example.com",
		"email":  "user@example.com",
		"groups": []string{"admin", "dev"},
		"exp":    float64(now.Add(1 * time.Hour).Unix()),
		"iat":    float64(now.Unix()),
		"nbf":    float64(now.Add(-1 * time.Minute).Unix()),
	}

	token := buildJWTRS256(t, privKey, kid, claims)

	result, err := validator.ValidateToken(context.Background(), token)
	if err != nil {
		t.Fatalf("ValidateToken failed: %v", err)
	}

	if result.Subject != "user@example.com" {
		t.Errorf("Subject = %q, want %q", result.Subject, "user@example.com")
	}
	if result.Email != "user@example.com" {
		t.Errorf("Email = %q, want %q", result.Email, "user@example.com")
	}
	if len(result.Groups) != 2 {
		t.Errorf("Groups len = %d, want 2", len(result.Groups))
	}
}

// TestOIDCValidator_ExpiredToken verifies that expired tokens are rejected.
func TestOIDCValidator_ExpiredToken(t *testing.T) {
	t.Parallel()

	privKey, pubKey := testRSAKeyPair(t)
	kid := "test-key-2"
	srv := buildMockOIDCServer(t, pubKey, kid)
	defer srv.Close()

	validator, err := NewOIDCValidator(context.Background(), OIDCConfig{
		IssuerURL:              srv.URL,
		Audience:               "kubeglass",
		JWKSRefreshInterval:    1 * time.Hour,
		JWKSForceFetchCooldown: 1 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewOIDCValidator failed: %v", err)
	}
	defer validator.Close()

	// Build an expired JWT (expired 10 minutes ago).
	claims := map[string]any{
		"iss": srv.URL,
		"aud": "kubeglass",
		"sub": "user@example.com",
		"exp": float64(time.Now().Add(-10 * time.Minute).Unix()),
	}
	token := buildJWTRS256(t, privKey, kid, claims)

	_, err = validator.ValidateToken(context.Background(), token)
	if err == nil {
		t.Fatal("expected error for expired token")
	}
	if !isOrWraps(err, ErrTokenExpired) {
		t.Errorf("expected ErrTokenExpired, got: %v", err)
	}
}

// TestOIDCValidator_WrongAudience verifies audience mismatch is rejected.
func TestOIDCValidator_WrongAudience(t *testing.T) {
	t.Parallel()

	privKey, pubKey := testRSAKeyPair(t)
	kid := "test-key-3"
	srv := buildMockOIDCServer(t, pubKey, kid)
	defer srv.Close()

	validator, err := NewOIDCValidator(context.Background(), OIDCConfig{
		IssuerURL:              srv.URL,
		Audience:               "kubeglass",
		JWKSRefreshInterval:    1 * time.Hour,
		JWKSForceFetchCooldown: 1 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewOIDCValidator failed: %v", err)
	}
	defer validator.Close()

	claims := map[string]any{
		"iss": srv.URL,
		"aud": "wrong-audience",
		"sub": "user@example.com",
		"exp": float64(time.Now().Add(1 * time.Hour).Unix()),
	}
	token := buildJWTRS256(t, privKey, kid, claims)

	_, err = validator.ValidateToken(context.Background(), token)
	if err == nil {
		t.Fatal("expected error for wrong audience")
	}
	if !isOrWraps(err, ErrInvalidAudience) {
		t.Errorf("expected ErrInvalidAudience, got: %v", err)
	}
}

// TestOIDCValidator_WrongIssuer verifies issuer mismatch is rejected.
func TestOIDCValidator_WrongIssuer(t *testing.T) {
	t.Parallel()

	privKey, pubKey := testRSAKeyPair(t)
	kid := "test-key-4"
	srv := buildMockOIDCServer(t, pubKey, kid)
	defer srv.Close()

	validator, err := NewOIDCValidator(context.Background(), OIDCConfig{
		IssuerURL:              srv.URL,
		Audience:               "kubeglass",
		JWKSRefreshInterval:    1 * time.Hour,
		JWKSForceFetchCooldown: 1 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewOIDCValidator failed: %v", err)
	}
	defer validator.Close()

	claims := map[string]any{
		"iss": "https://evil-issuer.com",
		"aud": "kubeglass",
		"sub": "user@example.com",
		"exp": float64(time.Now().Add(1 * time.Hour).Unix()),
	}
	token := buildJWTRS256(t, privKey, kid, claims)

	_, err = validator.ValidateToken(context.Background(), token)
	if err == nil {
		t.Fatal("expected error for wrong issuer")
	}
	if !isOrWraps(err, ErrInvalidIssuer) {
		t.Errorf("expected ErrInvalidIssuer, got: %v", err)
	}
}

// Some providers (Auth0) name themselves with a trailing slash, in their
// discovery document and in the tokens' iss. The token's iss must equal
// the issuer as discovery gives it, slash included, whichever way the
// issuer URL was configured.
func TestOIDCValidator_IssuerWithTrailingSlash(t *testing.T) {
	t.Parallel()
	privKey, pubKey := testRSAKeyPair(t)
	kid := "test-key-slash"
	srv := buildMockOIDCServer(t, pubKey, kid)
	defer srv.Close()
	issuer := srv.URL + "/"
	slashed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{"issuer": issuer, "jwks_uri": srv.URL + "/keys"})
			return
		}
		http.NotFound(w, r)
	}))
	defer slashed.Close()
	issuer = slashed.URL + "/"

	for _, configured := range []string{issuer, slashed.URL} {
		validator, err := NewOIDCValidator(context.Background(), OIDCConfig{
			IssuerURL:              configured,
			Audience:               "kubeglass",
			JWKSRefreshInterval:    time.Hour,
			JWKSForceFetchCooldown: time.Second,
		})
		if err != nil {
			t.Fatalf("configured %q: %v", configured, err)
		}
		if validator.Issuer() != issuer {
			t.Errorf("configured %q: Issuer() = %q, want %q as discovered", configured, validator.Issuer(), issuer)
		}
		token := func(iss string) string {
			return buildJWTRS256(t, privKey, kid, map[string]any{
				"iss": iss, "aud": "kubeglass", "sub": "user@example.com",
				"exp": float64(time.Now().Add(time.Hour).Unix()),
			})
		}
		if _, err := validator.ValidateToken(context.Background(), token(issuer)); err != nil {
			t.Errorf("configured %q: a token from %q was refused: %v", configured, issuer, err)
		}
		if _, err := validator.ValidateToken(context.Background(), token(slashed.URL)); !isOrWraps(err, ErrInvalidIssuer) {
			t.Errorf("configured %q: iss without the slash: err = %v, want ErrInvalidIssuer", configured, err)
		}
		validator.Close()
	}
}

// TestOIDCValidator_MalformedToken verifies malformed tokens are rejected.
func TestOIDCValidator_MalformedToken(t *testing.T) {
	t.Parallel()

	_, pubKey := testRSAKeyPair(t)
	kid := "test-key-5"
	srv := buildMockOIDCServer(t, pubKey, kid)
	defer srv.Close()

	validator, err := NewOIDCValidator(context.Background(), OIDCConfig{
		IssuerURL:              srv.URL,
		Audience:               "kubeglass",
		JWKSRefreshInterval:    1 * time.Hour,
		JWKSForceFetchCooldown: 1 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewOIDCValidator failed: %v", err)
	}
	defer validator.Close()

	tests := []struct {
		name  string
		token string
	}{
		{"empty string", ""},
		{"single segment", "abc"},
		{"two segments", "abc.def"},
		{"not base64", "!!!.@@@.###"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			_, err := validator.ValidateToken(context.Background(), tt.token)
			if err == nil {
				t.Error("expected error for malformed token")
			}
		})
	}
}

// TestOIDCValidator_UnknownKid verifies tokens with unknown kid are rejected.
func TestOIDCValidator_UnknownKid(t *testing.T) {
	t.Parallel()

	privKey, pubKey := testRSAKeyPair(t)
	srv := buildMockOIDCServer(t, pubKey, "server-kid")
	defer srv.Close()

	validator, err := NewOIDCValidator(context.Background(), OIDCConfig{
		IssuerURL:              srv.URL,
		Audience:               "kubeglass",
		JWKSRefreshInterval:    1 * time.Hour,
		JWKSForceFetchCooldown: 1 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewOIDCValidator failed: %v", err)
	}
	defer validator.Close()

	// Sign with a different kid than what the server knows.
	claims := map[string]any{
		"iss": srv.URL,
		"aud": "kubeglass",
		"sub": "user@example.com",
		"exp": float64(time.Now().Add(1 * time.Hour).Unix()),
	}
	token := buildJWTRS256(t, privKey, "unknown-kid", claims)

	_, err = validator.ValidateToken(context.Background(), token)
	if err == nil {
		t.Fatal("expected error for unknown kid")
	}
	if !isOrWraps(err, ErrKeyNotFound) {
		t.Errorf("expected ErrKeyNotFound, got: %v", err)
	}
}

// TestOIDCValidator_Close is idempotent.
func TestOIDCValidator_CloseIdempotent(t *testing.T) {
	t.Parallel()

	_, pubKey := testRSAKeyPair(t)
	kid := "test-key-close"
	srv := buildMockOIDCServer(t, pubKey, kid)
	defer srv.Close()

	validator, err := NewOIDCValidator(context.Background(), OIDCConfig{
		IssuerURL:              srv.URL,
		Audience:               "kubeglass",
		JWKSRefreshInterval:    1 * time.Hour,
		JWKSForceFetchCooldown: 1 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewOIDCValidator failed: %v", err)
	}

	// Calling Close twice should not panic.
	validator.Close()
	validator.Close()
}

// isOrWraps checks if err is or wraps target using errors.Is.
func isOrWraps(err, target error) bool {
	return errors.Is(err, target)
}

// ES384 / ES512 signature verification tests.

func TestVerifyES384_RoundTrip(t *testing.T) {
	t.Parallel()

	priv, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if err != nil {
		t.Fatalf("generate P-384 key: %v", err)
	}

	input := []byte("header.payload")
	h := sha384(input)
	r, s, err := ecdsa.Sign(rand.Reader, priv, h[:])
	if err != nil {
		t.Fatalf("sign: %v", err)
	}

	sig := padBigInt(r, 48)
	sig = append(sig, padBigInt(s, 48)...)

	if err := verifyES384(&priv.PublicKey, input, sig); err != nil {
		t.Fatalf("verifyES384 failed: %v", err)
	}
}

func TestVerifyES512_RoundTrip(t *testing.T) {
	t.Parallel()

	priv, err := ecdsa.GenerateKey(elliptic.P521(), rand.Reader)
	if err != nil {
		t.Fatalf("generate P-521 key: %v", err)
	}

	input := []byte("header.payload")
	h := sha512sum(input)
	r, s, err := ecdsa.Sign(rand.Reader, priv, h[:])
	if err != nil {
		t.Fatalf("sign: %v", err)
	}

	sig := padBigInt(r, 66)
	sig = append(sig, padBigInt(s, 66)...)

	if err := verifyES512(&priv.PublicKey, input, sig); err != nil {
		t.Fatalf("verifyES512 failed: %v", err)
	}
}

func TestVerifyES384_WrongKey(t *testing.T) {
	t.Parallel()

	priv, _ := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	other, _ := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)

	input := []byte("data")
	h := sha384(input)
	r, s, _ := ecdsa.Sign(rand.Reader, priv, h[:])

	sig := padBigInt(r, 48)
	sig = append(sig, padBigInt(s, 48)...)

	if err := verifyES384(&other.PublicKey, input, sig); err == nil {
		t.Fatal("expected verification to fail with wrong key")
	}
}

func TestVerifyES512_WrongLength(t *testing.T) {
	t.Parallel()

	priv, _ := ecdsa.GenerateKey(elliptic.P521(), rand.Reader)
	if err := verifyES512(&priv.PublicKey, []byte("data"), []byte("short")); err == nil {
		t.Fatal("expected error for wrong signature length")
	}
}

func TestVerifySignature_AllAlgorithms(t *testing.T) {
	t.Parallel()

	t.Run("unsupported", func(t *testing.T) {
		t.Parallel()
		err := verifySignature("RS384", nil, nil, nil)
		if err == nil {
			t.Fatal("expected error for unsupported algorithm")
		}
	})
}

// sha384 computes SHA-384 hash for test use.
func sha384(data []byte) [48]byte {
	return sha384sum(data)
}

func sha384sum(data []byte) [48]byte {
	var h [48]byte
	s := crypto.SHA384.New()
	s.Write(data)
	copy(h[:], s.Sum(nil))
	return h
}

func sha512sum(data []byte) [64]byte {
	var h [64]byte
	s := crypto.SHA512.New()
	s.Write(data)
	copy(h[:], s.Sum(nil))
	return h
}

// padBigInt pads a big.Int to exactly size bytes, big-endian.
func padBigInt(n *big.Int, size int) []byte {
	b := n.Bytes()
	if len(b) >= size {
		return b[:size]
	}
	pad := make([]byte, size)
	copy(pad[size-len(b):], b)
	return pad
}

// An RSA key under 2048 bits is below NIST's minimum through 2030, so
// parseRSAJWK refuses it; Go's crypto/rsa alone would accept one from 1024
// bits.
func TestParseRSAJWK_RefusesKeysUnder2048Bits(t *testing.T) {
	t.Parallel()

	e := b64url(big.NewInt(65537).Bytes())
	modulus := func(bits int) string {
		n := new(big.Int).Lsh(big.NewInt(1), uint(bits-1))
		return b64url(n.Or(n, big.NewInt(1)).Bytes())
	}
	for _, bits := range []int{512, 1024, 2047} {
		if _, _, err := parseRSAJWK(jwkKey{KeyType: "RSA", N: modulus(bits), E: e}); err == nil {
			t.Errorf("a %d-bit key was accepted", bits)
		}
	}
	for _, bits := range []int{2048, 4096} {
		if _, _, err := parseRSAJWK(jwkKey{KeyType: "RSA", N: modulus(bits), E: e}); err != nil {
			t.Errorf("a %d-bit key was refused: %v", bits, err)
		}
	}
}

// A provider that publishes a 1024-bit key next to a 2048-bit one: a token
// signed with the 1024-bit key is refused and one signed with the other
// still signs the user in.
func TestOIDCValidator_RefusesTokenFromA1024BitKey(t *testing.T) {
	t.Parallel()

	weak, err := rsa.GenerateKey(rand.Reader, 1024)
	if err != nil {
		t.Fatalf("generate 1024-bit key: %v", err)
	}
	strong, _ := testRSAKeyPair(t)

	jwk := func(kid string, pub *rsa.PublicKey) map[string]any {
		return map[string]any{
			"kty": "RSA", "kid": kid, "use": "sig", "alg": "RS256",
			"n": b64url(pub.N.Bytes()), "e": b64url(big.NewInt(int64(pub.E)).Bytes()),
		}
	}
	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)
	defer srv.Close()
	mux.HandleFunc("/keys", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]any{
			jwk("weak", &weak.PublicKey), jwk("strong", &strong.PublicKey),
		}})
	})
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"issuer": srv.URL, "jwks_uri": srv.URL + "/keys"})
	})

	validator, err := NewOIDCValidator(context.Background(), OIDCConfig{
		IssuerURL:              srv.URL,
		Audience:               "kubeglass",
		JWKSRefreshInterval:    time.Hour,
		JWKSForceFetchCooldown: time.Second,
	})
	if err != nil {
		t.Fatalf("NewOIDCValidator: %v", err)
	}
	defer validator.Close()

	now := time.Now()
	claims := map[string]any{
		"iss": srv.URL, "aud": "kubeglass", "sub": "user@example.com",
		"exp": float64(now.Add(time.Hour).Unix()), "iat": float64(now.Unix()),
	}
	if _, err := validator.ValidateToken(context.Background(), buildJWTRS256(t, weak, "weak", claims)); err == nil {
		t.Error("a token signed with a 1024-bit key was accepted")
	}
	got, err := validator.ValidateToken(context.Background(), buildJWTRS256(t, strong, "strong", claims))
	if err != nil {
		t.Fatalf("a token signed with the 2048-bit key was refused: %v", err)
	}
	if got.Subject != "user@example.com" {
		t.Errorf("Subject = %q, want user@example.com", got.Subject)
	}
}
