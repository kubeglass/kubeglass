// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// fakeTmux is a tmux whose every command fails with output on stderr.
func fakeTmux(t *testing.T, output string) *TmuxManager {
	t.Helper()
	path := filepath.Join(t.TempDir(), "tmux")
	script := "#!/bin/sh\ncat >&2 <<'EOF'\n" + output + "\nEOF\nexit 1\n"
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return &TmuxManager{tmuxPath: path}
}

func TestKillSessionOfAnEndedSession(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fake tmux is a shell script")
	}
	t.Parallel()
	// What tmux says when the session is already gone: tmux 3, older tmux, and no server at all.
	for _, out := range []string{
		"can't find session: kubeglass-alice-shell",
		"session not found: kubeglass-alice-shell",
		"no server running on /private/tmp/tmux-501/default",
	} {
		if err := fakeTmux(t, out).KillSession("kubeglass-alice-shell"); err != nil {
			t.Errorf("%q: %v", out, err)
		}
	}
	if err := fakeTmux(t, "permission denied").KillSession("kubeglass-alice-shell"); err == nil {
		t.Error("another failure is reported")
	}
}
