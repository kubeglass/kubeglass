// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"testing"
)

// validateFilePath - path traversal prevention

func TestValidateFilePath(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		input   string
		want    string
		wantErr bool
	}{
		// Valid paths
		{"absolute path", "/etc/hosts", "/etc/hosts", false},
		{"root", "/", "/", false},
		{"nested path", "/var/log/app/data.log", "/var/log/app/data.log", false},
		{"trailing slash cleaned", "/tmp/data/", "/tmp/data", false},
		{"double slash cleaned", "/tmp//data", "/tmp/data", false},

		// Relative paths made absolute
		{"relative becomes absolute", "tmp/data", "/tmp/data", false},
		{"bare filename", "hosts", "/hosts", false},

		// Rejected: empty
		{"empty path", "", "", true},

		// Rejected: path traversal
		{"dotdot simple", "/etc/../passwd", "", true},
		{"dotdot nested", "/a/b/../../etc/shadow", "", true},
		{"dotdot at start", "../etc/passwd", "", true},
		{"dotdot in middle", "/usr/local/../../../etc/passwd", "", true},

		// Two dots inside a name are part of the name.
		{"configmap data dir", "/etc/config/..data", "/etc/config/..data", false},
		{"dots in a file name", "/tmp/notes..txt", "/tmp/notes..txt", false},
		{"four dots", "/....//....//etc/passwd", "/..../..../etc/passwd", false},

		// A container path is a Linux path, wherever KubeGlass runs.
		{"tmp stays tmp", "/tmp", "/tmp", false},
		{"backslash in a name", `/tmp/a\b.txt`, `/tmp/a\b.txt`, false},
		{"backslashes and dots are a name", `/tmp/..\..\etc`, `/tmp/..\..\etc`, false},
		{"a drive letter is a name", `C:\Users\x`, `/C:\Users\x`, false},
		{"a leading backslash is a name", `\tmp`, `/\tmp`, false},

		// Edge cases
		{"dot path", "/.", "/", false},
		{"single dot relative", ".", "/.", false},
		{"path with spaces", "/tmp/my data/file.txt", "/tmp/my data/file.txt", false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got, err := validateFilePath(tt.input)
			if (err != nil) != tt.wantErr {
				t.Errorf("validateFilePath(%q) error = %v, wantErr = %v", tt.input, err, tt.wantErr)
				return
			}
			if !tt.wantErr && got != tt.want {
				t.Errorf("validateFilePath(%q) = %q, want %q", tt.input, got, tt.want)
			}
		})
	}
}

// Security: path traversal attack vectors

func TestValidateFilePath_SecurityVectors(t *testing.T) {
	t.Parallel()

	// Common path traversal attack patterns that must all be rejected.
	attacks := []string{
		"../../etc/passwd",
		"/var/log/../../etc/shadow",
		"/tmp/../../../root/.ssh/id_rsa",
		"/proc/self/../../etc/passwd",
		"/var/log/..",
		"..",
	}

	for _, path := range attacks {
		t.Run(path, func(t *testing.T) {
			t.Parallel()
			_, err := validateFilePath(path)
			if err == nil {
				t.Errorf("validateFilePath(%q) should reject path traversal attempt", path)
			}
		})
	}
}
