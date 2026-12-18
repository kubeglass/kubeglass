// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"errors"
	"strings"
)

// MaxBearerToken is the longest bearer token KubeGlass accepts, in OIDC and
// token mode alike: 16 KiB, room for an ID token with many groups (the OIDC
// validator's own limit) while refusing headers sent only to be parsed.
const MaxBearerToken = 16 << 10

// Why an Authorization header holds no token KubeGlass accepts, from
// ParseBearer. The texts are what a 401 says.
var (
	ErrNotBearer    = errors.New("invalid authorization header format (expected: Bearer <token>)")
	ErrTokenEmpty   = errors.New("invalid token: empty")
	ErrTokenTooLong = errors.New("invalid token: exceeds maximum length")
	ErrTokenChars   = errors.New("invalid token: contains invalid characters")
)

// ParseBearer returns the token of an Authorization header value, "Bearer"
// (in any case), a space and the token, or why there is none it accepts
// (CheckBearerToken).
func ParseBearer(header string) (string, error) {
	scheme, token, ok := strings.Cut(header, " ")
	if !ok || !strings.EqualFold(scheme, "bearer") {
		return "", ErrNotBearer
	}
	token = strings.TrimSpace(token)
	return token, CheckBearerToken(token)
}

// CheckBearerToken says whether token can be a bearer token: 1 to
// MaxBearerToken bytes of printable ASCII without spaces.
func CheckBearerToken(token string) error {
	switch {
	case token == "":
		return ErrTokenEmpty
	case len(token) > MaxBearerToken:
		return ErrTokenTooLong
	}
	for i := 0; i < len(token); i++ {
		if c := token[i]; c <= ' ' || c > '~' {
			return ErrTokenChars
		}
	}
	return nil
}
