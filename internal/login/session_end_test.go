// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package login

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

// endings records what OnSessionEnd is told.
type endings struct {
	mu  sync.Mutex
	got []string
}

func (e *endings) hook(session string, signedOut bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	how := "ended"
	if signedOut {
		how = "signed out"
	}
	e.got = append(e.got, session+" "+how)
}

func (e *endings) list() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]string(nil), e.got...)
}

// identityOf is who the session cookie sid signs a request in as.
func identityOf(t *testing.T, m *Manager, cookie, sid string) string {
	t.Helper()
	r, _ := http.NewRequest(http.MethodGet, "http://kubeglass.test/api/me", nil)
	r.AddCookie(&http.Cookie{Name: cookie, Value: sid})
	id, err := m.Authenticate(r)
	if err != nil {
		t.Fatalf("Authenticate: %v", err)
	}
	if id.Session == "" || strings.Contains(id.Session, sid) {
		t.Fatalf("the identity's session name %q is empty or holds the cookie's value", id.Session)
	}
	return id.Session
}

// Signing out left the session's shells and log streams running. The
// manager now says when a session ends, by the name its requests carry,
// so the server can close what was opened with it.
func TestOnSessionEnd_SignOut(t *testing.T) {
	h := newHarness(t, harnessOptions{noEndSession: true})
	var ends endings
	h.m.OnSessionEnd(ends.hook)
	h.signIn("/")
	name := identityOf(t, h.m, sessionCookie, h.cookie(sessionCookie).Value)

	csrf := h.session().CSRFToken
	resp := h.do(http.MethodPost, h.url("/auth/logout"), strings.NewReader(url.Values{"csrf": {csrf}}.Encode()),
		map[string]string{"Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin"})
	_ = resp.Body.Close()
	if got := ends.list(); len(got) != 1 || got[0] != name+" signed out" {
		t.Errorf("told %v, want [%s signed out]", got, name)
	}
}

func TestOnSessionEnd_RunsOut(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	var ends endings
	h.m.OnSessionEnd(ends.hook)

	// Noticed by the next request.
	h.signIn("/")
	first := identityOf(t, h.m, sessionCookie, h.cookie(sessionCookie).Value)
	h.clock.Advance(4*time.Hour + time.Second)
	if status, _ := h.me(); status != http.StatusUnauthorized {
		t.Fatalf("/api/me = %d after 4 idle hours, want 401", status)
	}
	// Or by the sweep.
	h.signIn("/")
	second := identityOf(t, h.m, sessionCookie, h.cookie(sessionCookie).Value)
	h.clock.Advance(5 * time.Hour)
	if n := h.m.Sweep(); n != 1 {
		t.Fatalf("Sweep removed %d sessions, want 1", n)
	}
	got := ends.list()
	if len(got) != 2 || got[0] != first+" ended" || got[1] != second+" ended" {
		t.Errorf("told %v, want both sessions as ended", got)
	}
}

