// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package auth

import (
	"errors"
	"fmt"
	"testing"
)

// TestSentinelErrors_NonEmpty checks that every sentinel has a non-empty message.
func TestSentinelErrors_NonEmpty(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		err  error
	}{
		{"ErrTokenExpired", ErrTokenExpired},
		{"ErrTokenNotYetValid", ErrTokenNotYetValid},
		{"ErrInvalidSignature", ErrInvalidSignature},
		{"ErrInvalidIssuer", ErrInvalidIssuer},
		{"ErrInvalidAudience", ErrInvalidAudience},
		{"ErrKeyNotFound", ErrKeyNotFound},
		{"ErrInvalidToken", ErrInvalidToken},
		{"ErrJWKSFetchFailed", ErrJWKSFetchFailed},
		{"ErrUnsupportedAlgorithm", ErrUnsupportedAlgorithm},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if tc.err.Error() == "" {
				t.Errorf("%s has an empty error message", tc.name)
			}
		})
	}
}

// TestSentinelErrors_Is verifies errors.Is correctly identifies each sentinel
// even when wrapped with fmt.Errorf.
func TestSentinelErrors_Is(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name     string
		sentinel error
	}{
		{"ErrTokenExpired", ErrTokenExpired},
		{"ErrTokenNotYetValid", ErrTokenNotYetValid},
		{"ErrInvalidSignature", ErrInvalidSignature},
		{"ErrInvalidIssuer", ErrInvalidIssuer},
		{"ErrInvalidAudience", ErrInvalidAudience},
		{"ErrKeyNotFound", ErrKeyNotFound},
		{"ErrInvalidToken", ErrInvalidToken},
		{"ErrJWKSFetchFailed", ErrJWKSFetchFailed},
		{"ErrUnsupportedAlgorithm", ErrUnsupportedAlgorithm},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			wrapped := fmt.Errorf("additional context: %w", tc.sentinel)
			if !errors.Is(wrapped, tc.sentinel) {
				t.Errorf("errors.Is(wrapped, %s) = false; want true", tc.name)
			}
			if wrapped.Error() == "" {
				t.Error("wrapped error message is empty")
			}
		})
	}
}

// TestSentinelErrors_AreDistinct verifies no two sentinels match via errors.Is.
func TestSentinelErrors_AreDistinct(t *testing.T) {
	t.Parallel()
	sentinels := []error{
		ErrTokenExpired,
		ErrTokenNotYetValid,
		ErrInvalidSignature,
		ErrInvalidIssuer,
		ErrInvalidAudience,
		ErrKeyNotFound,
		ErrInvalidToken,
		ErrJWKSFetchFailed,
		ErrUnsupportedAlgorithm,
	}
	for i, a := range sentinels {
		for j, b := range sentinels {
			if i == j {
				continue
			}
			if errors.Is(a, b) {
				t.Errorf("sentinels[%d] and sentinels[%d] unexpectedly match", i, j)
			}
		}
	}
}
