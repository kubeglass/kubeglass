// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package gitops

import (
	"testing"
)

func TestParseRepoOrg(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name    string
		repoURL string
		want    string
	}{
		{"HTTPS GitHub", "https://github.com/myorg/myrepo.git", "myorg"},
		{"HTTPS no .git", "https://github.com/myorg/myrepo", "myorg"},
		{"HTTPS nested", "https://gitlab.com/group/subgroup/repo.git", "group"},
		{"SSH GitHub", "git@github.com:myorg/myrepo.git", "myorg"},
		{"SSH GitLab", "git@gitlab.com:team/project.git", "team"},
		{"OCI", "oci://ghcr.io/myorg/charts", "myorg"},
		{"HTTP plain", "http://git.internal.io/engineering/app.git", "engineering"},
		{"empty", "", ""},
		{"bare host", "https://github.com/", ""},
		{"trailing slash", "https://github.com/org/", "org"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := ParseRepoOrg(tc.repoURL)
			if got != tc.want {
				t.Errorf("ParseRepoOrg(%q) = %q, want %q", tc.repoURL, got, tc.want)
			}
		})
	}
}

func TestClusterNameFromServer(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name   string
		server string
		want   string
	}{
		{"in-cluster default svc", "https://kubernetes.default.svc", "in-cluster"},
		{"in-cluster full", "https://kubernetes.default.svc.cluster.local", "in-cluster"},
		{"empty", "", "in-cluster"},
		{"api prefix", "https://api.prod.example.com", "prod.example.com"},
		{"k8s prefix", "https://k8s.staging.example.com", "staging.example.com"},
		{"no prefix", "https://cluster.example.com", "cluster.example.com"},
		{"with port", "https://api.prod.example.com:6443", "prod.example.com"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := ClusterNameFromServer(tc.server)
			if got != tc.want {
				t.Errorf("ClusterNameFromServer(%q) = %q, want %q", tc.server, got, tc.want)
			}
		})
	}
}

func TestMapFromPath(t *testing.T) {
	t.Parallel()
	m := map[string]any{"spec": map[string]any{"name": "test"}, "other": "string"}
	got := mapFromPath(m, "spec")
	if got == nil || got["name"] != "test" {
		t.Fatalf("expected {name: test}, got %v", got)
	}
	if mapFromPath(m, "missing") != nil {
		t.Fatal("expected nil for missing key")
	}
	if mapFromPath(m, "other") != nil {
		t.Fatal("expected nil for non-map value")
	}
	if mapFromPath(nil, "key") != nil {
		t.Fatal("expected nil for nil map")
	}
}

func TestStringFromMap(t *testing.T) {
	t.Parallel()
	m := map[string]any{"name": "hello", "num": 42}
	if got := stringFromMap(m, "name"); got != "hello" {
		t.Errorf("expected hello, got %q", got)
	}
	if got := stringFromMap(m, "missing"); got != "" {
		t.Errorf("expected empty, got %q", got)
	}
	if got := stringFromMap(m, "num"); got != "" {
		t.Errorf("expected empty for non-string, got %q", got)
	}
	if got := stringFromMap(nil, "key"); got != "" {
		t.Errorf("expected empty for nil map, got %q", got)
	}
}

func TestNestedString(t *testing.T) {
	t.Parallel()
	m := map[string]any{
		"spec": map[string]any{
			"source": map[string]any{"repoURL": "https://github.com/org/repo"},
		},
	}
	if got := nestedString(m, "spec", "source", "repoURL"); got != "https://github.com/org/repo" {
		t.Errorf("unexpected: %q", got)
	}
	if got := nestedString(m, "spec", "missing", "key"); got != "" {
		t.Errorf("expected empty for missing path, got %q", got)
	}
	if got := nestedString(m, "missing"); got != "" {
		t.Errorf("expected empty for missing top key, got %q", got)
	}
}

func TestParseSyncStatus(t *testing.T) {
	t.Parallel()
	tests := []struct {
		input string
		want  SyncStatus
	}{
		{"Synced", SyncStatusSynced},
		{"OutOfSync", SyncStatusOutOfSync},
		{"Unknown", SyncStatusUnknown},
		{"", SyncStatusUnknown},
		{"random", SyncStatusUnknown},
	}
	for _, tc := range tests {
		if got := parseSyncStatus(tc.input); got != tc.want {
			t.Errorf("parseSyncStatus(%q) = %q, want %q", tc.input, got, tc.want)
		}
	}
}

func TestParseHealthStatus(t *testing.T) {
	t.Parallel()
	tests := []struct {
		input string
		want  HealthStatus
	}{
		{"Healthy", HealthStatusHealthy},
		{"Degraded", HealthStatusDegraded},
		{"Progressing", HealthStatusProgessing},
		{"Suspended", HealthStatusSuspended},
		{"Missing", HealthStatusMissing},
		{"Unknown", HealthStatusUnknown},
		{"", HealthStatusUnknown},
		{"random", HealthStatusUnknown},
	}
	for _, tc := range tests {
		if got := parseHealthStatus(tc.input); got != tc.want {
			t.Errorf("parseHealthStatus(%q) = %q, want %q", tc.input, got, tc.want)
		}
	}
}

func TestDetectSourceType(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name   string
		source map[string]any
		want   string
	}{
		{"helm chart", map[string]any{"chart": "nginx"}, "helm"},
		{"oci repo", map[string]any{"repoURL": "oci://ghcr.io/org/chart"}, "oci"},
		{"git repo", map[string]any{"repoURL": "https://github.com/org/repo"}, "git"},
		{"no repo", map[string]any{}, "git"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := detectSourceType(tc.source); got != tc.want {
				t.Errorf("detectSourceType(%v) = %q, want %q", tc.source, got, tc.want)
			}
		})
	}
}

func TestExtractCommitFromRevision(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name string
		rev  string
		want string
	}{
		{"branch@sha1:commit", "main@sha1:abc123def456", "abc123def456"},
		{"short SHA", "abc1234", "abc1234"},
		{"full_SHA", "abc123def456abc123def456abc123def456abcd", "abc123def456abc123def456abc123def456abcd"},
		{"too short", "abc", ""},
		{"empty", "", ""},
		{"colon only", "something:commit", "commit"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := extractCommitFromRevision(tc.rev); got != tc.want {
				t.Errorf("extractCommitFromRevision(%q) = %q, want %q", tc.rev, got, tc.want)
			}
		})
	}
}
