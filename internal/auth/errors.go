// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package auth

import "errors"

// Sentinel errors for OIDC token validation.
//
// These are package-level error values created with errors.New so callers can
// use errors.Is(err, auth.ErrTokenExpired) for reliable, type-safe checks.
// Each sentinel covers a distinct failure category that maps to a specific
// HTTP response (401 vs 403) and log severity.

// ErrTokenExpired indicates the JWT's "exp" (expiration) claim is in the past,
// accounting for the configured clock-skew allowance (default 30 seconds).
// Callers should return HTTP 401 and prompt re-authentication.
var ErrTokenExpired = errors.New("auth: token has expired")

// ErrTokenNotYetValid indicates the JWT's "nbf" (not-before) claim is in the
// future, accounting for clock-skew allowance. This typically means the token
// was issued with a future activation time and should not be accepted yet.
var ErrTokenNotYetValid = errors.New("auth: token is not yet valid")

// ErrInvalidSignature indicates the JWT's cryptographic signature could not be
// verified against any key in the cached JWKS. This may indicate a tampered
// token, an incorrect signing key, or a key rotation that has not yet propagated
// to the local JWKS cache.
var ErrInvalidSignature = errors.New("auth: invalid token signature")

// ErrInvalidIssuer indicates that the JWT's "iss" claim does not match the
// expected OIDC issuer URL. This is a critical security check - accepting
// tokens from an unexpected issuer could allow cross-tenant impersonation.
var ErrInvalidIssuer = errors.New("auth: invalid token issuer")

// ErrInvalidAudience indicates that the JWT's "aud" claim does not contain the
// expected audience string. An audience mismatch means the token was issued for
// a different application and should not be accepted by KubeGlass.
var ErrInvalidAudience = errors.New("auth: invalid token audience")

// ErrKeyNotFound indicates that the key ID ("kid") referenced in the JWT header
// does not exist in the cached JWKS key set, even after a force-refresh attempt
// (subject to cooldown). This usually means the token was signed by a key that
// the OIDC provider no longer advertises.
var ErrKeyNotFound = errors.New("auth: signing key not found in JWKS")

// ErrInvalidToken is a catch-all sentinel for tokens that cannot be parsed as
// valid JWTs. This covers malformed compact serialization (wrong number of
// segments), invalid base64url encoding, unparseable JSON headers/payloads,
// unsupported signing algorithms, and any other structural problem.
var ErrInvalidToken = errors.New("auth: invalid token")

// ErrJWKSFetchFailed indicates that the JWKS endpoint could not be reached or
// returned an invalid response. This is typically a transient error caused by
// network issues or OIDC provider downtime. The validator will continue using
// its cached key set and retry on the next refresh interval.
var ErrJWKSFetchFailed = errors.New("auth: failed to fetch JWKS from provider")

// ErrUnsupportedAlgorithm indicates the JWT header specifies a signing
// algorithm that this validator does not support. Currently RS256 and ES256
// are supported; tokens signed with other algorithms are rejected.
var ErrUnsupportedAlgorithm = errors.New("auth: unsupported signing algorithm")

// ErrEmptyUserID indicates that a session creation was attempted without a
// user identity. This is a programming error - the auth middleware must
// populate the user ID before creating a session.
var ErrEmptyUserID = errors.New("auth: user ID must not be empty")

// ErrNonceMismatch indicates that an ID token's "nonce" claim is not the one
// KubeGlass sent when the sign-in started, so the token wasn't issued for
// this sign-in (a replayed or injected token).
var ErrNonceMismatch = errors.New("auth: ID token nonce does not match")
