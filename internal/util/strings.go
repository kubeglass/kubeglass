// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package util

import (
	"net/url"
	"strings"
	"unicode/utf8"
)

// ContainsIgnoreCase reports whether s contains substr, case-insensitively.
// It lowercases both strings once and delegates to strings.Contains, which
// is significantly faster than the previous O(n*m) sliding-window approach
// for long strings.
func ContainsIgnoreCase(s, substr string) bool {
	return strings.Contains(strings.ToLower(s), strings.ToLower(substr))
}

// Truncate returns s truncated to at most maxLen runes. If s has fewer runes
// than maxLen, it is returned unchanged. If maxLen is zero or negative, an
// empty string is returned.
//
// This operates on runes, not bytes, so multi-byte UTF-8 characters are
// never split.
func Truncate(s string, maxLen int) string {
	if maxLen <= 0 {
		return ""
	}
	if utf8.RuneCountInString(s) <= maxLen {
		return s
	}
	// Advance rune-by-rune to find the byte offset of the maxLen-th rune.
	byteOffset := 0
	for i := 0; i < maxLen; i++ {
		_, size := utf8.DecodeRuneInString(s[byteOffset:])
		byteOffset += size
	}
	return s[:byteOffset]
}

// SiteOf is a secret URL with only its scheme and host left, and "…" for
// the rest: https://hooks.slack.com/… says where alerts go without the
// path that lets anyone post there. "" stays "".
func SiteOf(raw string) string {
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "…"
	}
	return u.Scheme + "://" + u.Host + "/…"
}
