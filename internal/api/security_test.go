// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// validateFilePath - path traversal prevention

func TestValidateFilePath_PathTraversal(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		input   string
		wantErr bool
		wantOut string // expected cleaned path when err == nil
	}{
		{"normal absolute path", "/etc/hosts", false, "/etc/hosts"},
		{"normal nested path", "/var/log/app.log", false, "/var/log/app.log"},
		{"root path", "/", false, "/"},
		{"empty path", "", true, ""},
		{"dot-dot at start", "../etc/passwd", true, ""},
		{"dot-dot in middle", "/var/../etc/passwd", true, ""},
		{"dot-dot at end", "/var/log/..", true, ""},
		{"multiple dot-dots", "/var/../../etc/shadow", true, ""},
		{"encoded dot-dot", "/var/%2e%2e/etc/passwd", false, "/var/%2e%2e/etc/passwd"}, // path.Clean doesn't decode URL encoding
		{"relative path gets rooted", "tmp/file.txt", false, "/tmp/file.txt"},
		{"double slashes", "//etc//hosts", false, "/etc/hosts"},
		{"trailing slash", "/var/log/", false, "/var/log"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got, err := validateFilePath(tt.input)
			if (err != nil) != tt.wantErr {
				t.Errorf("validateFilePath(%q) error = %v, wantErr %v", tt.input, err, tt.wantErr)
				return
			}
			if err == nil && got != tt.wantOut {
				t.Errorf("validateFilePath(%q) = %q, want %q", tt.input, got, tt.wantOut)
			}
		})
	}
}

// validateK8sNamespace - Kubernetes name injection prevention

func TestValidateK8sNamespace_Injection(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		ns      string
		wantErr bool
	}{
		{"valid namespace", "default", false},
		{"valid with hyphens", "kube-system", false},
		{"valid with numbers", "app-123", false},
		{"empty namespace", "", true},
		{"too long (64 chars)", "a234567890123456789012345678901234567890123456789012345678901234", true},
		{"max length (63 chars)", "a23456789012345678901234567890123456789012345678901234567890123", false},
		{"uppercase chars", "Default", true},
		{"spaces", "my namespace", true},
		{"slashes", "default/malicious", true},
		{"semicolons", "default;drop", true},
		{"curly braces (PromQL)", "default}or{bad", true},
		{"backtick injection", "default`cmd`", true},
		{"null byte", "default\x00evil", true},
		{"newline", "default\nevil", true},
		{"starts with hyphen", "-invalid", true},
		{"ends with hyphen", "invalid-", true},
		{"dots", "my.namespace", true},
		{"underscores", "my_namespace", true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			err := validateK8sNamespace(tt.ns)
			if (err != nil) != tt.wantErr {
				t.Errorf("validateK8sNamespace(%q) error = %v, wantErr %v", tt.ns, err, tt.wantErr)
			}
		})
	}
}

// PromQL security constants - verify limits are sensible

func TestPromQueryConstants(t *testing.T) {
	t.Parallel()

	// Body size limit must be reasonable (not too small for legitimate queries,
	// not too large to enable DoS).
	if maxPromQueryBodySize < 1024 {
		t.Errorf("maxPromQueryBodySize = %d, want >= 1024 bytes", maxPromQueryBodySize)
	}
	if maxPromQueryBodySize > 1<<20 { // 1 MB
		t.Errorf("maxPromQueryBodySize = %d, want <= 1 MB to prevent abuse", maxPromQueryBodySize)
	}

	// Query length must prevent regex bomb-style queries.
	if maxPromQueryLength < 256 {
		t.Errorf("maxPromQueryLength = %d, want >= 256 chars for legitimate queries", maxPromQueryLength)
	}
	if maxPromQueryLength > 10000 {
		t.Errorf("maxPromQueryLength = %d, want <= 10000 to prevent abuse", maxPromQueryLength)
	}

	// Range duration must prevent scanning the entire Prometheus TSDB.
	if maxPromQueryRangeDuration.Hours() > 24*60 { // 60 days
		t.Errorf("maxPromQueryRangeDuration = %v, want <= 60 days", maxPromQueryRangeDuration)
	}
}

// ensureSlice - nil-to-empty conversion for JSON safety

func TestEnsureSlice(t *testing.T) {
	t.Parallel()

	t.Run("nil slice returns empty non-nil", func(t *testing.T) {
		t.Parallel()
		var input []string
		result := ensureSlice(input)
		if result == nil {
			t.Error("ensureSlice(nil) returned nil, want non-nil empty slice")
		}
		if len(result) != 0 {
			t.Errorf("ensureSlice(nil) returned len %d, want 0", len(result))
		}
	})

	t.Run("non-nil slice passes through", func(t *testing.T) {
		t.Parallel()
		input := []string{"a", "b"}
		result := ensureSlice(input)
		if len(result) != 2 {
			t.Errorf("ensureSlice([a,b]) returned len %d, want 2", len(result))
		}
	})

	t.Run("empty non-nil slice passes through", func(t *testing.T) {
		t.Parallel()
		input := []int{}
		result := ensureSlice(input)
		if result == nil {
			t.Error("ensureSlice([]int{}) returned nil")
		}
	})
}

// writeError - verify error response structure

func TestWriteError_ResponseStructure(t *testing.T) {
	t.Parallel()

	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "/test", nil)

	writeError(w, r, http.StatusBadRequest, "test_error", "something went wrong")

	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want %d", w.Code, http.StatusBadRequest)
	}

	body := w.Body.String()
	if !strings.Contains(body, `"error":"test_error"`) {
		t.Errorf("response body missing error code: %s", body)
	}
	if !strings.Contains(body, `"message":"something went wrong"`) {
		t.Errorf("response body missing message: %s", body)
	}
	// Must include source location for debugging.
	if !strings.Contains(body, `"source"`) {
		t.Errorf("response body missing source field: %s", body)
	}
}

// requirePathVar - missing parameter returns 400

func TestRequirePathVar_Missing(t *testing.T) {
	t.Parallel()

	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "/test", nil)

	val, ok := requirePathVar(w, r, "name")
	if ok {
		t.Errorf("requirePathVar returned ok=true for missing param, val=%q", val)
	}
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want %d", w.Code, http.StatusBadRequest)
	}
}
