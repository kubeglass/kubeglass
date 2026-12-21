// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package auth

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/util"
)

// devMode is a compile-time flag set to "true" via ldflags in development
// builds. This controls whether unsafe OIDC validation bypasses
// (SkipIssuerCheck, SkipAudienceCheck) are permitted.
//
// Unlike an environment variable, a compile-time flag cannot be toggled at
// runtime by an attacker with env-var access, making it safer for gating
// security-critical overrides.
//
// Build with: -ldflags "-X github.com/kubeglass/kubeglass/internal/auth.devMode=true"
var devMode string // "true" enables dev-only features; any other value = production

// DevMode reports whether this is a development build (see devMode).
func DevMode() bool { return devMode == "true" }

// Configuration

// OIDCConfig holds all OIDC-related settings required to initialize an
// [OIDCValidator]. It is intended to be populated from the application's main
// configuration ([config.AppConfig]) at startup.
//
// Required fields: IssuerURL and Audience. All other fields have sensible
// defaults that are applied by [NewOIDCValidator] when zero-valued.
type OIDCConfig struct {
	// IssuerURL is the OIDC provider's issuer identifier (e.g.,
	// "https://accounts.google.com" or "https://dex.example.com"). The
	// validator appends "/.well-known/openid-configuration" to discover
	// endpoints. REQUIRED.
	IssuerURL string

	// Audience is the expected "aud" claim in incoming JWTs. This is
	// typically the OAuth2 client ID configured for KubeGlass. REQUIRED
	// unless SkipAudienceCheck is true.
	Audience string

	// UserClaim is the JWT claim used to extract the authenticated user's
	// identity. Common values: "sub", "email", "preferred_username".
	// Default: "sub".
	UserClaim string

	// GroupsClaim is the JWT claim used to extract group memberships.
	// Default: "groups".
	GroupsClaim string

	// UsernamePrefix and GroupsPrefix are put in front of the user name and
	// of each group, like the API server's --oidc-username-prefix and
	// --oidc-groups-prefix, so RoleBindings written for kubectl's OIDC users
	// match KubeGlass's users too. Empty means no prefix.
	UsernamePrefix string
	GroupsPrefix   string

	// RequiredScopes is an optional list of OAuth2 scopes that MUST be
	// present in the token's "scope" or "scp" claim for it to be accepted.
	// Leave empty to skip scope enforcement.
	RequiredScopes []string

	// JWKSRefreshInterval controls how often the background goroutine
	// refreshes the JWKS key set from the provider. Default: 5 minutes.
	JWKSRefreshInterval time.Duration

	// JWKSForceFetchCooldown is the minimum interval between two on-demand
	// JWKS fetches triggered by a cache-miss on a key ID. This prevents a
	// malicious client from causing excessive outbound requests by sending
	// tokens with random "kid" values. Default: 30 seconds.
	JWKSForceFetchCooldown time.Duration

	// SkipIssuerCheck disables validation of the "iss" claim. This is
	// occasionally needed for development setups with mismatched issuer URLs
	// (e.g., internal vs. external DNS). NEVER enable in production.
	SkipIssuerCheck bool

	// SkipAudienceCheck disables validation of the "aud" claim. Use with
	// extreme caution - accepting tokens intended for other audiences is a
	// security risk.
	SkipAudienceCheck bool

	// ClockSkew is the maximum allowed clock difference between the validator
	// and the OIDC provider when checking temporal claims (exp, nbf). Tokens
	// within this window are still accepted. Default: 5 seconds.
	ClockSkew time.Duration
}

// Claims

// Claims represents the validated identity extracted from a JWT after
// successful verification. It is injected into the request context by the
// authentication middleware.
type Claims struct {
	// Subject is the unique user identifier from the configured UserClaim
	// (defaults to the "sub" claim).
	Subject string

	// Email is the user's email address, extracted from the "email" claim
	// if present. May be empty.
	Email string

	// Groups contains the group memberships extracted from the configured
	// GroupsClaim (defaults to "groups"). May be nil if the claim is absent.
	Groups []string

	// ExpiresAt is the token's expiration time (from the "exp" claim).
	ExpiresAt time.Time

	// IssuedAt is the time the token was issued (from the "iat" claim).
	// May be zero if the claim is absent.
	IssuedAt time.Time

	// Issuer is the "iss" claim value identifying the OIDC provider.
	Issuer string

	// Audience contains the "aud" claim value(s). The JWT spec allows this
	// to be a single string or an array of strings.
	Audience []string

	// Raw contains all claims from the JWT payload as a generic map,
	// allowing access to non-standard or provider-specific claims.
	Raw map[string]any
}

// jwtHeader represents the JOSE header of a JWT. Only the fields relevant
// to signature verification are parsed.
type jwtHeader struct {
	Algorithm string `json:"alg"` // e.g., "RS256", "ES256"
	KeyID     string `json:"kid"` // Key ID for JWKS lookup
	Type      string `json:"typ"` // Usually "JWT"
}

// oidcDiscovery represents the subset of the OpenID Connect Discovery
// document that we need.
type oidcDiscovery struct {
	Issuer  string `json:"issuer"`
	JWKSURI string `json:"jwks_uri"`
	ProviderEndpoints
}

// ProviderEndpoints are the endpoints and features the provider's discovery
// document lists for signing people in with the authorization code flow.
type ProviderEndpoints struct {
	AuthorizationEndpoint string `json:"authorization_endpoint"`
	TokenEndpoint         string `json:"token_endpoint"`
	// EndSessionEndpoint is set when the provider supports RP-initiated
	// logout (OpenID Connect RP-Initiated Logout 1.0).
	EndSessionEndpoint string `json:"end_session_endpoint"`
	// TokenEndpointAuthMethods lists how clients may authenticate at the
	// token endpoint; empty means client_secret_basic (RFC 8414).
	TokenEndpointAuthMethods []string `json:"token_endpoint_auth_methods_supported"`
	// CodeChallengeMethods lists the PKCE methods the provider supports.
	CodeChallengeMethods []string `json:"code_challenge_methods_supported"`
	// ResponseIssParameter is true when the provider adds iss to the
	// authorization response (RFC 9207).
	ResponseIssParameter bool `json:"authorization_response_iss_parameter_supported"`
}

