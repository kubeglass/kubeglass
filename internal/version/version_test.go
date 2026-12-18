// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package version

import (
	"bytes"
	"encoding/json"
	"fmt"
	"runtime"
	"strings"
	"testing"
)

func TestGetVersionInfo_DefaultValues(t *testing.T) {
	t.Parallel()
	info := GetVersionInfo()

	// Without ldflags, defaults should be "dev" and "unknown".
	if info.Version != "dev" {
		t.Errorf("Version = %q, want %q", info.Version, "dev")
	}
	if info.Commit != "unknown" {
		t.Errorf("Commit = %q, want %q", info.Commit, "unknown")
	}
	if info.BuildDate != "unknown" {
		t.Errorf("BuildDate = %q, want %q", info.BuildDate, "unknown")
	}

	// GoVersion and Platform come from runtime - always populated.
	if info.GoVersion != runtime.Version() {
		t.Errorf("GoVersion = %q, want %q", info.GoVersion, runtime.Version())
	}
	expectedPlatform := fmt.Sprintf("%s/%s", runtime.GOOS, runtime.GOARCH)
	if info.Platform != expectedPlatform {
		t.Errorf("Platform = %q, want %q", info.Platform, expectedPlatform)
	}
}

func TestGetVersionInfo_FieldsNotEmpty(t *testing.T) {
	t.Parallel()
	info := GetVersionInfo()

	if info.Version == "" {
		t.Error("Version should not be empty")
	}
	if info.Commit == "" {
		t.Error("Commit should not be empty")
	}
	if info.BuildDate == "" {
		t.Error("BuildDate should not be empty")
	}
	if info.GoVersion == "" {
		t.Error("GoVersion should not be empty")
	}
	if info.Platform == "" {
		t.Error("Platform should not be empty")
	}
}

func TestVersionInfo_JSONFormat(t *testing.T) {
	t.Parallel()
	info := GetVersionInfo()

	data, err := json.Marshal(info)
	if err != nil {
		t.Fatalf("failed to marshal version info: %v", err)
	}

	var m map[string]any
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatalf("failed to unmarshal version info JSON: %v", err)
	}

	requiredKeys := []string{"version", "commit", "buildDate", "goVersion", "platform"}
	for _, key := range requiredKeys {
		if _, ok := m[key]; !ok {
			t.Errorf("JSON missing required key %q", key)
		}
	}
	for _, key := range requiredKeys {
		val, ok := m[key].(string)
		if !ok {
			t.Errorf("JSON key %q is not a string", key)
			continue
		}
		if val == "" {
			t.Errorf("JSON key %q should not be empty", key)
		}
	}
}

func TestVersionInfo_JSONRoundTrip(t *testing.T) {
	t.Parallel()
	original := Info{
		Version:   "v1.2.3",
		Commit:    "abc1234",
		BuildDate: "2026-01-01T00:00:00Z",
		GoVersion: "go1.23",
		Platform:  "linux/amd64",
	}

	data, err := json.Marshal(original)
	if err != nil {
		t.Fatalf("failed to marshal: %v", err)
	}
	var decoded Info
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatalf("failed to unmarshal: %v", err)
	}
	if decoded != original {
		t.Errorf("round-trip mismatch:\n  got:  %+v\n  want: %+v", decoded, original)
	}
}

func TestVersionInfo_String(t *testing.T) {
	t.Parallel()
	info := Info{
		Version:   "v1.0.0",
		Commit:    "abc1234",
		BuildDate: "2026-01-01T00:00:00Z",
		GoVersion: "go1.23",
		Platform:  "linux/amd64",
	}
	s := info.String()
	expectedParts := []string{"KubeGlass/v1.0.0", "commit=abc1234", "built=2026-01-01T00:00:00Z", "go=go1.23", "platform=linux/amd64"}
	for _, part := range expectedParts {
		if !bytes.Contains([]byte(s), []byte(part)) {
			t.Errorf("String() = %q, missing %q", s, part)
		}
	}
}

func TestVersionInfo_UserAgent(t *testing.T) {
	t.Parallel()
	info := Info{Version: "v2.0.0", Commit: "abc1234"}
	ua := info.UserAgent()
	expected := "kubeglass/v2.0.0 (commit abc1234)"
	if ua != expected {
		t.Errorf("UserAgent() = %q, want %q", ua, expected)
	}
}

func TestUserAgent_PackageLevel(t *testing.T) {
	t.Parallel()
	ua := UserAgent()
	if ua == "" {
		t.Error("UserAgent() returned empty string")
	}
	if !strings.Contains(ua, "kubeglass/") {
		t.Errorf("UserAgent() = %q, want prefix 'kubeglass/'", ua)
	}
	if !strings.Contains(ua, "(commit ") {
		t.Errorf("UserAgent() = %q, want to contain '(commit '", ua)
	}
}

func TestPrintVersion(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	PrintVersion(&buf)
	output := buf.String()

	if output == "" {
		t.Fatal("PrintVersion produced no output")
	}

	expectedSubstrings := []string{
		"KubeGlass",
		"Commit:",
		"Built:",
		"Go version:",
		"Platform:",
	}
	for _, sub := range expectedSubstrings {
		if !bytes.Contains([]byte(output), []byte(sub)) {
			t.Errorf("PrintVersion output missing %q, got:\n%s", sub, output)
		}
	}
}

func TestVersionVariables_AreAccessible(t *testing.T) {
	t.Parallel()
	info := GetVersionInfo()
	if info.Version == "" {
		t.Error("Version should not be empty")
	}
	if info.Commit == "" {
		t.Error("Commit should not be empty")
	}
	if info.BuildDate == "" {
		t.Error("BuildDate should not be empty")
	}
}

// Provenance - provenance.go

func TestGetProvenance(t *testing.T) {
	t.Parallel()
	p := GetProvenance()

	if p.BuildOrigin == "" {
		t.Error("BuildOrigin should not be empty")
	}
	if p.SourceIdentity == "" {
		t.Error("SourceIdentity should not be empty")
	}
	if p.Fingerprint == "" {
		t.Error("Fingerprint should not be empty")
	}
	if len(p.Fingerprint) != 16 {
		t.Errorf("Fingerprint length = %d, want 16", len(p.Fingerprint))
	}
}

func TestComputeFingerprint_Deterministic(t *testing.T) {
	t.Parallel()
	fp1 := computeFingerprint()
	fp2 := computeFingerprint()
	if fp1 != fp2 {
		t.Error("computeFingerprint should be deterministic")
	}
}

func TestComputeFingerprint_IsHex(t *testing.T) {
	t.Parallel()
	fp := computeFingerprint()
	for _, c := range fp {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			t.Errorf("fingerprint contains non-hex char: %c", c)
		}
	}
}
