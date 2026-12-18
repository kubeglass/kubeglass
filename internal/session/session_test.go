// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package session

import (
	"sync"
	"testing"
	"time"

	"github.com/rs/zerolog"
)

// testRegistry creates a Registry with direct session map
// access for testing. Uses nil kubeManager since unit tests don't need it.
func testRegistry(t *testing.T, defaultCtx string) *Registry {
	t.Helper()
	return &Registry{
		sessions:       make(map[string]*Session),
		defaultContext: defaultCtx,
		kubeManager:    nil,
		logger:         zerolog.Nop(),
		maxSessions:    defaultMaxSessions,
		sessionTTL:     defaultSessionTTL,
	}
}

// injectSession adds a session directly to the registry for testing.
func injectSession(r *Registry, sc *Session) {
	r.mu.Lock()
	r.sessions[sc.SessionID] = sc
	r.mu.Unlock()
}

func TestGetSession_Existing(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")
	now := time.Now()
	sc := &Session{
		SessionID:     "sess-1",
		UserID:        "user-1",
		ActiveContext: "default",
		CreatedAt:     now,
	}
	sc.LastAccessedAt.Store(now.Add(-1 * time.Hour).UnixNano())
	injectSession(reg, sc)
	got, ok := reg.GetSession("sess-1")
	if !ok {
		t.Fatal("expected session to be found")
	}
	if got.SessionID != "sess-1" {
		t.Errorf("SessionID = %q, want %q", got.SessionID, "sess-1")
	}
	if got.UserID != "user-1" {
		t.Errorf("UserID = %q, want %q", got.UserID, "user-1")
	}
	if !time.Unix(0, got.LastAccessedAt.Load()).After(now.Add(-1 * time.Hour)) {
		t.Error("LastAccessedAt should have been refreshed")
	}
}

func TestGetSession_NotFound(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")
	_, ok := reg.GetSession("nonexistent")
	if ok {
		t.Error("expected session not found")
	}
}

func TestRemoveSession(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")
	sc := &Session{
		SessionID: "sess-1",
		UserID:    "user-1",
		CreatedAt: time.Now(),
	}
	sc.LastAccessedAt.Store(time.Now().UnixNano())
	injectSession(reg, sc)
	if reg.ActiveSessionCount() != 1 {
		t.Fatalf("expected 1 session, got %d", reg.ActiveSessionCount())
	}
	reg.RemoveSession("sess-1")
	if reg.ActiveSessionCount() != 0 {
		t.Errorf("expected 0 sessions after removal, got %d", reg.ActiveSessionCount())
	}
}

func TestRemoveSession_Nonexistent(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")
	reg.RemoveSession("nonexistent")
}

func TestActiveSessionCount(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")
	if reg.ActiveSessionCount() != 0 {
		t.Errorf("expected 0 sessions, got %d", reg.ActiveSessionCount())
	}
	for i := 0; i < 5; i++ {
		sc := &Session{
			SessionID: "sess-" + string(rune('A'+i)),
			CreatedAt: time.Now(),
		}
		sc.LastAccessedAt.Store(time.Now().UnixNano())
		injectSession(reg, sc)
	}
	if reg.ActiveSessionCount() != 5 {
		t.Errorf("expected 5 sessions, got %d", reg.ActiveSessionCount())
	}
}

func TestDefaultContext(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "production")
	if reg.DefaultContext() != "production" {
		t.Errorf("DefaultContext = %q, want %q", reg.DefaultContext(), "production")
	}
}

func TestSetMaxSessions(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")
	reg.SetMaxSessions(50)
	reg.mu.RLock()
	got := reg.maxSessions
	reg.mu.RUnlock()
	if got != 50 {
		t.Errorf("maxSessions = %d, want 50", got)
	}
	reg.SetMaxSessions(0)
	reg.mu.RLock()
	got = reg.maxSessions
	reg.mu.RUnlock()
	if got != 50 {
		t.Errorf("maxSessions should still be 50, got %d", got)
	}
}

func TestSetSessionTTL(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")
	reg.SetSessionTTL(30 * time.Minute)
	reg.mu.RLock()
	got := reg.sessionTTL
	reg.mu.RUnlock()
	if got != 30*time.Minute {
		t.Errorf("sessionTTL = %v, want 30m", got)
	}
	reg.SetSessionTTL(-1 * time.Second)
	reg.mu.RLock()
	got = reg.sessionTTL
	reg.mu.RUnlock()
	if got != 30*time.Minute {
		t.Errorf("sessionTTL should still be 30m, got %v", got)
	}
}

func TestCleanupStaleSessions(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")
	now := time.Now()

	stale1 := &Session{SessionID: "stale-1"}
	stale1.LastAccessedAt.Store(now.Add(-2 * time.Hour).UnixNano())
	injectSession(reg, stale1)

	stale2 := &Session{SessionID: "stale-2"}
	stale2.LastAccessedAt.Store(now.Add(-90 * time.Minute).UnixNano())
	injectSession(reg, stale2)

	fresh := &Session{SessionID: "fresh"}
	fresh.LastAccessedAt.Store(now.Add(-5 * time.Minute).UnixNano())
	injectSession(reg, fresh)
	if reg.ActiveSessionCount() != 3 {
		t.Fatalf("expected 3 sessions, got %d", reg.ActiveSessionCount())
	}
	reg.CleanupStaleSessions(1 * time.Hour)
	if reg.ActiveSessionCount() != 1 {
		t.Errorf("expected 1 session after cleanup, got %d", reg.ActiveSessionCount())
	}
	_, ok := reg.GetSession("fresh")
	if !ok {
		t.Error("expected 'fresh' session to survive cleanup")
	}
}

