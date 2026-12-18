// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package session

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/middleware"
)

func TestGetOrCreateSession_BelongsToItsCreator(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)

	alice, err := reg.GetOrCreateSession("alice-tab", "alice", []string{"dev", "ops"})
	if err != nil {
		t.Fatal(err)
	}
	// The same user gets it back, whatever their groups are now: groups
	// change while someone signs in again, and the session only says which
	// cluster the tab is on.
	for _, groups := range [][]string{{"ops", "dev"}, {"dev"}, nil} {
		again, err := reg.GetOrCreateSession("alice-tab", "alice", groups)
		if err != nil || again != alice {
			t.Fatalf("alice in %v: got %p, %v; want the session", groups, again, err)
		}
	}
	if _, err := reg.GetOrCreateSession("alice-tab", "bob", []string{"dev", "ops"}); !errors.Is(err, ErrNotOwner) {
		t.Errorf("another user: err = %v, want ErrNotOwner", err)
	}
}

// One user opening many sessions makes room among their own, not by
// pushing out other people's: a tab whose session went would move to the
// default cluster.
func TestGetOrCreateSession_OneUserCantEvictOthers(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)
	reg.SetMaxSessions(200)
	alice, err := reg.GetOrCreateSession("alice-tab", "alice", nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := range 300 {
		if _, err := reg.GetOrCreateSession(fmt.Sprintf("mallory-%d", i), "mallory", nil); err != nil {
			t.Fatal(err)
		}
	}
	if got, ok := reg.GetSession("alice-tab"); !ok || got != alice {
		t.Error("alice's session was evicted to make room for mallory's")
	}
	if _, ok := reg.GetSession("mallory-299"); !ok {
		t.Error("mallory's newest session is missing")
	}
	if n := reg.ActiveSessionCount(); n > 1+defaultMaxSessionsPerUser {
		t.Errorf("%d sessions, want mallory's capped", n)
	}
}

func TestSessionMiddleware_AnotherUsersIDStartsANewSession(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)
	alice, err := reg.GetOrCreateSession("alice-tab", "alice", nil)
	if err != nil {
		t.Fatal(err)
	}

	var got *Session
	handler := Middleware(reg)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = GetSessionFromContext(r.Context())
		if _, err := reg.SwitchContext(got.SessionID, "other-context"); err != nil {
			t.Error(err)
		}
	}))
	req := httptest.NewRequest(http.MethodGet, "/api/v1/contexts", nil)
	req.Header.Set(headerSessionID, "alice-tab")
	req = req.WithContext(context.WithValue(req.Context(), middleware.ContextKeyUserID, "bob"))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if got == nil || got == alice || got.UserID != "bob" {
		t.Fatalf("bob got %+v, want a session of his own", got)
	}
	if id := rec.Header().Get(headerSessionID); id == "alice-tab" || id != got.SessionID {
		t.Errorf("X-Session-ID = %q, want bob's new session %q", id, got.SessionID)
	}
	if alice.Context() != "test-context" {
		t.Errorf("alice's session moved to %q; bob's switch must not touch it", alice.Context())
	}
}

func TestWebSocketMiddleware_TakesTheSessionFromTheQuery(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)
	tab, err := reg.GetOrCreateSession("tab-1", "local-user", nil)
	if err != nil {
		t.Fatal(err)
	}

	serve := func(mw func(http.Handler) http.Handler, target string) *Session {
		var got *Session
		mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			got = GetSessionFromContext(r.Context())
		})).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, target, nil))
		return got
	}

	if got := serve(WebSocketMiddleware(reg), "/ws/watch?resource=pods&sid=tab-1"); got != tab {
		t.Errorf("WebSocket with sid: got %+v, want the tab's session", got)
	}
	// The API takes the ID from the header or cookie only.
	if got := serve(Middleware(reg), "/api/v1/pods?sid=tab-1"); got == nil || got == tab {
		t.Errorf("API with sid in the query: got %+v, want a new session", got)
	}
}

// openTab is a tab's session: created, then used again, as every request
// of the page sends its ID.
func openTab(t *testing.T, reg *Registry, id, user string) *Session {
	t.Helper()
	sc, err := reg.GetOrCreateSession(id, user, nil)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Microsecond)
	if again, err := reg.GetOrCreateSession(id, user, nil); err != nil || again != sc {
		t.Fatalf("the tab's session again: %p, %v", again, err)
	}
	return sc
}

// An API client that sends no session ID (kubeglass mcp) gets a new
// session per request. At a cap, those go first: an open tab keeps its
// session and its cluster, signed in or not.
func TestGetOrCreateSession_APIClientsDontPushOutTabs(t *testing.T) {
	t.Parallel()
	for _, user := range []string{"local-user", "alice"} {
		reg := testRegistryWithKM(t)
		reg.SetMaxSessions(20)
		reg.maxPerUser = 10
		tab := openTab(t, reg, "tab-1", user)
		if _, err := reg.SwitchContext("tab-1", "other-context"); err != nil {
			t.Fatal(err)
		}
		for i := range 200 {
			if _, err := reg.GetOrCreateSession(fmt.Sprintf("mcp-%d", i), user, nil); err != nil {
				t.Fatal(err)
			}
		}
		if got, ok := reg.GetSession("tab-1"); !ok || got != tab || got.Context() != "other-context" {
			t.Errorf("%s: the open tab's session was pushed out by an API client's", user)
		}
	}
}

// Without sign-in there is one person, whose tabs are bounded only by the
// registry's size, not by the per-user cap that keeps one user from
// pushing out others.
func TestGetOrCreateSession_LocalUserHasNoPerUserCap(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)
	reg.maxPerUser = 5
	for i := range 12 {
		openTab(t, reg, fmt.Sprintf("tab-%d", i), "local-user")
	}
	if n := reg.ActiveSessionCount(); n != 12 {
		t.Errorf("%d sessions, want all 12 of local-user's tabs", n)
	}
}

// When only tabs are left to make room among, the least recently used
// one goes. Its next request starts a session on the default cluster,
// and the page, which sends the cluster it shows, is refused (409
// context_mismatch) and moves to that one rather than act on another.
func TestGetOrCreateSession_ATabPushedOutStartsOnTheDefaultCluster(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)
	reg.SetMaxSessions(3)
	openTab(t, reg, "tab-1", "local-user")
	if _, err := reg.SwitchContext("tab-1", "other-context"); err != nil {
		t.Fatal(err)
	}
	for i := 2; i <= 4; i++ {
		openTab(t, reg, fmt.Sprintf("tab-%d", i), "local-user")
	}
	if _, ok := reg.GetSession("tab-1"); ok {
		t.Fatal("the least recently used tab should have gone")
	}
	back, err := reg.GetOrCreateSession("tab-1", "local-user", nil)
	if err != nil || back.Context() != "test-context" {
		t.Fatalf("back: %v, %v; want a session on the default cluster", back, err)
	}
}
