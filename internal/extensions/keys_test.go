// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package extensions

import (
	"strings"
	"testing"
)

func TestNormalizeKey(t *testing.T) {
	for in, want := range map[string]string{
		"Shift-1":               "Shift-1",
		"shift-0":               "Shift-0",
		"Ctrl-L":                "Ctrl-L",
		"ctrl-l":                "Ctrl-L",
		"Shift-D":               "Shift-D",
		"d":                     "D",
		"G":                     "G",
		"Shift+Ctrl+k":          "Ctrl-Shift-K",
		"cmd-shift-p":           "Shift-Meta-P",
		"Option-Shift-F":        "Alt-Shift-F",
		"f5":                    "F5",
		"Ctrl-Enter":            "Ctrl-Enter",
		"space":                 "Space",
		"Alt-up":                "Alt-ArrowUp",
		"Ctrl-/":                "Ctrl-/",
		"Alt-Shift-Meta-Ctrl-x": "Ctrl-Alt-Shift-Meta-X",
	} {
		got, err := NormalizeKey(in)
		if err != nil || got != want {
			t.Errorf("NormalizeKey(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	if got, _ := NormalizeKey(" Ctrl-x "); got != "Ctrl-X" {
		t.Errorf("spaces around a key: %q", got)
	}
	for in, why := range map[string]string{
		"":           "empty",
		"Ctrl-":      "isn't a key",
		"Hyper-K":    "isn't Ctrl, Alt, Shift or Meta",
		"Shift-Tab":  "Tab key",
		"Ctrl-F13":   "isn't a key",
		"Shift-Ä":    "isn't a key",
		"Ctrl-Shift": "isn't a key",
	} {
		_, err := NormalizeKey(in)
		if err == nil || !strings.Contains(err.Error(), why) {
			t.Errorf("NormalizeKey(%q) = %v, want an error with %q", in, err, why)
		}
	}
}
