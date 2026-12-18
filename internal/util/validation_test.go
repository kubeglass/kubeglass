// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package util

import (
	"strings"
	"testing"
)

// TestValidateK8sName exercises the ValidateK8sName function with a thorough
// set of table-driven test cases covering valid names, invalid names, edge cases
// (empty strings, boundary lengths), and various character combinations.
func TestValidateK8sName(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		value   string
		label   string
		wantErr bool
		errMsg  string // substring expected in the error message
	}{
		// Valid names
		{
			name:    "empty string is valid (callers check separately)",
			value:   "",
			label:   "resource",
			wantErr: false,
		},
		{
			name:    "single lowercase letter",
			value:   "a",
			label:   "namespace",
			wantErr: false,
		},
		{
			name:    "single digit",
			value:   "0",
			label:   "pod",
			wantErr: false,
		},
		{
			name:    "simple lowercase name",
			value:   "my-pod",
			label:   "pod",
			wantErr: false,
		},
		{
			name:    "name with dots",
			value:   "my.service.name",
			label:   "service",
			wantErr: false,
		},
		{
			name:    "name with hyphens and dots",
			value:   "kube-system.default-pool",
			label:   "namespace",
			wantErr: false,
		},
		{
			name:    "all digits",
			value:   "12345",
			label:   "resource",
			wantErr: false,
		},
		{
			name:    "alphanumeric mix",
			value:   "app2v3",
			label:   "deployment",
			wantErr: false,
		},
		{
			name:    "exactly 253 characters",
			value:   "a" + strings.Repeat("b", 251) + "c",
			label:   "resource",
			wantErr: false,
		},
		{
			name:    "two character name",
			value:   "ab",
			label:   "pod",
			wantErr: false,
		},

		// Invalid: too long
		{
			name:    "254 characters is too long",
			value:   strings.Repeat("a", 254),
			label:   "resource",
			wantErr: true,
			errMsg:  "at most 253 characters",
		},
		{
			name:    "500 characters is too long",
			value:   strings.Repeat("x", 500),
			label:   "namespace",
			wantErr: true,
			errMsg:  "at most 253 characters",
		},

		// Invalid: bad characters
		{
			name:    "uppercase letters",
			value:   "MyPod",
			label:   "pod",
			wantErr: true,
			errMsg:  "is invalid",
		},
		{
			name:    "underscores not allowed",
			value:   "my_pod",
			label:   "pod",
			wantErr: true,
			errMsg:  "is invalid",
		},
		{
			name:    "spaces not allowed",
			value:   "my pod",
			label:   "pod",
			wantErr: true,
			errMsg:  "is invalid",
		},
		{
			name:    "special characters not allowed",
			value:   "my@pod",
			label:   "pod",
			wantErr: true,
			errMsg:  "is invalid",
		},
		{
			name:    "slash not allowed",
			value:   "my/pod",
			label:   "pod",
			wantErr: true,
			errMsg:  "is invalid",
		},
		{
			name:    "colon not allowed",
			value:   "my:pod",
			label:   "pod",
			wantErr: true,
			errMsg:  "is invalid",
		},

		// Invalid: must start/end with alphanumeric
		{
			name:    "starts with hyphen",
			value:   "-my-pod",
			label:   "pod",
			wantErr: true,
			errMsg:  "is invalid",
		},
		{
			name:    "ends with hyphen",
			value:   "my-pod-",
			label:   "pod",
			wantErr: true,
			errMsg:  "is invalid",
		},
		{
			name:    "starts with dot",
			value:   ".my-pod",
			label:   "pod",
			wantErr: true,
			errMsg:  "is invalid",
		},
		{
			name:    "ends with dot",
			value:   "my-pod.",
			label:   "pod",
			wantErr: true,
			errMsg:  "is invalid",
		},
		{
			name:    "only a hyphen",
			value:   "-",
			label:   "resource",
			wantErr: true,
			errMsg:  "is invalid",
		},
		{
			name:    "only a dot",
			value:   ".",
			label:   "resource",
			wantErr: true,
			errMsg:  "is invalid",
		},

		// Label appears in error
		{
			name:    "error message includes the label",
			value:   "INVALID",
			label:   "deployment",
			wantErr: true,
			errMsg:  "deployment",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			err := ValidateK8sName(tt.value, tt.label)
			if tt.wantErr {
				if err == nil {
					t.Fatalf("ValidateK8sName(%q, %q) = nil, want error containing %q",
						tt.value, tt.label, tt.errMsg)
				}
				if tt.errMsg != "" && !strings.Contains(err.Error(), tt.errMsg) {
					t.Errorf("error %q does not contain expected substring %q", err.Error(), tt.errMsg)
				}
			} else if err != nil {
				t.Fatalf("ValidateK8sName(%q, %q) = %v, want nil", tt.value, tt.label, err)
			}
		})
	}
}

