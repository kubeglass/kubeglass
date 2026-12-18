// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

// A scan whose time ran out for any target answers 504, whichever target
// failed first; another failure answers 500.
func TestWriteScanError(t *testing.T) {
	t.Parallel()
	timedOut := fmt.Errorf("all target cluster scans failed: %w", errors.Join(
		errors.New(`scan target "gone": no context`),
		fmt.Errorf(`scan target "slow": %w`, context.DeadlineExceeded),
	))
	for err, want := range map[error]int{
		timedOut:                     http.StatusGatewayTimeout,
		context.Canceled:             http.StatusGatewayTimeout,
		errors.New("persist failed"): http.StatusInternalServerError,
	} {
		rec := httptest.NewRecorder()
		writeScanError(rec, err, "drift scan failed")
		if rec.Code != want {
			t.Errorf("%v: %d, want %d", err, rec.Code, want)
		}
	}
}
