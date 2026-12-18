// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
)

func TestRedactQuery(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ in, want string }{
		{"", ""},
		{"resource=pods&namespace=default", "resource=pods&namespace=default"},
		{"resource=pods&sid=0b9f-secret&ctx=colima", "resource=pods&sid=redacted&ctx=colima"},
		{"sid=a&sid=b", "sid=redacted&sid=redacted"},
		{"s%69d=escaped", "sid=redacted"},
		{"sid", "sid=redacted"},
		{"code=abc&state=xyz&iss=https%3A%2F%2Fidp", "code=redacted&state=redacted&iss=https%3A%2F%2Fidp"},
		{"id_token_hint=eyJ&access_token=t", "id_token_hint=redacted&access_token=redacted"},
	} {
		if got := RedactQuery(tc.in); got != tc.want {
			t.Errorf("RedactQuery(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
	if got := RedactURI("/ws/logs?pod=web&sid=abc"); got != "/ws/logs?pod=web&sid=redacted" {
		t.Errorf("RedactURI = %q", got)
	}
}

// The request log never holds a session ID from a WebSocket URL.
func TestRequestLogger_RedactsTheSessionID(t *testing.T) {
	var buf bytes.Buffer
	prev := log.Logger
	log.Logger = zerolog.New(&buf)
	t.Cleanup(func() { log.Logger = prev })

	handler := RequestLogger(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/ws/watch?resource=pods&sid=4f7c1e2a-tab&ctx=colima", nil))

	out := buf.String()
	if strings.Contains(out, "4f7c1e2a-tab") {
		t.Fatalf("log holds the session ID: %s", out)
	}
	if !strings.Contains(out, "sid=redacted") || !strings.Contains(out, "ctx=colima") {
		t.Errorf("log = %s, want the query with sid redacted", out)
	}
}
