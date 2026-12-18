// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"strings"
	"testing"
)

func TestTmuxSessionName(t *testing.T) {
	t.Parallel()
	a := tmuxSessionName("alice@example.com", "term-7f1c")
	if a != tmuxSessionName("alice@example.com", "term-7f1c") {
		t.Error("the same tab gets another session")
	}
	if a == tmuxSessionName("alice@example.com", "term-9a2b") {
		t.Error("two tabs share a session")
	}
	if a == tmuxSessionName("alice-example-com", "term-7f1c") {
		t.Error("users whose names differ only in punctuation share a session")
	}
	for _, name := range []string{a, tmuxSessionName("bob", ""), tmuxSessionName(strings.Repeat("x", 300), "a.b:c d;rm -rf")} {
		if len(name) > maxTmuxSessionNameLen || strings.ContainsAny(name, ".: ;'\"$") {
			t.Errorf("name %q isn't safe for tmux and a command line", name)
		}
	}
	if !strings.HasSuffix(tmuxSessionName("bob", ""), "-shell") {
		t.Error("without a tab, the user's one shell")
	}
}
