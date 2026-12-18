// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package healthscan

import (
	"testing"
)

// checkUnusedConfigMaps

func TestCheckUnusedConfigMaps_Flagged(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		ConfigMaps: []ConfigMapRef{
			{Name: "my-config", Namespace: "default"},
		},
	}
	findings := checkUnusedConfigMaps(snap)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Rule != "CFG-001" {
		t.Errorf("rule = %q, want %q", findings[0].Rule, "CFG-001")
	}
}

func TestCheckUnusedConfigMaps_SystemNamespaceSkipped(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		ConfigMaps: []ConfigMapRef{
			{Name: "coredns", Namespace: "kube-system"},
			{Name: "cluster-info", Namespace: "kube-public"},
			{Name: "lease", Namespace: "kube-node-lease"},
		},
	}
	findings := checkUnusedConfigMaps(snap)
	if len(findings) != 0 {
		t.Errorf("expected 0 findings for system namespace CMs, got %d", len(findings))
	}
}

func TestCheckUnusedConfigMaps_SystemCMSkipped(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		ConfigMaps: []ConfigMapRef{
			{Name: "kube-root-ca.crt", Namespace: "default"},
			{Name: "extension-apiserver-authentication", Namespace: "default"},
		},
	}
	findings := checkUnusedConfigMaps(snap)
	if len(findings) != 0 {
		t.Errorf("expected 0 findings for system CMs, got %d", len(findings))
	}
}

func TestCheckUnusedConfigMaps_Empty(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{}
	findings := checkUnusedConfigMaps(snap)
	if len(findings) != 0 {
		t.Errorf("expected 0 findings for empty snapshot, got %d", len(findings))
	}
}

// checkUnusedSecrets

func TestCheckUnusedSecrets_Flagged(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Secrets: []SecretRef{
			{Name: "my-tls-cert", Namespace: "default"},
		},
	}
	findings := checkUnusedSecrets(snap)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Rule != "CFG-002" {
		t.Errorf("rule = %q, want %q", findings[0].Rule, "CFG-002")
	}
}

func TestCheckUnusedSecrets_SystemNamespaceSkipped(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Secrets: []SecretRef{
			{Name: "my-secret", Namespace: "kube-system"},
		},
	}
	findings := checkUnusedSecrets(snap)
	if len(findings) != 0 {
		t.Errorf("expected 0 findings for kube-system secrets, got %d", len(findings))
	}
}

func TestCheckUnusedSecrets_ToolSecretsSkipped(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Secrets: []SecretRef{
			{Name: "default-token-abc12", Namespace: "default", Type: "kubernetes.io/service-account-token"},
			{Name: "sh.helm.release.v1.web.v3", Namespace: "default", Type: "helm.sh/release.v1"},
			// A name with "token" in it is no reason to skip it.
			{Name: "github-token", Namespace: "default", Type: "Opaque"},
		},
	}
	findings := checkUnusedSecrets(snap)
	if len(findings) != 1 || findings[0].Resource.Name != "github-token" {
		t.Errorf("findings = %+v, want only github-token", findings)
	}
}

func TestCheckUnusedSecrets_Empty(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{}
	findings := checkUnusedSecrets(snap)
	if len(findings) != 0 {
		t.Errorf("expected 0 findings for empty snapshot, got %d", len(findings))
	}
}

// severityOrder - unknown severity

func TestSeverityOrder_Unknown(t *testing.T) {
	t.Parallel()
	got := severityOrder(Severity("unknown"))
	if got != 3 {
		t.Errorf("severityOrder(\"unknown\") = %d, want 3", got)
	}
}

// computeScore - grade C and D boundaries

func TestComputeScore_GradeC(t *testing.T) {
	t.Parallel()
	// 10 criticals = 100 deduction... that's F
	// We need exactly 30 deduction -> score 70 -> grade C
	// 10 warnings = 30 deduction -> score 70
	findings := make([]Finding, 10)
	for i := range findings {
		findings[i].Severity = SeverityWarning
	}
	score, grade := computeScore(findings, map[string]int{"pods": 5})
	if score != 70 {
		t.Errorf("expected score 70, got %d", score)
	}
	if grade != "C" {
		t.Errorf("expected grade C, got %s", grade)
	}
}