// jwksResponse is the JSON structure returned by a JWKS endpoint.
type jwksResponse struct {
	Keys []jwkKey `json:"keys"`
}

// jwkKey represents a single JSON Web Key. We support RSA and EC key types.
type jwkKey struct {
	KeyType   string `json:"kty"` // "RSA" or "EC"
	KeyID     string `json:"kid"` // Key ID
	Algorithm string `json:"alg"` // Algorithm hint (optional in spec)
	Use       string `json:"use"` // "sig" for signing keys

	// RSA parameters (present when kty=RSA)
	N string `json:"n"` // Modulus (base64url)
	E string `json:"e"` // Exponent (base64url)

	// EC parameters (present when kty=EC)
	Curve string `json:"crv"` // "P-256", "P-384", "P-521"
	X     string `json:"x"`   // X coordinate (base64url)
	Y     string `json:"y"`   // Y coordinate (base64url)
}

// TokenValidator defines the interface for validating bearer tokens and
// extracting identity claims. The primary implementation is [OIDCValidator],
// but the interface enables easy substitution of mock validators in tests or
// alternative token validation backends (e.g., opaque token introspection).
type TokenValidator interface {
	// ValidateToken parses and validates a raw bearer token string, returning
	// the extracted [Claims] on success. Implementations must perform full
	// cryptographic verification and claim validation before returning.
	ValidateToken(ctx context.Context, token string) (*Claims, error)
}

// Compile-time interface compliance check.
var _ TokenValidator = (*OIDCValidator)(nil)

// OIDCValidator

// OIDCValidator validates OIDC JWT tokens using the provider's published
// JWKS (JSON Web Key Set). It is safe for concurrent use by multiple
// goroutines.
//
// OIDCValidator implements the [TokenValidator] interface.
type OIDCValidator struct {
	config OIDCConfig

	// jwksCache maps key IDs (kid) to parsed public keys (either *rsa.PublicKey
	// or *ecdsa.PublicKey). Protected by jwksMu.
	jwksCache map[string]cachedKey
	jwksMu    sync.RWMutex

	// jwksURI is the URL of the provider's JWKS endpoint, discovered from
	// the .well-known/openid-configuration document.
	jwksURI string

	// endpoints are the provider's sign-in endpoints from the same document.
	endpoints ProviderEndpoints

	// issuer is the provider's issuer as the same document gives it, which
	// a token's iss must equal exactly: some (Auth0) end it with a slash.
	issuer string

	// lastForceFetch records the time of the last on-demand JWKS fetch,
	// used to enforce the cooldown period. Protected by jwksMu.
	lastForceFetch time.Time

	// httpClient is used for all outbound HTTP requests (discovery, JWKS).
	// It has a reasonable timeout to prevent hanging on unresponsive providers.
	httpClient *http.Client

	// logger is a zerolog logger scoped to the OIDC validator for structured
	// logging with consistent context fields.
	logger zerolog.Logger

	// stopCtx is canceled by Close() to signal the background refresh
	// goroutine to exit and to cancel any in-flight outbound HTTP requests.
	stopCtx context.Context

	// stopCancel cancels stopCtx. Safe to call multiple times.
	stopCancel context.CancelFunc

	// wg tracks the background JWKS refresh goroutine so that Close() can
	// block until it has fully exited, ensuring no goroutine leak.
	wg sync.WaitGroup

	// clockSkew is the maximum allowed clock difference between the validator
	// and the OIDC provider. Tokens within this window are still accepted.
	clockSkew time.Duration
}

// ClockSkew is how long past its exp claim the validator still accepts a
// token, for clocks that disagree with the provider's.
func (v *OIDCValidator) ClockSkew() time.Duration {
	return v.clockSkew
}

// cachedKey holds a parsed public key along with its algorithm hint.
type cachedKey struct {
	publicKey crypto.PublicKey // *rsa.PublicKey or *ecdsa.PublicKey
	algorithm string           // "RS256", "ES256", etc.
}

// NewOIDCValidator constructs a [OIDCValidator] by performing OIDC discovery,
// fetching the initial JWKS, and starting a background refresh goroutine.
//
// The function blocks until the initial JWKS is fetched successfully. If
// discovery or the initial JWKS fetch fails, an error is returned and the
// caller should refuse to start the server. Canceling ctx ends the wait,
// for a signal during startup.
func NewOIDCValidator(ctx context.Context, cfg OIDCConfig) (*OIDCValidator, error) {
	// Apply defaults for optional fields.
	if cfg.UserClaim == "" {
		cfg.UserClaim = "sub"
	}
	if cfg.GroupsClaim == "" {
		cfg.GroupsClaim = "groups"
	}
	if cfg.JWKSRefreshInterval <= 0 {
		cfg.JWKSRefreshInterval = 5 * time.Minute
	}
	if cfg.JWKSForceFetchCooldown <= 0 {
		cfg.JWKSForceFetchCooldown = 30 * time.Second
	}
	if cfg.ClockSkew < 0 {
		// NIST SP 800-63B recommends ≤2s clock skew tolerance.
		// 5s was the previous default but was overly generous  -
		// tokens expired up to 5s ago would still be accepted.
		cfg.ClockSkew = 2 * time.Second
	}

	// Validate required fields.
	if cfg.IssuerURL == "" {
		return nil, fmt.Errorf("auth: OIDCConfig.IssuerURL is required")
	}
	if cfg.Audience == "" && !cfg.SkipAudienceCheck {
		return nil, fmt.Errorf("auth: OIDCConfig.Audience is required (or set SkipAudienceCheck)")
	}

	// Enforce that issuer/audience validation cannot be skipped in production.
	// These flags exist solely for development convenience (e.g., mismatched
	// internal/external DNS). Allowing them in production creates a cross-tenant
	// token acceptance vulnerability.
	if cfg.SkipIssuerCheck || cfg.SkipAudienceCheck {
		if devMode != "true" {
			var skipped []string
			if cfg.SkipIssuerCheck {
				skipped = append(skipped, "SkipIssuerCheck")
			}
			if cfg.SkipAudienceCheck {
				skipped = append(skipped, "SkipAudienceCheck")
			}
			return nil, fmt.Errorf(
				"auth: %s enabled but binary was not built with dev-mode flag; "+
					"these flags are unsafe in production - rebuild with "+
					"-ldflags \"-X github.com/kubeglass/kubeglass/internal/auth.devMode=true\" to override",
				strings.Join(skipped, " and "),
			)
		}
	}

	// Strip a trailing slash to build the discovery URL and to compare with
	// the issuer the discovery document gives. Tokens are compared with
	// that issuer as given (see discover).
	cfg.IssuerURL = strings.TrimRight(cfg.IssuerURL, "/")

	stopCtx, stopCancel := context.WithCancel(context.Background())

	v := &OIDCValidator{
		config:    cfg,
		jwksCache: make(map[string]cachedKey),
		httpClient: &http.Client{
			Timeout: 10 * time.Second,
			Transport: &http.Transport{
				MaxIdleConns:        10,
				MaxIdleConnsPerHost: 5,
				IdleConnTimeout:     90 * time.Second,
				DialContext: (&net.Dialer{
					Timeout:   5 * time.Second,
					KeepAlive: 30 * time.Second,
				}).DialContext,
			},
		},
		logger:     log.With().Str("component", "oidc-validator").Logger(),
		stopCtx:    stopCtx,
		stopCancel: stopCancel,
		clockSkew:  cfg.ClockSkew,
	}

	// discover the JWKS URI from the OIDC provider's well-known endpoint.
	if err := v.discover(ctx); err != nil {
		return nil, fmt.Errorf("auth: OIDC discovery failed: %w", err)
	}

	// fetch the initial JWKS. We fail hard here because without keys
	// we cannot validate any tokens.
	if err := v.refreshJWKS(ctx); err != nil {
		return nil, fmt.Errorf("auth: initial JWKS fetch failed: %w", err)
	}

	v.logger.Info().
		Str("issuer", cfg.IssuerURL).
		Str("jwks_uri", v.jwksURI).
		Dur("refresh_interval", cfg.JWKSRefreshInterval).
		Msg("OIDC validator initialized successfully")

	// start background JWKS refresh goroutine.
	v.wg.Add(1)
	util.SafeGoNamed("oidc-jwks-refresh", func() {
		v.backgroundRefresh()
	})

	return v, nil
}

