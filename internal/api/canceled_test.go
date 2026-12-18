// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
)

// A request whose browser went away, as on a reload, isn't an error of
// KubeGlass's: it answers 499 (client closed request) and logs it at debug,
// not "Unhandled resource error" and a 500 nobody gets.
func TestFormatResourceError_CanceledRequest(t *testing.T) {
	var buf bytes.Buffer
	prev := log.Logger
	log.Logger = zerolog.New(&buf)
	t.Cleanup(func() { log.Logger = prev })

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	r := httptest.NewRequest(http.MethodGet, "/api/v1/canceled-test/pods", nil).WithContext(ctx)
	w := httptest.NewRecorder()
	formatResourceError(w, r, context.Canceled, "pods", "")

	if w.Code != statusClientClosedRequest {
		t.Errorf("HTTP %d, want %d", w.Code, statusClientClosedRequest)
	}
	for _, line := range strings.Split(buf.String(), "\n") {
		if strings.Contains(line, "canceled-test") && !strings.Contains(line, `"level":"debug"`) {
			t.Errorf("logged above debug: %s", line)
		}
	}
	if strings.Contains(w.Body.String(), "unhandled error type") {
		t.Errorf("body = %s", w.Body.String())
	}
}
