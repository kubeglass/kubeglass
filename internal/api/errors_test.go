// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"testing"
)

// Error codes - ensure no accidental duplicates

func TestErrCodes_NoDuplicates(t *testing.T) {
	t.Parallel()

	codes := []string{
		ErrCodeNotFound, ErrCodeForbidden, ErrCodeUnauthorized, ErrCodeConflict,
		ErrCodeAlreadyExists, ErrCodeBadRequest, ErrCodeInternalError,
		ErrCodeInvalidParam, ErrCodeMissingParam, ErrCodeMissingQueryParam,
		ErrCodeInvalidNamespace, ErrCodeInvalidName, ErrCodeBodyTooLarge,
		ErrCodeInvalidJSON, ErrCodeReadError, ErrCodeMarshalError,
		ErrCodeAPIUnreachable, ErrCodeAPIUnavailable, ErrCodeCredentialsFailed, ErrCodeContextNotFound,
		ErrCodeContextSwitchFailed, ErrCodeHelmError,
		ErrCodeTimeout, ErrCodeRequestTimeout, ErrCodeMethodNotAllowed, ErrCodeDependencyUnavailable,
		ErrCodeInvalidInput, ErrCodeInvalid,
	}

	seen := make(map[string]bool, len(codes))
	for _, c := range codes {
		if c == "" {
			t.Error("error code must not be empty")
		}
		if seen[c] {
			t.Errorf("duplicate error code: %q", c)
		}
		seen[c] = true
	}
}