// Issuer is the provider's issuer identifier, as its discovery document
// gives it (or as configured, without a trailing slash, when the document
// gives none).
func (v *OIDCValidator) Issuer() string { return v.issuer }

// Endpoints returns the provider's sign-in endpoints from its discovery
// document.
func (v *OIDCValidator) Endpoints() ProviderEndpoints { return v.endpoints }

// Close stops the background JWKS refresh goroutine and blocks until it has
// fully exited. It is safe to call multiple times. After Close returns, no
// further outbound HTTP requests will be made by this validator.
func (v *OIDCValidator) Close() {
	v.stopCancel() // Idempotent - calling cancel multiple times is safe.
	v.wg.Wait()
	v.logger.Info().Msg("OIDC validator shut down")
}

// ValidateToken parses and validates a raw JWT string, returning the
// extracted [Claims] on success.
//
// Validation steps:
//  1. Split the compact JWT into header, payload, and signature segments.
//  2. Base64url-decode and JSON-unmarshal the header to extract "alg" and "kid".
//  3. Look up the signing key in the JWKS cache by "kid". On cache miss,
//     attempt a force-refresh (subject to cooldown) before failing.
//  4. Verify the cryptographic signature (RS256 or ES256).
//  5. Check exp, nbf, iss, aud and the required scopes, then map the user and
//     group claims to an identity (see [OIDCValidator.ValidateIDToken] for
//     the same mapping).
func (v *OIDCValidator) ValidateToken(ctx context.Context, rawToken string) (*Claims, error) {
	rawClaims, err := v.verify(ctx, rawToken)
	if err != nil {
		return nil, err
	}

	var audience []string
	// Validate "aud" (audience) unless explicitly skipped.
	if !v.config.SkipAudienceCheck {
		audValues := extractAudience(rawClaims)
		if !containsString(audValues, v.config.Audience) {
			v.logger.Debug().
				Str("expected", v.config.Audience).
				Strs("actual", audValues).
				Msg("Token rejected: audience mismatch")
			return nil, fmt.Errorf("%w: expected %q in %v", ErrInvalidAudience, v.config.Audience, audValues)
		}
		audience = audValues
	} else {
		audience = extractAudience(rawClaims)
	}

	// Validate required scopes if configured.
	if len(v.config.RequiredScopes) > 0 {
		tokenScopes := extractScopes(rawClaims)
		for _, required := range v.config.RequiredScopes {
			if !containsString(tokenScopes, required) {
				v.logger.Debug().
					Str("missing_scope", required).
					Strs("token_scopes", tokenScopes).
					Msg("Token rejected: missing required scope")
				return nil, fmt.Errorf("%w: missing required scope %q", ErrInvalidToken, required)
			}
		}
	}

	claims, err := v.identity(rawClaims)
	if err != nil {
		return nil, err
	}
	claims.Audience = audience

	v.logger.Debug().
		Str("subject", claims.Subject).
		Strs("groups", claims.Groups).
		Time("expires", claims.ExpiresAt).
		Msg("Token validated successfully")

	return claims, nil
}

// IDTokenRules are the checks OpenID Connect Core 1.0 section 3.1.3.7 adds
// for an ID token the client received from the token endpoint.
type IDTokenRules struct {
	// ClientID must be in the aud claim, and is the azp claim when that is
	// present or aud names other clients too.
	ClientID string
	// Nonce must equal the nonce claim. Empty skips the check, for ID
	// tokens from a refresh, which need not carry one.
	Nonce string
}

