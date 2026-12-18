// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package session

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// testRegistryWithKM creates a registry backed by a fake KubeManager
// so that GetOrCreateSession / SwitchContext can complete without panic.
func testRegistryWithKM(t *testing.T) *Registry {
	t.Helper()
	cs := fake.NewSimpleClientset()
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.RegisterTestClusterClient(km, "test-context", cs, nil)
	k8s.RegisterTestClusterClient(km, "other-context", cs, nil)
	return NewRegistry(km, "test-context")
}

// GetOrCreateSession - full create path with real KubeManager

func TestGetOrCreateSession_NewSession(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)

	sc, err := reg.GetOrCreateSession("new-sess-1", "user1", nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if sc.SessionID != "new-sess-1" {
		t.Errorf("SessionID = %q, want %q", sc.SessionID, "new-sess-1")
	}
	if sc.UserID != "user1" {
		t.Errorf("UserID = %q, want %q", sc.UserID, "user1")
	}
	if sc.ActiveContext != "test-context" {
		t.Errorf("ActiveContext = %q, want %q", sc.ActiveContext, "test-context")
	}
	if sc.ClusterClient == nil {
		t.Error("expected non-nil ClusterClient")
	}
	if reg.ActiveSessionCount() != 1 {
		t.Errorf("ActiveSessionCount = %d, want 1", reg.ActiveSessionCount())
	}
}

func TestGetOrCreateSession_ExistingSessionFastPath(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)

	sc1, err := reg.GetOrCreateSession("sess-fast", "user1", nil)
	if err != nil {
		t.Fatalf("create: %v", err)
	}

	sc2, err := reg.GetOrCreateSession("sess-fast", "user1", nil)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if sc1 != sc2 {
		t.Error("expected same session pointer on second call")
	}
	if reg.ActiveSessionCount() != 1 {
		t.Errorf("ActiveSessionCount = %d, want 1", reg.ActiveSessionCount())
	}
}

func TestGetOrCreateSession_EvictsWhenAtCapacity(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)
	reg.SetMaxSessions(2)

	// Create 2 sessions.
	if _, err := reg.GetOrCreateSession("sess-a", "u1", nil); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Millisecond) // ensure different timestamps
	if _, err := reg.GetOrCreateSession("sess-b", "u2", nil); err != nil {
		t.Fatal(err)
	}

	// Third session should evict the oldest (sess-a).
	if _, err := reg.GetOrCreateSession("sess-c", "u3", nil); err != nil {
		t.Fatal(err)
	}
	if reg.ActiveSessionCount() != 2 {
		t.Errorf("ActiveSessionCount = %d, want 2", reg.ActiveSessionCount())
	}
	if _, ok := reg.GetSession("sess-a"); ok {
		t.Error("expected sess-a to be evicted")
	}
}

// SwitchContext - full path with real KubeManager

func TestSwitchContext_Success(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)

	sc, err := reg.GetOrCreateSession("switch-sess", "user1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if sc.ActiveContext != "test-context" {
		t.Fatalf("initial context = %q, want test-context", sc.ActiveContext)
	}

	sc2, err := reg.SwitchContext("switch-sess", "other-context")
	if err != nil {
		t.Fatalf("SwitchContext: %v", err)
	}
	if sc2.ActiveContext != "other-context" {
		t.Errorf("ActiveContext = %q, want other-context", sc2.ActiveContext)
	}
	if sc2.ClusterClient == nil {
		t.Error("expected non-nil ClusterClient after switch")
	}
}

func TestSwitchContext_SameContextNoOp(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)

	if _, err := reg.GetOrCreateSession("noop-sess", "user1", nil); err != nil {
		t.Fatal(err)
	}
	sc, err := reg.SwitchContext("noop-sess", "test-context")
	if err != nil {
		t.Fatalf("SwitchContext: %v", err)
	}
	if sc.ActiveContext != "test-context" {
		t.Errorf("ActiveContext = %q, want test-context", sc.ActiveContext)
	}
}

func TestSwitchContext_BadContext(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)

	if _, err := reg.GetOrCreateSession("bad-ctx-sess", "user1", nil); err != nil {
		t.Fatal(err)
	}
	_, err := reg.SwitchContext("bad-ctx-sess", "nonexistent-ctx")
	if err == nil {
		t.Error("expected error for nonexistent context")
	}
}

// Middleware - full path with real KubeManager

func TestSessionMiddleware_NewSessionCreated(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)
	mw := Middleware(reg)

	handler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sc := GetSessionFromContext(r.Context())
		if sc == nil {
			t.Error("expected non-nil session in context")
			return
		}
		if sc.ActiveContext != "test-context" {
			t.Errorf("ActiveContext = %q, want test-context", sc.ActiveContext)
		}
		w.WriteHeader(http.StatusOK)
	}))

	// Request without session ID -> middleware creates one.
	req := httptest.NewRequest(http.MethodGet, "/api/v1/test", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", rec.Code)
	}
	// Should echo back a session ID header.
	sid := rec.Header().Get(headerSessionID)
	if sid == "" {
		t.Error("expected X-Session-ID in response")
	}
	// Should have set a cookie too.
	cookies := rec.Result().Cookies()
	found := false
	for _, c := range cookies {
		if c.Name == cookieSessionID {
			found = true
			break
		}
	}
	if !found {
		t.Error("expected kubeglass-session-id cookie")
	}
	if reg.ActiveSessionCount() != 1 {
		t.Errorf("ActiveSessionCount = %d, want 1", reg.ActiveSessionCount())
	}
}

