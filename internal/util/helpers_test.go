// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package util

import (
	"strings"
	"testing"
)

// Truncate tests

func TestTruncate(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		s      string
		maxLen int
		want   string
	}{
		{"short string", "hello", 10, "hello"},
		{"exact length", "hello", 5, "hello"},
		{"truncate", "hello world", 5, "hello"},
		{"zero maxLen", "hello", 0, ""},
		{"negative maxLen", "hello", -1, ""},
		{"empty string", "", 5, ""},
		{"multibyte UTF-8", "héllo wörld", 5, "héllo"},
		{"CJK characters", "你好世界测试", 3, "你好世"},
		{"single char", "x", 1, "x"},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := Truncate(tc.s, tc.maxLen)
			if got != tc.want {
				t.Errorf("Truncate(%q, %d) = %q, want %q", tc.s, tc.maxLen, got, tc.want)
			}
		})
	}
}

// ValidateID tests

func TestValidateID(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		value   string
		wantErr bool
	}{
		{"valid simple", "my-alert-1", false},
		{"valid with dots", "com.example.alert", false},
		{"valid with underscore", "my_alert_id", false},
		{"empty", "", true},
		{"too long", strings.Repeat("a", 257), true},
		{"starts with hyphen", "-invalid", true},
		{"starts with dot", ".invalid", true},
		{"contains space", "invalid id", true},
		{"contains slash", "invalid/id", true},
		{"contains semicolon", "id;evil", true},
		{"max length", "a" + strings.Repeat("b", 255), false},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := ValidateID(tc.value, "test_id")
			if (err != nil) != tc.wantErr {
				t.Errorf("ValidateID(%q) error = %v, wantErr = %v", tc.value, err, tc.wantErr)
			}
		})
	}
}

// ParseIntRange tests

func TestParseIntRange(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		s       string
		min     int
		max     int
		want    int
		wantErr bool
	}{
		{"valid in range", "50", 1, 100, 50, false},
		{"at min", "1", 1, 100, 1, false},
		{"at max", "100", 1, 100, 100, false},
		{"below min", "0", 1, 100, 0, true},
		{"above max", "101", 1, 100, 0, true},
		{"not a number", "abc", 1, 100, 0, true},
		{"empty string", "", 1, 100, 0, true},
		{"negative valid", "-5", -10, 10, -5, false},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := ParseIntRange(tc.s, "test_param", tc.min, tc.max)
			if (err != nil) != tc.wantErr {
				t.Errorf("ParseIntRange(%q) error = %v, wantErr = %v", tc.s, err, tc.wantErr)
			}
			if got != tc.want {
				t.Errorf("ParseIntRange(%q) = %d, want %d", tc.s, got, tc.want)
			}
		})
	}
}