// ValidateIDToken validates an ID token from the provider's token endpoint:
// the signature, exp, nbf and iss as [OIDCValidator.ValidateToken] does, then
// aud, azp, iat and nonce as rules say. It doesn't apply RequiredScopes (ID
// tokens carry no scopes) and never skips the audience check: an ID token
// for another client must not sign anyone in here.
func (v *OIDCValidator) ValidateIDToken(ctx context.Context, rawToken string, rules IDTokenRules) (*Claims, error) {
	if rules.ClientID == "" {
		return nil, fmt.Errorf("%w: no client ID to check the ID token against", ErrInvalidAudience)
	}
	rawClaims, err := v.verify(ctx, rawToken)
	if err != nil {
		return nil, err
	}

	audience := extractAudience(rawClaims)
	if !containsString(audience, rules.ClientID) {
		return nil, fmt.Errorf("%w: expected %q in %v", ErrInvalidAudience, rules.ClientID, audience)
	}
	azp, hasAZP := rawClaims["azp"].(string)
	if (hasAZP || len(audience) > 1) && azp != rules.ClientID {
		return nil, fmt.Errorf("%w: azp %q is not %q", ErrInvalidAudience, azp, rules.ClientID)
	}

	iat, ok := rawClaims["iat"].(float64)
	if !ok {
		return nil, fmt.Errorf("%w: missing iat claim", ErrInvalidToken)
	}
	if time.Unix(int64(iat), 0).After(time.Now().Add(v.clockSkew)) {
		return nil, fmt.Errorf("%w: issued in the future", ErrTokenNotYetValid)
	}

	if rules.Nonce != "" {
		nonce, _ := rawClaims["nonce"].(string)
		if subtle.ConstantTimeCompare([]byte(nonce), []byte(rules.Nonce)) != 1 {
			return nil, ErrNonceMismatch
		}
	}

	claims, err := v.identity(rawClaims)
	if err != nil {
		return nil, err
	}
	claims.Audience = audience
	return claims, nil
}

// verify checks a JWT's size, structure, algorithm, signature, exp, nbf and
// iss, and returns its claims.
func (v *OIDCValidator) verify(ctx context.Context, rawToken string) (map[string]any, error) {
	// Reject oversized tokens early to prevent DoS via excessively large
	// payloads. The middleware refuses longer bearer tokens
	// (middleware.MaxBearerToken), but direct callers of ValidateToken
	// bypass that check, so we enforce the same limit here.
	const maxTokenSize = 16384 // 16 KB - generous for any reasonable JWT.
	if len(rawToken) > maxTokenSize {
		v.logger.Warn().
			Int("token_size", len(rawToken)).
			Int("max_size", maxTokenSize).
			Msg("Token rejected: exceeds maximum allowed size")
		return nil, fmt.Errorf("%w: token size %d exceeds maximum %d", ErrInvalidToken, len(rawToken), maxTokenSize)
	}

	// split the compact JWT into its three dot-separated segments.
	parts := strings.SplitN(rawToken, ".", 3)
	if len(parts) != 3 {
		v.logger.Debug().Msg("Token rejected: not a valid compact JWT (expected 3 dot-separated segments)")
		return nil, fmt.Errorf("%w: expected 3 segments, got %d", ErrInvalidToken, len(parts))
	}

	headerB64, payloadB64, signatureB64 := parts[0], parts[1], parts[2]

	// decode and parse the JOSE header.
	headerBytes, err := base64URLDecode(headerB64)
	if err != nil {
		v.logger.Debug().Err(err).Msg("Token rejected: failed to base64url-decode header")
		return nil, fmt.Errorf("%w: malformed header encoding: %w", ErrInvalidToken, err)
	}

	var header jwtHeader
	if err := json.Unmarshal(headerBytes, &header); err != nil {
		v.logger.Debug().Err(err).Msg("Token rejected: failed to unmarshal JWT header")
		return nil, fmt.Errorf("%w: malformed header JSON: %w", ErrInvalidToken, err)
	}

	// Validate the signing algorithm. We only support RS256 and ES256 - the
	// two algorithms overwhelmingly used by OIDC providers. Accepting "none"
	// or symmetric algorithms would be a critical security vulnerability.
	if header.Algorithm != "RS256" && header.Algorithm != "ES256" {
		v.logger.Warn().
			Str("algorithm", header.Algorithm).
			Msg("Token rejected: unsupported signing algorithm")
		return nil, fmt.Errorf("%w: %s (supported: RS256, ES256)", ErrUnsupportedAlgorithm, header.Algorithm)
	}

	// Validate the "typ" header. Per RFC 7519 §5.1, if present it MUST be
	// "JWT" (case-insensitive). Tokens with a different type (e.g., "at+jwt")
	// are not standard ID tokens and should be rejected to prevent confusion
	// attacks where an access token is presented as an ID token.
	if header.Type != "" && !strings.EqualFold(header.Type, "JWT") {
		v.logger.Warn().
			Str("typ", header.Type).
			Msg("Token rejected: unexpected typ header (expected \"JWT\" or absent)")
		return nil, fmt.Errorf("%w: unexpected typ header %q (expected \"JWT\" or absent)", ErrInvalidToken, header.Type)
	}

	// look up the signing key by kid.
	key, err := v.getKey(ctx, header.KeyID, header.Algorithm)
	if err != nil {
		return nil, err
	}

	// verify the cryptographic signature.
	// The signed input is the raw header.payload string (NOT the decoded bytes).
	signedInput := headerB64 + "." + payloadB64
	signatureBytes, err := base64URLDecode(signatureB64)
	if err != nil {
		v.logger.Debug().Err(err).Msg("Token rejected: failed to base64url-decode signature")
		return nil, fmt.Errorf("%w: malformed signature encoding: %w", ErrInvalidToken, err)
	}

	if err := verifySignature(header.Algorithm, key, []byte(signedInput), signatureBytes); err != nil {
		v.logger.Debug().Err(err).Str("kid", header.KeyID).Msg("Token rejected: signature verification failed")
		return nil, fmt.Errorf("%w: %w", ErrInvalidSignature, err)
	}

	// decode and parse the payload.
	payloadBytes, err := base64URLDecode(payloadB64)
	if err != nil {
		v.logger.Debug().Err(err).Msg("Token rejected: failed to base64url-decode payload")
		return nil, fmt.Errorf("%w: malformed payload encoding: %w", ErrInvalidToken, err)
	}

	var rawClaims map[string]any
	if err := json.Unmarshal(payloadBytes, &rawClaims); err != nil {
		v.logger.Debug().Err(err).Msg("Token rejected: failed to unmarshal JWT payload")
		return nil, fmt.Errorf("%w: malformed payload JSON: %w", ErrInvalidToken, err)
	}

	// validate standard claims.
	now := time.Now()

	// Validate "exp" (expiration). Required for security - we reject tokens
	// without an expiration claim.
	expVal, ok := rawClaims["exp"]
	if !ok {
		v.logger.Debug().Msg("Token rejected: missing exp claim")
		return nil, fmt.Errorf("%w: missing required exp claim", ErrInvalidToken)
	}
	expFloat, ok := expVal.(float64)
	if !ok {
		return nil, fmt.Errorf("%w: exp claim is not a number", ErrInvalidToken)
	}
	expiresAt := time.Unix(int64(expFloat), 0)
	if now.After(expiresAt.Add(v.clockSkew)) {
		v.logger.Debug().
			Time("expires_at", expiresAt).
			Time("now", now).
			Msg("Token rejected: expired")
		return nil, ErrTokenExpired
	}

	// Validate "nbf" (not before) - optional but enforced when present.
	if nbfVal, exists := rawClaims["nbf"]; exists {
		if nbfFloat, ok := nbfVal.(float64); ok {
			nbfTime := time.Unix(int64(nbfFloat), 0)
			if now.Before(nbfTime.Add(-v.clockSkew)) {
				v.logger.Debug().
					Time("not_before", nbfTime).
					Time("now", now).
					Msg("Token rejected: not yet valid")
				return nil, ErrTokenNotYetValid
			}
		}
	}

	// Validate "iss" (issuer) unless explicitly skipped.
	if !v.config.SkipIssuerCheck {
		issuer, _ := rawClaims["iss"].(string)
		if issuer != v.issuer {
			v.logger.Debug().
				Str("expected", v.issuer).
				Str("actual", issuer).
				Msg("Token rejected: issuer mismatch")
			return nil, fmt.Errorf("%w: expected %q, got %q", ErrInvalidIssuer, v.issuer, issuer)
		}
	}

	return rawClaims, nil
}