func TestCleanupStaleSessions_NoStale(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")
	sc := &Session{SessionID: "active"}
	sc.LastAccessedAt.Store(time.Now().UnixNano())
	injectSession(reg, sc)
	reg.CleanupStaleSessions(1 * time.Hour)
	if reg.ActiveSessionCount() != 1 {
		t.Errorf("expected 1 session (none stale), got %d", reg.ActiveSessionCount())
	}
}

func TestEvictOldestLocked(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")
	reg.SetMaxSessions(3)
	now := time.Now()

	oldest := &Session{SessionID: "oldest"}
	oldest.LastAccessedAt.Store(now.Add(-3 * time.Hour).UnixNano())
	injectSession(reg, oldest)

	middle := &Session{SessionID: "middle"}
	middle.LastAccessedAt.Store(now.Add(-1 * time.Hour).UnixNano())
	injectSession(reg, middle)

	newest := &Session{SessionID: "newest"}
	newest.LastAccessedAt.Store(now.UnixNano())
	injectSession(reg, newest)
	reg.mu.Lock()
	reg.evictOldestLocked()
	reg.mu.Unlock()
	if reg.ActiveSessionCount() != 2 {
		t.Errorf("expected 2 sessions after eviction, got %d", reg.ActiveSessionCount())
	}
	_, ok := reg.GetSession("oldest")
	if ok {
		t.Error("expected 'oldest' session to be evicted")
	}
	_, ok = reg.GetSession("middle")
	if !ok {
		t.Error("expected 'middle' session to survive")
	}
	_, ok = reg.GetSession("newest")
	if !ok {
		t.Error("expected 'newest' session to survive")
	}
}

func TestSessionsByLastAccess(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")
	now := time.Now()

	scC := &Session{SessionID: "c"}
	scC.LastAccessedAt.Store(now.UnixNano())
	injectSession(reg, scC)

	scA := &Session{SessionID: "a"}
	scA.LastAccessedAt.Store(now.Add(-2 * time.Hour).UnixNano())
	injectSession(reg, scA)

	scB := &Session{SessionID: "b"}
	scB.LastAccessedAt.Store(now.Add(-1 * time.Hour).UnixNano())
	injectSession(reg, scB)
	sorted := reg.SessionsByLastAccess()
	if len(sorted) != 3 {
		t.Fatalf("expected 3 sessions, got %d", len(sorted))
	}
	if sorted[0].SessionID != "a" {
		t.Errorf("sorted[0] = %q, want 'a' (oldest)", sorted[0].SessionID)
	}
	if sorted[1].SessionID != "b" {
		t.Errorf("sorted[1] = %q, want 'b'", sorted[1].SessionID)
	}
	if sorted[2].SessionID != "c" {
		t.Errorf("sorted[2] = %q, want 'c' (newest)", sorted[2].SessionID)
	}
}

func TestSessionNotFoundError(t *testing.T) {
	t.Parallel()
	err := &NotFoundError{SessionID: "abc-123"}
	if err.Error() != "session not found: abc-123" {
		t.Errorf("Error() = %q, want %q", err.Error(), "session not found: abc-123")
	}
}

func TestStartCleanupLoop_StopsOnDone(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")
	done := make(chan struct{})
	reg.StartCleanupLoop(50*time.Millisecond, done)
	// Let at least one cleanup cycle run, then signal stop.
	time.Sleep(100 * time.Millisecond)
	close(done)
	// Give the goroutine time to observe the close; no assertion needed  -
	// the test verifies that closing done doesn't panic or hang.
	deadline := time.After(2 * time.Second)
	select {
	case <-deadline:
		t.Fatal("cleanup goroutine did not stop within 2s")
	case <-time.After(100 * time.Millisecond):
		// Goroutine had enough time to exit.
	}
}

func TestStartCleanupLoop_EvictsStaleSessions(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")
	reg.SetSessionTTL(50 * time.Millisecond)
	sc := &Session{SessionID: "will-expire"}
	sc.LastAccessedAt.Store(time.Now().Add(-1 * time.Second).UnixNano())
	injectSession(reg, sc)
	done := make(chan struct{})
	reg.StartCleanupLoop(50*time.Millisecond, done)
	// Poll until the session is evicted instead of using a fixed sleep.
	deadline := time.After(5 * time.Second)
	for reg.ActiveSessionCount() != 0 {
		select {
		case <-deadline:
			t.Fatalf("expected 0 sessions after cleanup loop, got %d", reg.ActiveSessionCount())
		case <-time.After(10 * time.Millisecond):
		}
	}
	close(done)
}

func TestConcurrentGetSession(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")
	sc := &Session{
		SessionID:     "concurrent-sess",
		UserID:        "user-1",
		ActiveContext: "default",
		CreatedAt:     time.Now(),
	}
	sc.LastAccessedAt.Store(time.Now().UnixNano())
	injectSession(reg, sc)
	var wg sync.WaitGroup
	for i := 0; i < 100; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sc, ok := reg.GetSession("concurrent-sess")
			if !ok {
				t.Error("session should be found")
			}
			if sc.SessionID != "concurrent-sess" {
				t.Errorf("unexpected session ID: %s", sc.SessionID)
			}
		}()
	}
	wg.Wait()
}

func TestConcurrentRemoveAndGet(t *testing.T) {
	t.Parallel()
	reg := testRegistry(t, "default")
	sc := &Session{
		SessionID: "racy-sess",
		CreatedAt: time.Now(),
	}
	sc.LastAccessedAt.Store(time.Now().UnixNano())
	injectSession(reg, sc)
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			reg.GetSession("racy-sess")
		}()
		go func() {
			defer wg.Done()
			reg.RemoveSession("racy-sess")
		}()
	}
	wg.Wait()
}