// Token mode signs out through the same route.
func TestOnSessionEnd_TokenSignOut(t *testing.T) {
	th := newTokenHarness(t, "sa-token")
	var ends endings
	th.m.OnSessionEnd(ends.hook)
	resp, _ := th.post(`{"token":"sa-token"}`, nil)
	sid := setCookieNamed(resp, sessionCookie).Value
	name := identityOf(t, th.m, sessionCookie, sid)

	sess, err := th.client.Get(th.app.URL + "/auth/session")
	if err != nil {
		t.Fatal(err)
	}
	var info sessionInfo
	_ = json.NewDecoder(sess.Body).Decode(&info)
	_ = sess.Body.Close()
	req, _ := http.NewRequest(http.MethodPost, th.app.URL+"/auth/logout", strings.NewReader(url.Values{"csrf": {info.CSRFToken}}.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	th.client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	out, err := th.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, out.Body)
	_ = out.Body.Close()
	if got := ends.list(); len(got) != 1 || got[0] != name+" signed out" {
		t.Errorf("told %v, want [%s signed out]", got, name)
	}
}

// A long command in a shell in a background tab was ended as idle: the
// page made no requests while the person typed. What they type counts as
// use (Touch, from the hub); a session that has ended stays ended.
func TestTouch_KeepsATypedInSessionFromEndingAsIdle(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	var ends endings
	h.m.OnSessionEnd(ends.hook)
	h.signIn("/")
	name := identityOf(t, h.m, sessionCookie, h.cookie(sessionCookie).Value)

	h.clock.Advance(3 * time.Hour)
	h.m.Touch(name)
	h.m.Touch("not a session")
	h.clock.Advance(3 * time.Hour)
	if n := h.m.Sweep(); n != 0 {
		t.Fatalf("Sweep removed %d sessions three hours after the shell's input, want none", n)
	}
	if status, _ := h.me(); status != http.StatusOK {
		t.Fatalf("/api/me = %d three hours after the shell's input, want 200", status)
	}

	h.clock.Advance(4*time.Hour + time.Second)
	h.m.Touch(name)
	if status, _ := h.me(); status != http.StatusUnauthorized {
		t.Fatalf("/api/me = %d after a touch of a session idle past its timeout, want 401", status)
	}
	if got := ends.list(); len(got) != 1 || got[0] != name+" ended" {
		t.Errorf("told %v, want [%s ended]", got, name)
	}
}

// eventually waits up to five seconds for ok.
func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if ok() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}

// A shell someone kept typing in kept an oidc session past its ID token,
// and past the provider removing the person: Touch never asked the
// provider. Due for a refresh, it refreshes off the input, and a session
// the provider refuses ends, which closes its sockets.
func TestTouch_RefreshesDueTokensAndEndsARefusedSession(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	var ends endings
	h.m.OnSessionEnd(ends.hook)
	h.signIn("/")
	name := identityOf(t, h.m, sessionCookie, h.cookie(sessionCookie).Value)
	e := h.sessionEntry()
	read := func() (string, bool) {
		e.mu.Lock()
		defer e.mu.Unlock()
		return e.s.RefreshToken, e.freshening.Load()
	}
	before, _ := read()

	// Each key typed touches the session. One Touch leaves the refresh to
	// the next when it finds the session's lock held, here at times by
	// read, so these keep typing until it happens.
	h.clock.Advance(58 * time.Minute)
	eventually(t, "the refresh Touch started", func() bool {
		h.m.Touch(name)
		token, busy := read()
		return token != before && !busy
	})

	h.idp.SetFailRefresh(true)
	h.clock.Advance(58 * time.Minute)
	eventually(t, "the refused session to end", func() bool {
		h.m.Touch(name)
		return len(ends.list()) == 1
	})
	if got := ends.list(); got[0] != name+" ended" {
		t.Errorf("told %v, want [%s ended]", got, name)
	}
	if h.session().SignedIn {
		t.Error("the session the provider refused is still signed in")
	}
}

// Touch waited for the session's lock, which a request holds across a
// refresh of up to fifteen seconds: the shell's keys froze meanwhile.
func TestTouch_NeverWaitsForARequestThatHoldsTheSession(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	h.signIn("/")
	name := identityOf(t, h.m, sessionCookie, h.cookie(sessionCookie).Value)
	e := h.sessionEntry()
	e.mu.Lock()
	done := make(chan struct{})
	go func() {
		h.m.Touch(name)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Error("Touch waited for the lock a request holds")
	}
	e.mu.Unlock()
	<-done
}

// A Touch or a request that held a session as it was signed out wrote it
// back to the store, so it could be loaded again after a restart. An
// ended entry is saved no more.
func TestDelete_AnEntryHeldMeanwhileIsntSavedAgain(t *testing.T) {
	h := newHarness(t, harnessOptions{})
	h.signIn("/")
	e := h.sessionEntry()
	h.m.sessions.delete(h.cookie(sessionCookie).Value, true)
	e.mu.Lock()
	e.s.LastSeen = h.clock.Now()
	err := h.m.sessions.save(e)
	e.mu.Unlock()
	if err != nil {
		t.Fatalf("save: %v", err)
	}
	if sealed, _ := h.store.LoginSession(e.key[:]); sealed != nil {
		t.Error("the signed-out session was written back to the store")
	}
}