// identity maps verified claims to the Kubernetes user and groups KubeGlass
// acts as. The user comes from UserClaim and the groups from GroupsClaim,
// each with its prefix.
//
// KubeGlass impersonates this identity with its own ServiceAccount, so the
// mapping refuses what the API server's own OIDC authenticator refuses or
// what would act as someone else: a user name starting with "system:" or
// equal to "local-user" (KubeGlass's own identity), and an email claim the
// provider says is unverified. Groups starting with "system:" (such as
// system:masters) are dropped.
func (v *OIDCValidator) identity(rawClaims map[string]any) (*Claims, error) {
	claims := &Claims{Raw: rawClaims}
	if exp, ok := rawClaims["exp"].(float64); ok {
		claims.ExpiresAt = time.Unix(int64(exp), 0)
	}
	if iat, ok := rawClaims["iat"].(float64); ok {
		claims.IssuedAt = time.Unix(int64(iat), 0)
	}
	claims.Issuer, _ = rawClaims["iss"].(string)
	claims.Email, _ = rawClaims["email"].(string)

	name := extractStringClaim(rawClaims, v.config.UserClaim)
	if name == "" {
		v.logger.Debug().
			Str("claim", v.config.UserClaim).
			Msg("Token rejected: user identity claim is empty")
		return nil, fmt.Errorf("%w: user claim %q is empty or missing", ErrInvalidToken, v.config.UserClaim)
	}
	if v.config.UserClaim == "email" {
		if verified, present := rawClaims["email_verified"]; present && verified != true {
			return nil, fmt.Errorf("%w: the email claim is not verified", ErrInvalidToken)
		}
	}
	claims.Subject = v.config.UsernamePrefix + name
	if ReservedUser(claims.Subject) {
		return nil, fmt.Errorf("%w: user name %q is reserved", ErrInvalidToken, claims.Subject)
	}

	var groups []string
	for _, g := range extractStringSliceClaim(rawClaims, v.config.GroupsClaim) {
		groups = append(groups, v.config.GroupsPrefix+g)
	}
	if HasNUL(claims.Subject) || HasNUL(groups...) {
		return nil, fmt.Errorf("%w: a user or group name contains a NUL character", ErrInvalidToken)
	}
	var dropped []string
	claims.Groups, dropped = SplitReservedGroups(groups)
	for _, g := range dropped {
		v.logger.Warn().Str("group", g).Msg("Ignoring a group from the identity provider that Kubernetes reserves")
	}
	return claims, nil
}

// getKey retrieves the public key for the given key ID from the JWKS cache.
// If the key is not found, it attempts a single force-refresh of the JWKS
// (subject to cooldown) before returning ErrKeyNotFound. The context is
// propagated to any outbound HTTP requests triggered by a cache-miss refresh.
func (v *OIDCValidator) getKey(ctx context.Context, kid, alg string) (crypto.PublicKey, error) {
	// Optimistic read - most requests hit this path.
	v.jwksMu.RLock()
	entry, ok := v.jwksCache[kid]
	v.jwksMu.RUnlock()

	if ok {
		return entry.publicKey, nil
	}

	// Cache miss - attempt a force-refresh.
	v.logger.Info().
		Str("kid", kid).
		Msg("Key not found in JWKS cache - attempting force refresh")

	if err := v.forceRefreshJWKS(ctx); err != nil {
		v.logger.Warn().Err(err).Msg("Force JWKS refresh failed")
		// Fall through - the key might have appeared from a concurrent refresh.
	}

	// Re-check after refresh.
	v.jwksMu.RLock()
	entry, ok = v.jwksCache[kid]
	v.jwksMu.RUnlock()

	if !ok {
		v.logger.Warn().
			Str("kid", kid).
			Msg("Key still not found after JWKS refresh")
		return nil, ErrKeyNotFound
	}

	return entry.publicKey, nil
}

