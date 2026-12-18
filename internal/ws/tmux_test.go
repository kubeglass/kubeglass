// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"testing"
	"time"
)

// TmuxManager tests (gated on tmux availability)

func TestTmuxManager_LifeCycle(t *testing.T) {
	if !IsTmuxAvailable() {
		t.Skip("tmux not available")
	}
	t.Parallel()

	tm, err := NewTmuxManager()
	if err != nil {
		t.Fatalf("NewTmuxManager: %v", err)
	}

	sessionName := "kubeglass-test-" + t.Name()

	// Create a session.
	name, err := tm.FindOrCreateSession(sessionName, nil)
	if err != nil {
		t.Fatalf("FindOrCreateSession: %v", err)
	}
	t.Cleanup(func() { tm.KillSession(name) })

	// Session should exist.
	if !tm.sessionExists(name) {
		t.Fatalf("session %q should exist after creation", name)
	}

	// FindOrCreate again should return same name without error.
	name2, err := tm.FindOrCreateSession(sessionName, nil)
	if err != nil {
		t.Fatalf("FindOrCreateSession (second): %v", err)
	}
	if name2 != name {
		t.Errorf("second call returned %q, want %q", name2, name)
	}

	// List sessions should include ours.
	sessions, err := tm.ListSessions()
	if err != nil {
		t.Fatalf("ListSessions: %v", err)
	}
	var found bool
	for _, s := range sessions {
		if s.Name == name {
			found = true
		}
	}
	if !found {
		t.Errorf("session %q not found in ListSessions results", name)
	}

	// Kill the session.
	if err := tm.KillSession(name); err != nil {
		t.Fatalf("KillSession: %v", err)
	}

	// Session should no longer exist.
	if tm.sessionExists(name) {
		t.Error("session should not exist after kill")
	}

	// Killing again should be idempotent.
	if err := tm.KillSession(name); err != nil {
		t.Errorf("KillSession (idempotent): %v", err)
	}
}

// sanitizeTmuxSessionName

func TestSanitizeTmuxSessionName_Periods(t *testing.T) {
	t.Parallel()
	got := sanitizeTmuxSessionName("my.session.name")
	if got != "my-session-name" {
		t.Errorf("got %q, want my-session-name", got)
	}
}

func TestSanitizeTmuxSessionName_Colons(t *testing.T) {
	t.Parallel()
	got := sanitizeTmuxSessionName("my:session:name")
	if got != "my-session-name" {
		t.Errorf("got %q, want my-session-name", got)
	}
}

func TestSanitizeTmuxSessionName_TruncateLong(t *testing.T) {
	t.Parallel()
	long := ""
	for i := 0; i < 200; i++ {
		long += "a"
	}
	got := sanitizeTmuxSessionName(long)
	if len(got) != maxTmuxSessionNameLen {
		t.Errorf("len = %d, want %d", len(got), maxTmuxSessionNameLen)
	}
}

// absoluteLifetimeWatchdog

func TestAbsoluteLifetimeWatchdog(t *testing.T) {
	t.Parallel()
	ts := newMinimalTerminalSession(t, "watchdog-test")

	// Run the watchdog with a very short context.
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()

	done := make(chan struct{})
	go func() {
		ts.absoluteLifetimeWatchdog(ctx)
		close(done)
	}()

	select {
	case <-done:
		// Watchdog exited when context was done - correct behavior.
	case <-time.After(5 * time.Second):
		t.Fatal("absoluteLifetimeWatchdog did not exit after context cancellation")
	}
}