// TestValidateK8sName_BoundaryLength checks the 253-character boundary is exact.
func TestValidateK8sName_BoundaryLength(t *testing.T) {
	t.Parallel()

	t.Run("253 chars accepted", func(t *testing.T) {
		t.Parallel()
		name := strings.Repeat("a", 253)
		if err := ValidateK8sName(name, "test"); err != nil {
			t.Errorf("expected 253-char name to be valid, got: %v", err)
		}
	})

	t.Run("254 chars rejected", func(t *testing.T) {
		t.Parallel()
		name := strings.Repeat("a", 254)
		if err := ValidateK8sName(name, "test"); err == nil {
			t.Error("expected 254-char name to be rejected")
		}
	})
}

// FuzzValidateK8sName exercises ValidateK8sName with random inputs to find panics,
// hangs, or unexpected crashes. The function should never panic regardless of input.
func FuzzValidateK8sName(f *testing.F) {
	// Seed corpus with representative inputs.
	f.Add("")
	f.Add("my-pod")
	f.Add("a")
	f.Add("0")
	f.Add("my.pod.name")
	f.Add(strings.Repeat("a", 253))
	f.Add(strings.Repeat("a", 254))
	f.Add("UPPERCASE")
	f.Add("-starts-with-dash")
	f.Add("ends-with-dash-")
	f.Add("has space")
	f.Add("has\nnewline")
	f.Add("has\x00null")
	f.Add("../../../../etc/passwd")
	f.Add("name; DROP TABLE pods;--")
	f.Add("<script>alert(1)</script>")
	f.Add("名前") // unicode

	f.Fuzz(func(t *testing.T, name string) {
		// ValidateK8sName must never panic.
		_ = ValidateK8sName(name, "fuzz")
	})
}

// FuzzValidatePort exercises ValidatePort with random port values.
func FuzzValidatePort(f *testing.F) {
	f.Add(80)
	f.Add(0)
	f.Add(-1)
	f.Add(65535)
	f.Add(65536)
	f.Add(99999)

	f.Fuzz(func(t *testing.T, port int) {
		_ = ValidatePort(port)
	})
}

// FuzzValidateID exercises ValidateID with random strings.
func FuzzValidateID(f *testing.F) {
	f.Add("abc-123")
	f.Add("")
	f.Add("a")
	f.Add("test.drift-policy_v2")
	f.Add("../../../etc/passwd")
	f.Add("id\x00null")
	f.Add(strings.Repeat("a", 257))

	f.Fuzz(func(t *testing.T, value string) {
		err := ValidateID(value, "id")
		if err == nil {
			if value == "" || len(value) > 256 {
				t.Errorf("expected error for value len=%d", len(value))
			}
		}
	})
}

// FuzzParseIntRange exercises ParseIntRange with random strings and bounds.
func FuzzParseIntRange(f *testing.F) {
	f.Add("42", 0, 100)
	f.Add("0", 0, 0)
	f.Add("-1", 0, 100)
	f.Add("abc", 0, 100)
	f.Add("999999999999999999999", 0, 100)
	f.Add("100", 100, 100)

	f.Fuzz(func(t *testing.T, s string, min, max int) {
		_, _ = ParseIntRange(s, "test", min, max)
	})
}

// BenchmarkValidateK8sName measures the hot-path name validation.
func BenchmarkValidateK8sName(b *testing.B) {
	for range b.N {
		_ = ValidateK8sName("my-nginx-deployment-abc123", "name")
	}
}

// BenchmarkValidateID measures the hot-path ID validation.
func BenchmarkValidateID(b *testing.B) {
	for range b.N {
		_ = ValidateID("drift-policy-abc-123.v2", "id")
	}
}