// discover fetches the OIDC provider's .well-known/openid-configuration
// document and extracts the jwks_uri. This is called once during
// initialization.
//
// Returns an error (wrapped with %w) if the discovery request fails, the
// response is not HTTP 200, or the document is missing the required jwks_uri
// field.
func (v *OIDCValidator) discover(ctx context.Context) error {
	discoveryURL := v.config.IssuerURL + "/.well-known/openid-configuration"
	v.logger.Info().Str("url", discoveryURL).Msg("Performing OIDC discovery")

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, discoveryURL, nil)
	if err != nil {
		return fmt.Errorf("creating discovery request: %w", err)
	}
	req.Header.Set("Accept", "application/json")

	resp, err := v.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("fetching discovery document from %s: %w", discoveryURL, err)
	}
	defer func() {
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
	}()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return fmt.Errorf("discovery endpoint returned HTTP %d: %s", resp.StatusCode, string(body))
	}

	// Limit response size to prevent abuse (discovery docs are small, typically <10 KB).
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10)) // 64 KB max
	if err != nil {
		return fmt.Errorf("reading discovery response: %w", err)
	}

	var disco oidcDiscovery
	if err := json.Unmarshal(body, &disco); err != nil {
		return fmt.Errorf("parsing discovery document: %w", err)
	}

	if disco.JWKSURI == "" {
		return fmt.Errorf("discovery document missing jwks_uri field")
	}

	// Optionally validate that the discovered issuer matches what we expect.
	if !v.config.SkipIssuerCheck && disco.Issuer != "" {
		discoveredIssuer := strings.TrimRight(disco.Issuer, "/")
		if discoveredIssuer != v.config.IssuerURL {
			return fmt.Errorf("discovered issuer %q does not match configured issuer %q", discoveredIssuer, v.config.IssuerURL)
		}
	}

	// Validate that the JWKS URI uses HTTPS to prevent key material from
	// being intercepted in transit. In development mode (SkipIssuerCheck)
	// or when the URI targets a loopback address (127.0.0.1, localhost,
	// [::1]) we allow HTTP but log a prominent warning.
	if !strings.HasPrefix(disco.JWKSURI, "https://") {
		if v.config.SkipIssuerCheck || IsLoopbackURL(disco.JWKSURI) {
			v.logger.Warn().
				Str("jwks_uri", disco.JWKSURI).
				Msg("JWKS URI uses HTTP instead of HTTPS - allowed for development/loopback, but NEVER use this in production")
		} else {
			return fmt.Errorf("jwks_uri %q does not use HTTPS - refusing to fetch keys over an insecure connection", disco.JWKSURI)
		}
	}

	v.jwksURI = disco.JWKSURI
	v.endpoints = disco.ProviderEndpoints
	v.issuer = v.config.IssuerURL
	if disco.Issuer != "" {
		v.issuer = disco.Issuer
	}
	v.logger.Info().
		Str("jwks_uri", v.jwksURI).
		Str("issuer", disco.Issuer).
		Msg("OIDC discovery complete")

	return nil
}

// refreshJWKS fetches the JWKS from the provider and replaces the in-memory
// key cache. This is called during initialization and periodically by the
// background refresh goroutine. The context is used for the outbound HTTP
// request, allowing cancellation on shutdown.
func (v *OIDCValidator) refreshJWKS(ctx context.Context) error {
	v.logger.Debug().Str("jwks_uri", v.jwksURI).Msg("Refreshing JWKS")

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, v.jwksURI, nil)
	if err != nil {
		return fmt.Errorf("%w: creating JWKS request: %w", ErrJWKSFetchFailed, err)
	}
	req.Header.Set("Accept", "application/json")

	resp, err := v.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("%w: fetching JWKS from %s: %w", ErrJWKSFetchFailed, v.jwksURI, err)
	}
	defer func() {
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
	}()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return fmt.Errorf("%w: JWKS endpoint returned HTTP %d: %s", ErrJWKSFetchFailed, resp.StatusCode, string(body))
	}

	// Limit response size - JWKS documents are typically <100 KB.
	body, err := io.ReadAll(io.LimitReader(resp.Body, 5<<20)) // 5 MB max
	if err != nil {
		return fmt.Errorf("%w: reading JWKS response: %w", ErrJWKSFetchFailed, err)
	}

	var jwks jwksResponse
	if err := json.Unmarshal(body, &jwks); err != nil {
		return fmt.Errorf("%w: parsing JWKS response: %w", ErrJWKSFetchFailed, err)
	}

	// Parse all keys and build the new cache. We build a completely new map
	// rather than mutating the existing one to allow lock-free reads during
	// the build phase.
	newCache := make(map[string]cachedKey, len(jwks.Keys))

	for _, key := range jwks.Keys {
		// Skip non-signing keys. The "use" field is optional; if absent, we
		// assume the key can be used for signing.
		if key.Use != "" && key.Use != "sig" {
			continue
		}

		parsed, alg, err := parseJWK(key)
		if err != nil {
			v.logger.Warn().
				Str("kid", key.KeyID).
				Str("kty", key.KeyType).
				Err(err).
				Msg("Skipping unparseable JWK")
			continue
		}

		newCache[key.KeyID] = cachedKey{
			publicKey: parsed,
			algorithm: alg,
		}
	}

	if len(newCache) == 0 {
		return fmt.Errorf("%w: JWKS contains no usable signing keys", ErrJWKSFetchFailed)
	}

	// Atomically swap the cache under write lock.
	v.jwksMu.Lock()
	v.jwksCache = newCache
	v.jwksMu.Unlock()

	v.logger.Info().
		Int("key_count", len(newCache)).
		Msg("JWKS cache refreshed")

	return nil
}

// forceRefreshJWKS performs an on-demand JWKS refresh, subject to the
// configured cooldown period. If the cooldown has not elapsed since the last
// force fetch, this method returns immediately without making a request.
// The context is propagated to the underlying HTTP request.
func (v *OIDCValidator) forceRefreshJWKS(ctx context.Context) error {
	v.jwksMu.Lock()
	if time.Since(v.lastForceFetch) < v.config.JWKSForceFetchCooldown {
		v.jwksMu.Unlock()
		v.logger.Debug().Msg("JWKS force-refresh skipped: cooldown has not elapsed")
		return nil
	}
	v.lastForceFetch = time.Now()
	v.jwksMu.Unlock()

	return v.refreshJWKS(ctx)
}

// backgroundRefresh periodically refreshes the JWKS cache using a ticker.
// It runs until Close() is called. The goroutine signals completion via the
// validator's WaitGroup so that Close() can block until exit.
//
// A cancelable context derived from stopCtx is used for all outbound HTTP
// requests, ensuring they are canceled promptly when Close() is called
// (rather than waiting for the HTTP client timeout).
func (v *OIDCValidator) backgroundRefresh() {
	defer v.wg.Done()

	// Derive a child context for outbound HTTP requests. context.AfterFunc
	// (Go 1.21+) cancels it when the validator's stop context is done,
	// replacing the previous goroutine-in-goroutine bridging pattern.
	ctx, cancel := context.WithCancel(context.Background())
	stop := context.AfterFunc(v.stopCtx, cancel)
	defer stop()
	defer cancel()

	ticker := time.NewTicker(v.config.JWKSRefreshInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ticker.C:
			if err := v.refreshJWKS(ctx); err != nil {
				v.logger.Error().Err(err).Msg("Background JWKS refresh failed - will retry next interval")
			}
		case <-v.stopCtx.Done():
			v.logger.Debug().Msg("Background JWKS refresh goroutine stopped")
			return
		}
	}
}

