// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package extensions

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// modifierOrder is the order NormalizeKey writes modifiers in.
var modifierOrder = []string{"Ctrl", "Alt", "Shift", "Meta"}

var modifierNames = map[string]string{
	"ctrl": "Ctrl", "control": "Ctrl",
	"alt": "Alt", "option": "Alt", "opt": "Alt",
	"shift": "Shift",
	"meta":  "Meta", "cmd": "Meta", "command": "Meta", "super": "Meta", "win": "Meta",
}

// namedKeys are the keys with names, as the browser's KeyboardEvent.key
// writes them (and a few shorter spellings).
var namedKeys = map[string]string{
	"enter": "Enter", "return": "Enter", "space": "Space", "backspace": "Backspace",
	"delete": "Delete", "del": "Delete", "escape": "Escape", "esc": "Escape",
	"insert": "Insert", "home": "Home", "end": "End", "pageup": "PageUp", "pagedown": "PageDown",
	"arrowup": "ArrowUp", "up": "ArrowUp", "arrowdown": "ArrowDown", "down": "ArrowDown",
	"arrowleft": "ArrowLeft", "left": "ArrowLeft", "arrowright": "ArrowRight", "right": "ArrowRight",
}

var functionKey = regexp.MustCompile(`^[fF]([1-9]|1[0-2])$`)

// punctuation are the keys written as their character, unshifted on a US
// layout; the browser side reads them from KeyboardEvent.code.
const punctuation = "/.,;'[]\\=`"

// NormalizeKey writes a key as KubeGlass and the browser compare it:
// modifiers first in the order Ctrl, Alt, Shift, Meta, then the key, with
// letters upper case ("ctrl-l" is "Ctrl-L", "shift-1" is "Shift-1"). It
// takes k9s's spelling (Shift-D, Ctrl-L) and "+" between the parts.
// Letters are the same key in either case; Shift is written out.
func NormalizeKey(s string) (string, error) {
	text := strings.TrimSpace(s)
	if text == "" {
		return "", errors.New("key is empty")
	}
	parts := splitKey(text)
	key := parts[len(parts)-1]
	seen := map[string]bool{}
	for _, p := range parts[:len(parts)-1] {
		m, ok := modifierNames[strings.ToLower(p)]
		if !ok {
			return "", fmt.Errorf("key %q: %q isn't Ctrl, Alt, Shift or Meta", s, p)
		}
		seen[m] = true
	}
	name, err := keyName(key)
	if err != nil {
		return "", fmt.Errorf("key %q: %w", s, err)
	}
	var out []string
	for _, m := range modifierOrder {
		if seen[m] {
			out = append(out, m)
		}
	}
	return strings.Join(append(out, name), "-"), nil
}

// splitKey splits "Ctrl-Shift-K" or "Ctrl+K" into its parts.
func splitKey(s string) []string {
	return strings.FieldsFunc(s, func(r rune) bool { return r == '-' || r == '+' })
}

func keyName(k string) (string, error) {
	switch {
	case k == "":
		return "", errors.New("needs a key after the modifiers")
	case len(k) == 1 && k[0] >= 'a' && k[0] <= 'z', len(k) == 1 && k[0] >= 'A' && k[0] <= 'Z':
		return strings.ToUpper(k), nil
	case len(k) == 1 && k[0] >= '0' && k[0] <= '9':
		return k, nil
	case len(k) == 1 && strings.Contains(punctuation, k):
		return k, nil
	case functionKey.MatchString(k):
		return strings.ToUpper(k), nil
	case strings.EqualFold(k, "tab"):
		return "", errors.New("the Tab key moves between controls, so it can't be one here")
	}
	if name, ok := namedKeys[strings.ToLower(k)]; ok {
		return name, nil
	}
	return "", fmt.Errorf("%q isn't a key KubeGlass knows: use a letter, a digit, F1 to F12, %s or one of %s", k, strings.Join(strings.Split(punctuation, ""), " "), "Enter, Space, Backspace, Delete, Escape, Home, End, PageUp, PageDown and the arrows")
}
