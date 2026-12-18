// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"os"
	"path/filepath"
	"testing"
)

// The shell on this computer is the user's own $SHELL (fish, ksh,
// Homebrew's bash, a NixOS path) when /etc/shells lists it and it can be
// run, as a login would start it; otherwise one of the usual ones.
func TestLocalShellPath_UsesTheUsersShell(t *testing.T) {
	dir := t.TempDir()
	mine := filepath.Join(dir, "fish")
	if err := os.WriteFile(mine, []byte("#!/bin/sh\n"), 0o755); err != nil { //nolint:gosec // a test shell that has to run
		t.Fatal(err)
	}
	unlisted := filepath.Join(dir, "unlisted")
	if err := os.WriteFile(unlisted, []byte("#!/bin/sh\n"), 0o755); err != nil { //nolint:gosec // as above
		t.Fatal(err)
	}
	notRunnable := filepath.Join(dir, "notrunnable")
	if err := os.WriteFile(notRunnable, []byte("#!/bin/sh\n"), 0o644); err != nil { //nolint:gosec // as above
		t.Fatal(err)
	}
	shells := filepath.Join(dir, "shells")
	list := "# List of acceptable shells\n/bin/sh\n" + mine + "\n" + notRunnable + "\nfish\n"
	if err := os.WriteFile(shells, []byte(list), 0o600); err != nil {
		t.Fatal(err)
	}
	prev := etcShells
	etcShells = shells
	t.Cleanup(func() { etcShells = prev })

	if got := localShellPath(mine); got != mine {
		t.Errorf("SHELL=%s, listed and runnable: got %s", mine, got)
	}
	usual := localShellPath("")
	for _, env := range []string{unlisted, notRunnable, "fish", filepath.Join(dir, "missing")} {
		if got := localShellPath(env); got != usual {
			t.Errorf("SHELL=%s: got %s, want the usual %s", env, got, usual)
		}
	}
}