// parseJWK converts a JWK JSON structure into a Go crypto public key.
// Returns the parsed key, the inferred algorithm, and any error.
func parseJWK(key jwkKey) (crypto.PublicKey, string, error) {
	switch key.KeyType {
	case "RSA":
		return parseRSAJWK(key)
	case "EC":
		return parseECJWK(key)
	default:
		return nil, "", fmt.Errorf("unsupported key type: %s", key.KeyType)
	}
}

// minRSAKeyBits is the smallest RSA modulus accepted for ID token
// signatures: 2048 bits, the minimum NIST SP 800-57 Part 1 sets for RSA
// through 2030. Go's crypto/rsa refuses only keys under 1024 bits.
const minRSAKeyBits = 2048

// parseRSAJWK extracts an RSA public key from JWK parameters. It refuses a
// modulus under [minRSAKeyBits].
func parseRSAJWK(key jwkKey) (*rsa.PublicKey, string, error) {
	if key.N == "" || key.E == "" {
		return nil, "", fmt.Errorf("RSA JWK missing required parameters n and/or e")
	}

	// Decode modulus (n).
	nBytes, err := base64URLDecode(key.N)
	if err != nil {
		return nil, "", fmt.Errorf("decoding RSA modulus: %w", err)
	}
	n := new(big.Int).SetBytes(nBytes)

	// Decode exponent (e).
	eBytes, err := base64URLDecode(key.E)
	if err != nil {
		return nil, "", fmt.Errorf("decoding RSA exponent: %w", err)
	}
	e := new(big.Int).SetBytes(eBytes)

	// Validate the exponent fits in an int (Go's rsa.PublicKey uses int for E).
	if !e.IsInt64() || e.Int64() > int64(1<<31-1) {
		return nil, "", fmt.Errorf("RSA exponent too large: %s", e.String())
	}

	if bits := n.BitLen(); bits < minRSAKeyBits {
		return nil, "", fmt.Errorf("RSA key is %d bits; at least %d are required", bits, minRSAKeyBits)
	}

	pubKey := &rsa.PublicKey{
		N: n,
		E: int(e.Int64()),
	}

	// Infer algorithm from key or default to RS256.
	alg := key.Algorithm
	if alg == "" {
		alg = "RS256"
	}

	return pubKey, alg, nil
}

// parseECJWK extracts an ECDSA public key from JWK parameters.
//
// P-384 and P-521 keys are parsed and cached, but [OIDCValidator.verify]
// accepts only RS256 and ES256 tokens, so a token signed with ES384 or
// ES512 is refused before its signature is checked.
func parseECJWK(key jwkKey) (*ecdsa.PublicKey, string, error) {
	if key.X == "" || key.Y == "" || key.Curve == "" {
		return nil, "", fmt.Errorf("EC JWK missing required parameters x, y, and/or crv")
	}

	// Map the JWK curve name to the Go elliptic.Curve.
	var curve elliptic.Curve
	var defaultAlg string
	switch key.Curve {
	case "P-256":
		curve = elliptic.P256()
		defaultAlg = "ES256"
	case "P-384":
		curve = elliptic.P384()
		defaultAlg = "ES384"
	case "P-521":
		curve = elliptic.P521()
		defaultAlg = "ES512"
	default:
		return nil, "", fmt.Errorf("unsupported EC curve: %s", key.Curve)
	}

	// Decode X and Y coordinates.
	xBytes, err := base64URLDecode(key.X)
	if err != nil {
		return nil, "", fmt.Errorf("decoding EC X coordinate: %w", err)
	}
	yBytes, err := base64URLDecode(key.Y)
	if err != nil {
		return nil, "", fmt.Errorf("decoding EC Y coordinate: %w", err)
	}

	// Build the SEC 1 uncompressed point (0x04 || X || Y). ParseUncompressedPublicKey
	// rejects points that are not on the curve, which blocks invalid-curve attacks.
	size := (curve.Params().BitSize + 7) / 8
	if len(xBytes) > size || len(yBytes) > size {
		return nil, "", fmt.Errorf("EC coordinates are too long for curve %s", key.Curve)
	}
	point := make([]byte, 1+2*size)
	point[0] = 4
	copy(point[1+size-len(xBytes):1+size], xBytes)
	copy(point[1+2*size-len(yBytes):], yBytes)
	pubKey, err := ecdsa.ParseUncompressedPublicKey(curve, point)
	if err != nil {
		return nil, "", fmt.Errorf("invalid EC public key for curve %s: %w", key.Curve, err)
	}

	alg := key.Algorithm
	if alg == "" {
		alg = defaultAlg
	}

	return pubKey, alg, nil
}

// verifySignature verifies a JWT signature using the specified algorithm and
// public key. Supports RS256, ES256, ES384, and ES512 - the algorithms used
// by the vast majority of OIDC providers.
func verifySignature(alg string, key crypto.PublicKey, signedInput, signature []byte) error {
	switch alg {
	case "RS256":
		return verifyRS256(key, signedInput, signature)
	case "ES256":
		return verifyES256(key, signedInput, signature)
	case "ES384":
		return verifyES384(key, signedInput, signature)
	case "ES512":
		return verifyES512(key, signedInput, signature)
	default:
		return fmt.Errorf("unsupported algorithm: %s", alg)
	}
}

// verifyRS256 verifies an RS256 (RSASSA-PKCS1-v1_5 with SHA-256) signature.
func verifyRS256(key crypto.PublicKey, signedInput, signature []byte) error {
	rsaKey, ok := key.(*rsa.PublicKey)
	if !ok {
		return fmt.Errorf("expected RSA public key for RS256, got %T", key)
	}

	// Hash the signed input with SHA-256.
	h := sha256.Sum256(signedInput)

	// Verify the PKCS#1 v1.5 signature.
	if err := rsa.VerifyPKCS1v15(rsaKey, crypto.SHA256, h[:], signature); err != nil {
		return fmt.Errorf("RSA signature verification failed: %w", err)
	}

	return nil
}