func TestSessionMiddleware_ExistingSessionFromHeader(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)
	mw := Middleware(reg)

	// Create a session first, for the identity of an unauthenticated request.
	sc, err := reg.GetOrCreateSession("header-sess", "local-user", nil)
	if err != nil {
		t.Fatal(err)
	}

	var got *Session
	handler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = GetSessionFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodGet, "/api/v1/test", nil)
	req.Header.Set(headerSessionID, "header-sess")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if got != sc {
		t.Error("expected middleware to return existing session")
	}
}

func TestSessionMiddleware_SecureCookieOnHTTPS(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)
	mw := Middleware(reg)

	handler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodGet, "/api/v1/test", nil)
	req.Header.Set("X-Forwarded-Proto", "https")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	cookies := rec.Result().Cookies()
	for _, c := range cookies {
		if c.Name == cookieSessionID {
			if !c.Secure {
				t.Error("cookie should be secure on HTTPS")
			}
			if c.SameSite != http.SameSiteStrictMode {
				t.Error("cookie should have SameSite=Strict")
			}
			return
		}
	}
	t.Error("expected kubeglass-session-id cookie")
}

// GetOrCreateSession - concurrent double-create race

func TestGetOrCreateSession_ConcurrentCreate(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)

	errs := make(chan error, 10)
	for i := 0; i < 10; i++ {
		go func() {
			_, err := reg.GetOrCreateSession("race-sess", "user1", nil)
			errs <- err
		}()
	}
	for i := 0; i < 10; i++ {
		if err := <-errs; err != nil {
			t.Errorf("goroutine %d: %v", i, err)
		}
	}
	if reg.ActiveSessionCount() != 1 {
		t.Errorf("ActiveSessionCount = %d, want 1", reg.ActiveSessionCount())
	}
}

// isValidSessionID additional edge cases

func TestIsValidSessionID_MaxLength(t *testing.T) {
	t.Parallel()
	// Exactly at max length: should be valid.
	longID := ""
	for i := 0; i < maxSessionIDLength; i++ {
		longID += "a"
	}
	if !isValidSessionID(longID) {
		t.Error("expected valid for max-length ID")
	}
	// One over: invalid.
	if isValidSessionID(longID + "x") {
		t.Error("expected invalid for over-max-length ID")
	}
}

// A new session starts on the context start names; start is asked only
// for a new session, and a context whose clients can't be built gives the
// default one.
func TestGetOrCreateSessionOn(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)
	asked := 0
	on := func(name string) func() string { return func() string { asked++; return name } }

	sc, err := reg.GetOrCreateSessionOn("tab-1", "user1", nil, on("other-context"))
	if err != nil || sc.Context() != "other-context" {
		t.Fatalf("new session on %v (%v), want other-context", sc, err)
	}
	if sc, _ := reg.GetOrCreateSessionOn("tab-1", "user1", nil, on("test-context")); sc.Context() != "other-context" || asked != 1 {
		t.Errorf("existing session: on %s, start asked %d times; want other-context, once", sc.Context(), asked)
	}
	if sc, err := reg.GetOrCreateSessionOn("tab-2", "user1", nil, on("missing-context")); err != nil || sc.Context() != "test-context" {
		t.Errorf("unknown context: session on %v (%v), want the default", sc, err)
	}
}

// The middleware starts a new session where the start check allows, from
// the tab's header or a socket's ctx=, and never asks for a session that
// exists.
func TestMiddleware_StartsOnTheTabsCluster(t *testing.T) {
	t.Parallel()
	reg := testRegistryWithKM(t)
	checks := 0
	reg.SetStartCheck(func(_ *http.Request, name string) bool { checks++; return name == "other-context" })
	var got *Session
	next := http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { got = GetSessionFromContext(r.Context()) })

	req := httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil)
	req.Header.Set(headerSessionID, "tab-http")
	req.Header.Set("X-KubeGlass-Context", "other-context")
	Middleware(reg)(next).ServeHTTP(httptest.NewRecorder(), req)
	if got == nil || got.Context() != "other-context" {
		t.Fatalf("session on %v, want other-context", got)
	}
	Middleware(reg)(next).ServeHTTP(httptest.NewRecorder(), req)
	if checks != 1 {
		t.Errorf("checked %d times, want once, for the new session", checks)
	}

	ws := httptest.NewRequest(http.MethodGet, "/ws/watch?sid=tab-ws&ctx=other-context", nil)
	WebSocketMiddleware(reg)(next).ServeHTTP(httptest.NewRecorder(), ws)
	if got == nil || got.Context() != "other-context" {
		t.Errorf("socket's session on %v, want other-context", got)
	}
	refused := httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil)
	refused.Header.Set(headerSessionID, "tab-refused")
	refused.Header.Set("X-KubeGlass-Context", "elsewhere")
	Middleware(reg)(next).ServeHTTP(httptest.NewRecorder(), refused)
	if got == nil || got.Context() != "test-context" {
		t.Errorf("refused start: session on %v, want the default", got)
	}
}
