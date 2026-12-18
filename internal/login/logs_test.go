// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package login

import (
	"bytes"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
)

// syncBuffer is a bytes.Buffer safe for the server's goroutines.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// TestNoSecretsInLogs signs in, refreshes and signs out with every log
// line kept, then looks for each code, token, secret and ID in them.
func TestNoSecretsInLogs(t *testing.T) {
	var logs syncBuffer
	saved := log.Logger
	log.Logger = zerolog.New(&logs).Level(zerolog.TraceLevel)
	t.Cleanup(func() { log.Logger = saved })

	h := newHarness(t, harnessOptions{clientSecret: "client-secret-value"})
	callback := h.authorize(h.startLogin("/"))
	h.get(callback.String())
	secrets := map[string]string{
		"code":          callback.Query().Get("code"),
		"state":         callback.Query().Get("state"),
		"client secret": "client-secret-value",
		"session ID":    h.cookie(sessionCookie).Value,
		"CSRF token":    h.session().CSRFToken,
	}
	e := h.sessionEntry()
	secrets["ID token"] = e.s.IDToken
	secrets["refresh token"] = e.s.RefreshToken
	secrets["nonce"] = e.s.Nonce
	secrets["code verifier"] = h.idp.TokenRequests()[0].Get("code_verifier")

	h.clock.Advance(58 * time.Minute)
	h.me()
	secrets["rotated refresh token"] = h.sessionEntry().s.RefreshToken
	secrets["refreshed ID token"] = h.sessionEntry().s.IDToken

	h.do(http.MethodPost, h.url("/auth/logout"), strings.NewReader(url.Values{"csrf": {secrets["CSRF token"]}}.Encode()),
		map[string]string{"Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin"})

	out := logs.String()
	if !strings.Contains(out, "Signed in") || !strings.Contains(out, "/auth/callback") {
		t.Fatalf("the logs were not captured:\n%s", out)
	}
	for name, secret := range secrets {
		if secret == "" {
			t.Errorf("%s is empty; the test didn't see it", name)
			continue
		}
		if strings.Contains(out, secret) {
			t.Errorf("the logs contain the %s", name)
		}
	}
}