// verifyES256 verifies an ES256 (ECDSA with P-256 and SHA-256) signature.
// The signature is expected in the JWS compact format: the concatenation of
// the big-endian R and S values, each padded to the key size (32 bytes for
// P-256).
func verifyES256(key crypto.PublicKey, signedInput, signature []byte) error {
	ecKey, ok := key.(*ecdsa.PublicKey)
	if !ok {
		return fmt.Errorf("expected ECDSA public key for ES256, got %T", key)
	}

	// ES256 uses P-256 which has 32-byte coordinates. The JWS signature is
	// the concatenation of R || S, each 32 bytes.
	keySize := 32
	if len(signature) != 2*keySize {
		return fmt.Errorf("ES256 signature has wrong length: expected %d, got %d", 2*keySize, len(signature))
	}

	r := new(big.Int).SetBytes(signature[:keySize])
	s := new(big.Int).SetBytes(signature[keySize:])

	// Hash the signed input with SHA-256.
	h := sha256.Sum256(signedInput)

	// Verify the ECDSA signature.
	if !ecdsa.Verify(ecKey, h[:], r, s) {
		return fmt.Errorf("ECDSA signature verification failed")
	}

	return nil
}

// verifyES384 verifies an ES384 (ECDSA with P-384 and SHA-384) signature.
// The signature is the concatenation of the big-endian R and S values, each
// padded to 48 bytes for P-384.
func verifyES384(key crypto.PublicKey, signedInput, signature []byte) error {
	ecKey, ok := key.(*ecdsa.PublicKey)
	if !ok {
		return fmt.Errorf("expected ECDSA public key for ES384, got %T", key)
	}

	keySize := 48
	if len(signature) != 2*keySize {
		return fmt.Errorf("ES384 signature has wrong length: expected %d, got %d", 2*keySize, len(signature))
	}

	r := new(big.Int).SetBytes(signature[:keySize])
	s := new(big.Int).SetBytes(signature[keySize:])

	h := sha512.Sum384(signedInput)

	if !ecdsa.Verify(ecKey, h[:], r, s) {
		return fmt.Errorf("ECDSA signature verification failed")
	}

	return nil
}

// verifyES512 verifies an ES512 (ECDSA with P-521 and SHA-512) signature.
// The signature is the concatenation of the big-endian R and S values, each
// padded to 66 bytes for P-521.
func verifyES512(key crypto.PublicKey, signedInput, signature []byte) error {
	ecKey, ok := key.(*ecdsa.PublicKey)
	if !ok {
		return fmt.Errorf("expected ECDSA public key for ES512, got %T", key)
	}

	keySize := 66
	if len(signature) != 2*keySize {
		return fmt.Errorf("ES512 signature has wrong length: expected %d, got %d", 2*keySize, len(signature))
	}

	r := new(big.Int).SetBytes(signature[:keySize])
	s := new(big.Int).SetBytes(signature[keySize:])

	h := sha512.Sum512(signedInput)

	if !ecdsa.Verify(ecKey, h[:], r, s) {
		return fmt.Errorf("ECDSA signature verification failed")
	}

	return nil
}

// IsLoopbackURL reports whether raw is an http or https URL whose host is
// localhost or a loopback IP address, where plain HTTP never leaves the
// machine.
func IsLoopbackURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	host := u.Hostname()
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// base64URLDecode decodes a base64url-encoded string (RFC 7515 / RFC 4648).
// JWTs use base64url WITHOUT padding; [base64.RawURLEncoding] handles
// unpadded input natively, so no manual padding is needed.
func base64URLDecode(s string) ([]byte, error) {
	return base64.RawURLEncoding.DecodeString(s)
}

// extractAudience extracts the "aud" claim from the raw JWT claims. The JWT
// spec (RFC 7519 §4.1.3) allows "aud" to be either a single string or an
// array of strings. This function normalizes both forms to a string slice.
func extractAudience(claims map[string]any) []string {
	audVal, ok := claims["aud"]
	if !ok {
		return nil
	}

	// Case 1: Single string audience.
	if audStr, ok := audVal.(string); ok {
		return []string{audStr}
	}

	// Case 2: Array of audiences.
	if audArr, ok := audVal.([]any); ok {
		result := make([]string, 0, len(audArr))
		for _, v := range audArr {
			if s, ok := v.(string); ok {
				result = append(result, s)
			}
		}
		return result
	}

	return nil
}

// extractStringClaim extracts a string claim from the raw JWT claims map.
// Returns an empty string if the claim is absent or not a string.
func extractStringClaim(claims map[string]any, key string) string {
	val, ok := claims[key]
	if !ok {
		return ""
	}
	s, _ := val.(string)
	return s
}

// extractStringSliceClaim extracts a string-slice claim from the raw JWT
// claims map. It handles both []string and []any forms that JSON unmarshaling
// may produce.
func extractStringSliceClaim(claims map[string]any, key string) []string {
	val, ok := claims[key]
	if !ok {
		return nil
	}

	// JSON unmarshal produces []any, not []string.
	if arr, ok := val.([]any); ok {
		result := make([]string, 0, len(arr))
		for _, v := range arr {
			if s, ok := v.(string); ok {
				result = append(result, s)
			}
		}
		if len(result) == 0 {
			return nil
		}
		return result
	}

	// Single string value - normalize to a slice.
	if s, ok := val.(string); ok {
		return []string{s}
	}

	return nil
}

// extractScopes extracts OAuth2 scopes from the raw JWT claims. Providers
// use either "scope" (space-delimited string) or "scp" (string array).
func extractScopes(claims map[string]any) []string {
	// Try "scope" first (space-delimited string per OAuth2 spec).
	if scopeStr, ok := claims["scope"].(string); ok {
		return strings.Fields(scopeStr)
	}

	// Try "scp" (string array, used by some providers like Azure AD).
	if scpArr := extractStringSliceClaim(claims, "scp"); scpArr != nil {
		return scpArr
	}

	return nil
}

// containsString checks if a slice contains a specific string.
func containsString(slice []string, target string) bool {
	for _, s := range slice {
		if s == target {
			return true
		}
	}
	return false
}