func TestComputeScore_GradeD(t *testing.T) {
	t.Parallel()
	// 4 criticals = 40 deduction -> score 60 -> grade D
	findings := make([]Finding, 4)
	for i := range findings {
		findings[i].Severity = SeverityCritical
	}
	score, grade := computeScore(findings, map[string]int{"pods": 5})
	if score != 60 {
		t.Errorf("expected score 60, got %d", score)
	}
	if grade != "D" {
		t.Errorf("expected grade D, got %s", grade)
	}
}

func TestComputeScore_ZeroCounts(t *testing.T) {
	t.Parallel()
	// With empty counts map - totalResources falls back to 1.
	findings := []Finding{{Severity: SeverityInfo}}
	score, grade := computeScore(findings, map[string]int{})
	if score != 99 {
		t.Errorf("expected score 99, got %d", score)
	}
	if grade != "A" {
		t.Errorf("expected grade A, got %s", grade)
	}
}

// buildCategorySummaries - all grade boundaries per category

func TestBuildCategorySummaries_GradeVariations(t *testing.T) {
	t.Parallel()
	findings := []Finding{
		// "pods" -> 1 info = -1 -> score 99 -> grade A
		{Severity: SeverityInfo, Category: "pods"},
		// "config" -> 4 warnings = -12 -> score 88 -> grade B
		{Severity: SeverityWarning, Category: "config"},
		{Severity: SeverityWarning, Category: "config"},
		{Severity: SeverityWarning, Category: "config"},
		{Severity: SeverityWarning, Category: "config"},
		// "security" -> 3 criticals = -30 -> score 70 -> grade C
		{Severity: SeverityCritical, Category: "security"},
		{Severity: SeverityCritical, Category: "security"},
		{Severity: SeverityCritical, Category: "security"},
		// "network" -> 4 criticals = -40 -> score 60 -> grade D
		{Severity: SeverityCritical, Category: "network"},
		{Severity: SeverityCritical, Category: "network"},
		{Severity: SeverityCritical, Category: "network"},
		{Severity: SeverityCritical, Category: "network"},
		// "storage" -> 15 criticals = -150 -> score 0 -> grade F
		{Severity: SeverityCritical, Category: "storage"},
		{Severity: SeverityCritical, Category: "storage"},
		{Severity: SeverityCritical, Category: "storage"},
		{Severity: SeverityCritical, Category: "storage"},
		{Severity: SeverityCritical, Category: "storage"},
		{Severity: SeverityCritical, Category: "storage"},
		{Severity: SeverityCritical, Category: "storage"},
		{Severity: SeverityCritical, Category: "storage"},
		{Severity: SeverityCritical, Category: "storage"},
		{Severity: SeverityCritical, Category: "storage"},
		{Severity: SeverityCritical, Category: "storage"},
		{Severity: SeverityCritical, Category: "storage"},
		{Severity: SeverityCritical, Category: "storage"},
		{Severity: SeverityCritical, Category: "storage"},
		{Severity: SeverityCritical, Category: "storage"},
	}
	cats := buildCategorySummaries(findings)

	tests := []struct {
		cat   string
		grade string
		score int
	}{
		{"pods", "A", 99},
		{"config", "B", 88},
		{"security", "C", 70},
		{"network", "D", 60},
		{"storage", "F", 0},
	}
	for _, tc := range tests {
		cs, ok := cats[tc.cat]
		if !ok {
			t.Errorf("category %q missing", tc.cat)
			continue
		}
		if cs.Grade != tc.grade {
			t.Errorf("category %q: grade = %q, want %q", tc.cat, cs.Grade, tc.grade)
		}
		if cs.Score != tc.score {
			t.Errorf("category %q: score = %d, want %d", tc.cat, cs.Score, tc.score)
		}
	}
}

// checkUnusedConfigMaps - kube-system pod with ConfigMaps

func TestCheckUnusedConfigMaps_KubeSystemPodReferencesSystemCMs(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{
			{
				Name:      "kube-apiserver",
				Namespace: "kube-system",
			},
		},
		ConfigMaps: []ConfigMapRef{
			{Name: "kube-proxy", Namespace: "kube-system"},
			{Name: "my-cm", Namespace: "default"},
		},
	}
	findings := checkUnusedConfigMaps(snap)
	// kube-system CMs are skipped (system namespace filter), "my-cm" in
	// "default" is flagged as unused.
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Resource.Name != "my-cm" {
		t.Errorf("finding resource name = %q, want %q", findings[0].Resource.Name, "my-cm")
	}
}
