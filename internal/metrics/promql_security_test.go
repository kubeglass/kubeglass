// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"testing"
)

func TestSanitizePromQLLabelValue_Injection(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		value   string
		label   string
		wantErr bool
	}{
		{"valid namespace", "default", "namespace", false},
		{"valid with hyphens", "kube-system", "namespace", false},
		{"empty value", "", "namespace", false},
		{"regex star", "default.*", "namespace", true},
		{"regex plus", "default.+", "namespace", true},
		{"regex pipe", "default|evil", "namespace", true},
		{"regex backslash-d", `default\d`, "namespace", true},
		{"curly braces", "default}", "namespace", true},
		{"parentheses", "default)", "namespace", true},
		{"brackets", "default]", "namespace", true},
		{"caret", "default^", "namespace", true},
		{"dollar sign", "default$", "namespace", true},
		{"question mark", "default?", "namespace", true},
		{"double quotes", `default"`, "namespace", true},
		{"backslash", `default\`, "namespace", true},
		{"newline", "default\n", "namespace", true},
		{"null byte", "default\x00", "namespace", true},
		{"semicolon", "default;evil", "namespace", true},
		{"valid alphanumeric", "myapp123", "namespace", false},
		{"dots are regex meta", "my.app", "namespace", false},
		{"valid with underscores", "my_app", "namespace", false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			err := SanitizePromQLLabelValue(tt.value, tt.label)
			if (err != nil) != tt.wantErr {
				t.Errorf("SanitizePromQLLabelValue(%q, %q) error = %v, wantErr %v",
					tt.value, tt.label, err, tt.wantErr)
			}
		})
	}
}

// EscapePromQLLabel - defense-in-depth escaping

func TestEscapePromQLLabel(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		input string
		want  string
	}{
		{"no escaping needed", "default", "default"},
		{"backslash", `a\b`, `a\\b`},
		{"double quote", `a"b`, `a\"b`},
		{"newline", "a\nb", `a\nb`},
		{"carriage return", "a\rb", `a\rb`},
		{"tab", "a\tb", `a\tb`},
		{"null byte stripped", "a\x00b", "ab"},
		{"combined backslash and quote", "a\\\"b", `a\\\"b`},
		{"empty string", "", ""},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := EscapePromQLLabel(tt.input)
			if got != tt.want {
				t.Errorf("EscapePromQLLabel(%q) = %q, want %q", tt.input, got, tt.want)
			}
		})
	}
}

// FuzzSanitizePromQLLabelValue exercises the PromQL label sanitizer with random
// inputs. Must never panic regardless of input.
func FuzzSanitizePromQLLabelValue(f *testing.F) {
	f.Add("")
	f.Add("kube-system")
	f.Add("my_namespace")
	f.Add("pod-123.abc")
	f.Add(".*")
	f.Add("\\d+")
	f.Add("a{1,3}")
	f.Add("[abc]")
	f.Add("a|b")
	f.Add("^start")
	f.Add("end$")
	f.Add("injection\"})")
	f.Add("\x00null")
	f.Add("a\nb")
	f.Add("../../../../etc/passwd")

	f.Fuzz(func(t *testing.T, value string) {
		_ = SanitizePromQLLabelValue(value, "fuzz")
	})
}

// FuzzEscapePromQLLabel exercises the PromQL label escaper with random inputs.
func FuzzEscapePromQLLabel(f *testing.F) {
	f.Add("")
	f.Add("simple")
	f.Add("with\"quotes")
	f.Add("with\\backslash")
	f.Add("\x00\n\r\t")
	f.Add("injection\"})")
	f.Add("a\\\"b")

	f.Fuzz(func(t *testing.T, input string) {
		result := EscapePromQLLabel(input)
		// Result must never contain unescaped double quotes or null bytes.
		for i, ch := range result {
			if ch == '"' && (i == 0 || result[i-1] != '\\') {
				t.Errorf("EscapePromQLLabel(%q) contains unescaped quote at index %d", input, i)
			}
			if ch == 0 {
				t.Errorf("EscapePromQLLabel(%q) contains null byte at index %d", input, i)
			}
		}
	})
}

// Benchmarks

// BenchmarkSanitizePromQLLabelValue measures the hot-path label value
// sanitizer that runs on every metrics query.
func BenchmarkSanitizePromQLLabelValue(b *testing.B) {
	for range b.N {
		_ = SanitizePromQLLabelValue("kube-system", "namespace")
	}
}

// BenchmarkSanitizePromQLLabelValue_Long measures sanitization of a
// realistic long namespace label.
func BenchmarkSanitizePromQLLabelValue_Long(b *testing.B) {
	long := "my-very-long-namespace-name-for-a-multi-tenant-cluster-setup"
	b.ResetTimer()
	for range b.N {
		_ = SanitizePromQLLabelValue(long, "namespace")
	}
}

// BenchmarkEscapePromQLLabel measures the PromQL label escaper used
// before embedding values in query strings.
func BenchmarkEscapePromQLLabel(b *testing.B) {
	for range b.N {
		EscapePromQLLabel("kube-system")
	}
}

// BenchmarkEscapePromQLLabel_Escaping measures escaping cost when the
// input contains characters that must be escaped.
func BenchmarkEscapePromQLLabel_Escaping(b *testing.B) {
	for range b.N {
		EscapePromQLLabel(`value"with\special` + "\n\r\t\x00chars")
	}
}
