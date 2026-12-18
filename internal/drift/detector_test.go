// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package drift

import (
	"context"
	"testing"

	"github.com/kubeglass/kubeglass/internal/inventory"
	"github.com/kubeglass/kubeglass/internal/store"
)

// OperatorVersionDrift tests

func TestOperatorVersionDrift_Name(t *testing.T) {
	t.Parallel()
	d := &OperatorVersionDrift{}
	if got := d.Name(); got != "operator-version" {
		t.Errorf("Name() = %q, want %q", got, "operator-version")
	}
}

func TestOperatorVersionDrift_NoTargets(t *testing.T) {
	t.Parallel()
	d := &OperatorVersionDrift{}
	ref := &inventory.ClusterInventory{
		ContextName: "prod",
		Operators:   []inventory.InstalledOperator{{Name: "prometheus", Version: "v0.70.0"}},
	}
	findings, err := d.Detect(context.Background(), ref, map[string]*inventory.ClusterInventory{})
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 0 {
		t.Errorf("expected 0 findings, got %d", len(findings))
	}
}

func TestOperatorVersionDrift_MatchingOperators(t *testing.T) {
	t.Parallel()
	d := &OperatorVersionDrift{}
	ref := &inventory.ClusterInventory{
		ContextName: "prod",
		Operators:   []inventory.InstalledOperator{{Name: "cert-manager", Version: "v1.14.0"}},
	}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", Operators: []inventory.InstalledOperator{{Name: "cert-manager", Version: "v1.14.0"}}},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 0 {
		t.Errorf("expected 0 findings for matching versions, got %d", len(findings))
	}
}

func TestOperatorVersionDrift_VersionMismatch(t *testing.T) {
	t.Parallel()
	d := &OperatorVersionDrift{}
	ref := &inventory.ClusterInventory{
		ContextName: "prod",
		Operators:   []inventory.InstalledOperator{{Name: "prometheus", Version: "v0.70.0"}},
	}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", Operators: []inventory.InstalledOperator{{Name: "prometheus", Version: "v0.68.0"}}},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Differences[0].Path != "spec.version" {
		t.Errorf("diff path = %q, want %q", findings[0].Differences[0].Path, "spec.version")
	}
}

func TestOperatorVersionDrift_MissingInTarget(t *testing.T) {
	t.Parallel()
	d := &OperatorVersionDrift{}
	ref := &inventory.ClusterInventory{
		ContextName: "prod",
		Operators:   []inventory.InstalledOperator{{Name: "kiali", Version: "v1.80.0"}},
	}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", Operators: nil},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Severity != SeverityWarning {
		t.Errorf("severity = %q, want %q", findings[0].Severity, SeverityWarning)
	}
	if findings[0].Differences[0].Path != "presence" {
		t.Errorf("diff path = %q, want %q", findings[0].Differences[0].Path, "presence")
	}
}

func TestOperatorVersionDrift_ExtraInTarget(t *testing.T) {
	t.Parallel()
	d := &OperatorVersionDrift{}
	ref := &inventory.ClusterInventory{ContextName: "prod", Operators: nil}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", Operators: []inventory.InstalledOperator{{Name: "extra-op", Version: "v1.0.0"}}},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding for extra op, got %d", len(findings))
	}
	if findings[0].Severity != SeverityInfo {
		t.Errorf("severity = %q, want %q", findings[0].Severity, SeverityInfo)
	}
}

// HelmReleaseDrift tests

func TestHelmReleaseDrift_Name(t *testing.T) {
	t.Parallel()
	d := &HelmReleaseDrift{}
	if got := d.Name(); got != "helm-release" {
		t.Errorf("Name() = %q, want %q", got, "helm-release")
	}
}

func TestHelmReleaseDrift_ChartVersionDiff(t *testing.T) {
	t.Parallel()
	d := &HelmReleaseDrift{}
	ref := &inventory.ClusterInventory{
		ContextName:  "prod",
		HelmReleases: []inventory.HelmRelease{{Name: "ingress-nginx", Namespace: "ingress", ChartVersion: "4.10.0", AppVersion: "1.10.0"}},
	}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", HelmReleases: []inventory.HelmRelease{{Name: "ingress-nginx", Namespace: "ingress", ChartVersion: "4.9.0", AppVersion: "1.10.0"}}},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Differences[0].Path != "chartVersion" {
		t.Errorf("diff path = %q, want %q", findings[0].Differences[0].Path, "chartVersion")
	}
}

func TestHelmReleaseDrift_MissingRelease(t *testing.T) {
	t.Parallel()
	d := &HelmReleaseDrift{}
	ref := &inventory.ClusterInventory{
		ContextName:  "prod",
		HelmReleases: []inventory.HelmRelease{{Name: "cert-manager", Namespace: "cert-manager", ChartVersion: "1.14.0"}},
	}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", HelmReleases: nil},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Severity != SeverityWarning {
		t.Errorf("severity = %q, want %q", findings[0].Severity, SeverityWarning)
	}
}

func TestHelmReleaseDrift_ValuesHashDiff(t *testing.T) {
	t.Parallel()
	d := &HelmReleaseDrift{}
	ref := &inventory.ClusterInventory{
		ContextName:  "prod",
		HelmReleases: []inventory.HelmRelease{{Name: "app", Namespace: "default", ChartVersion: "1.0.0", ValuesHash: "abc123"}},
	}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", HelmReleases: []inventory.HelmRelease{{Name: "app", Namespace: "default", ChartVersion: "1.0.0", ValuesHash: "def456"}}},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	found := false
	for _, d := range findings[0].Differences {
		if d.Path == "valuesHash" {
			found = true
		}
	}
	if !found {
		t.Error("expected valuesHash difference")
	}
}

func TestHelmReleaseDrift_Matching(t *testing.T) {
	t.Parallel()
	d := &HelmReleaseDrift{}
	ref := &inventory.ClusterInventory{
		ContextName:  "prod",
		HelmReleases: []inventory.HelmRelease{{Name: "app", Namespace: "default", ChartVersion: "1.0.0", AppVersion: "2.0.0"}},
	}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", HelmReleases: []inventory.HelmRelease{{Name: "app", Namespace: "default", ChartVersion: "1.0.0", AppVersion: "2.0.0"}}},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 0 {
		t.Errorf("expected no findings for matching releases, got %d", len(findings))
	}
}

// CRDSchemaDrift tests

func TestCRDSchemaDrift_Name(t *testing.T) {
	t.Parallel()
	d := &CRDSchemaDrift{}
	if got := d.Name(); got != "crd-schema" {
		t.Errorf("Name() = %q, want %q", got, "crd-schema")
	}
}

func TestCRDSchemaDrift_StoredVersionDiff(t *testing.T) {
	t.Parallel()
	d := &CRDSchemaDrift{}
	ref := &inventory.ClusterInventory{
		ContextName: "prod",
		CRDs:        []inventory.InstalledCRD{{Group: "cert-manager.io", Kind: "Certificate", StoredVersion: "v1"}},
	}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", CRDs: []inventory.InstalledCRD{{Group: "cert-manager.io", Kind: "Certificate", StoredVersion: "v1beta1"}}},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Differences[0].Path != "storedVersion" {
		t.Errorf("diff path = %q, want %q", findings[0].Differences[0].Path, "storedVersion")
	}
}

func TestCRDSchemaDrift_MissingCRD(t *testing.T) {
	t.Parallel()
	d := &CRDSchemaDrift{}
	ref := &inventory.ClusterInventory{
		ContextName: "prod",
		CRDs:        []inventory.InstalledCRD{{Group: "gateway.networking.k8s.io", Kind: "Gateway", StoredVersion: "v1"}},
	}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", CRDs: nil},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Differences[0].Path != "presence" {
		t.Errorf("diff path = %q, want %q", findings[0].Differences[0].Path, "presence")
	}
}

// K8sVersionSkew tests

func TestK8sVersionSkew_Name(t *testing.T) {
	t.Parallel()
	d := &K8sVersionSkew{}
	if got := d.Name(); got != "k8s-version-skew" {
		t.Errorf("Name() = %q, want %q", got, "k8s-version-skew")
	}
}

func TestK8sVersionSkew_NoSkew(t *testing.T) {
	t.Parallel()
	d := &K8sVersionSkew{MaxSkew: 1}
	ref := &inventory.ClusterInventory{ContextName: "prod", KubernetesVersion: "v1.30.2"}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", KubernetesVersion: "v1.30.4"},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 0 {
		t.Errorf("expected 0 findings for same minor version, got %d", len(findings))
	}
}

func TestK8sVersionSkew_MinorSkewWithinLimit(t *testing.T) {
	t.Parallel()
	d := &K8sVersionSkew{MaxSkew: 1}
	ref := &inventory.ClusterInventory{ContextName: "prod", KubernetesVersion: "v1.30.2"}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", KubernetesVersion: "v1.29.5"},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Severity != SeverityInfo {
		t.Errorf("severity = %q, want %q (within max skew)", findings[0].Severity, SeverityInfo)
	}
}

func TestK8sVersionSkew_MinorSkewExceedsLimit(t *testing.T) {
	t.Parallel()
	d := &K8sVersionSkew{MaxSkew: 1}
	ref := &inventory.ClusterInventory{ContextName: "prod", KubernetesVersion: "v1.30.2"}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", KubernetesVersion: "v1.28.1"},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Severity != SeverityWarning {
		t.Errorf("severity = %q, want %q (exceeds max skew)", findings[0].Severity, SeverityWarning)
	}
}

func TestK8sVersionSkew_CriticalSkew(t *testing.T) {
	t.Parallel()
	d := &K8sVersionSkew{MaxSkew: 1}
	ref := &inventory.ClusterInventory{ContextName: "prod", KubernetesVersion: "v1.30.0"}
	targets := map[string]*inventory.ClusterInventory{
		"old": {ContextName: "old", KubernetesVersion: "v1.27.0"},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Severity != SeverityCritical {
		t.Errorf("severity = %q, want %q", findings[0].Severity, SeverityCritical)
	}
}

func TestK8sVersionSkew_DefaultMaxSkew(t *testing.T) {
	t.Parallel()
	d := &K8sVersionSkew{} // MaxSkew defaults to 0 -> treated as 1
	ref := &inventory.ClusterInventory{ContextName: "prod", KubernetesVersion: "v1.30.0"}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", KubernetesVersion: "v1.28.0"},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
}

func TestK8sVersionSkew_InvalidVersion(t *testing.T) {
	t.Parallel()
	d := &K8sVersionSkew{MaxSkew: 1}
	ref := &inventory.ClusterInventory{ContextName: "prod", KubernetesVersion: "invalid"}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", KubernetesVersion: "v1.30.0"},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	// Should skip when version is unparseable (minor=0).
	if len(findings) != 0 {
		t.Errorf("expected 0 findings for invalid version, got %d", len(findings))
	}
}

// GitOpsSyncDrift tests

func TestGitOpsSyncDrift_Name(t *testing.T) {
	t.Parallel()
	d := &GitOpsSyncDrift{}
	if got := d.Name(); got != "gitops-sync" {
		t.Errorf("Name() = %q, want %q", got, "gitops-sync")
	}
}

func TestGitOpsSyncDrift_OutOfSync(t *testing.T) {
	t.Parallel()
	d := &GitOpsSyncDrift{}
	ref := &inventory.ClusterInventory{ContextName: "prod"}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", GitOpsApps: []inventory.GitOpsApp{
			{Name: "web-app", Namespace: "apps", SyncStatus: "OutOfSync", HealthStatus: "Healthy"},
		}},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Severity != SeverityWarning {
		t.Errorf("severity = %q, want %q", findings[0].Severity, SeverityWarning)
	}
}

func TestGitOpsSyncDrift_Degraded(t *testing.T) {
	t.Parallel()
	d := &GitOpsSyncDrift{}
	ref := &inventory.ClusterInventory{ContextName: "prod"}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", GitOpsApps: []inventory.GitOpsApp{
			{Name: "api", Namespace: "apps", SyncStatus: "Synced", HealthStatus: "Degraded"},
		}},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
}

func TestGitOpsSyncDrift_RevisionDrift(t *testing.T) {
	t.Parallel()
	d := &GitOpsSyncDrift{}
	ref := &inventory.ClusterInventory{
		ContextName: "prod",
		GitOpsApps: []inventory.GitOpsApp{
			{Name: "web-app", Namespace: "apps", SyncStatus: "Synced", HealthStatus: "Healthy", ActualRevision: "abc123"},
		},
	}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", GitOpsApps: []inventory.GitOpsApp{
			{Name: "web-app", Namespace: "apps", SyncStatus: "Synced", HealthStatus: "Healthy", ActualRevision: "def456"},
		}},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding for revision drift, got %d", len(findings))
	}
	if findings[0].Differences[0].Path != "actualRevision" {
		t.Errorf("diff path = %q, want %q", findings[0].Differences[0].Path, "actualRevision")
	}
}

func TestGitOpsSyncDrift_Healthy(t *testing.T) {
	t.Parallel()
	d := &GitOpsSyncDrift{}
	ref := &inventory.ClusterInventory{
		ContextName: "prod",
		GitOpsApps: []inventory.GitOpsApp{
			{Name: "app", Namespace: "ns", SyncStatus: "Synced", HealthStatus: "Healthy", ActualRevision: "same"},
		},
	}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", GitOpsApps: []inventory.GitOpsApp{
			{Name: "app", Namespace: "ns", SyncStatus: "Synced", HealthStatus: "Healthy", ActualRevision: "same"},
		}},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 0 {
		t.Errorf("expected 0 findings for healthy apps, got %d", len(findings))
	}
}

// AddonPresenceDrift tests

func TestAddonPresenceDrift_Name(t *testing.T) {
	t.Parallel()
	d := &AddonPresenceDrift{}
	if got := d.Name(); got != "addon-presence" {
		t.Errorf("Name() = %q, want %q", got, "addon-presence")
	}
}

func TestAddonPresenceDrift_MissingAddon(t *testing.T) {
	t.Parallel()
	d := &AddonPresenceDrift{}
	ref := &inventory.ClusterInventory{
		ContextName: "prod",
		Addons:      []inventory.DetectedAddon{{Name: "istio", Version: "1.20.0"}},
	}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", Addons: nil},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Severity != SeverityWarning {
		t.Errorf("severity = %q, want %q", findings[0].Severity, SeverityWarning)
	}
}

func TestAddonPresenceDrift_ExtraAddon(t *testing.T) {
	t.Parallel()
	d := &AddonPresenceDrift{}
	ref := &inventory.ClusterInventory{ContextName: "prod", Addons: nil}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", Addons: []inventory.DetectedAddon{{Name: "linkerd", Version: "2.14.0"}}},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Severity != SeverityInfo {
		t.Errorf("severity = %q, want %q", findings[0].Severity, SeverityInfo)
	}
}

func TestAddonPresenceDrift_VersionDifference(t *testing.T) {
	t.Parallel()
	d := &AddonPresenceDrift{}
	ref := &inventory.ClusterInventory{
		ContextName: "prod",
		Addons:      []inventory.DetectedAddon{{Name: "istio", Version: "1.20.0"}},
	}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", Addons: []inventory.DetectedAddon{{Name: "istio", Version: "1.19.0"}}},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding for version diff, got %d", len(findings))
	}
	if findings[0].Differences[0].Path != "version" {
		t.Errorf("diff path = %q, want %q", findings[0].Differences[0].Path, "version")
	}
}

func TestAddonPresenceDrift_AllMatching(t *testing.T) {
	t.Parallel()
	d := &AddonPresenceDrift{}
	ref := &inventory.ClusterInventory{
		ContextName: "prod",
		Addons:      []inventory.DetectedAddon{{Name: "istio", Version: "1.20.0"}},
	}
	targets := map[string]*inventory.ClusterInventory{
		"staging": {ContextName: "staging", Addons: []inventory.DetectedAddon{{Name: "istio", Version: "1.20.0"}}},
	}
	findings, err := d.Detect(context.Background(), ref, targets)
	if err != nil {
		t.Fatalf("error = %v", err)
	}
	if len(findings) != 0 {
		t.Errorf("expected 0 findings, got %d", len(findings))
	}
}

// Helper function tests

func TestClassifyVersionDrift(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name           string
		source, target string
		want           string
	}{
		{"major diff", "v2.0.0", "v1.0.0", SeverityCritical},
		{"minor diff", "v1.5.0", "v1.4.0", SeverityWarning},
		{"patch diff", "v1.5.2", "v1.5.1", SeverityInfo},
		{"same", "v1.5.2", "v1.5.2", SeverityInfo},
		{"no v prefix", "2.0.0", "1.0.0", SeverityCritical},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := classifyVersionDrift(tc.source, tc.target)
			if got != tc.want {
				t.Errorf("classifyVersionDrift(%q, %q) = %q, want %q", tc.source, tc.target, got, tc.want)
			}
		})
	}
}

func TestParseSemver(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name                            string
		input                           string
		wantMajor, wantMinor, wantPatch int
	}{
		{"full", "v1.30.2", 1, 30, 2},
		{"no v prefix", "1.30.2", 1, 30, 2},
		{"with prerelease", "v1.30.2-rc1", 1, 30, 2},
		{"major only", "v2", 2, 0, 0},
		{"major.minor only", "v1.30", 1, 30, 0},
		{"empty", "", 0, 0, 0},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			major, minor, patch := parseSemver(tc.input)
			if major != tc.wantMajor || minor != tc.wantMinor || patch != tc.wantPatch {
				t.Errorf("parseSemver(%q) = (%d, %d, %d), want (%d, %d, %d)",
					tc.input, major, minor, patch, tc.wantMajor, tc.wantMinor, tc.wantPatch)
			}
		})
	}
}

func TestParseMinorVersion(t *testing.T) {
	t.Parallel()
	tests := []struct {
		input string
		want  int
	}{
		{"v1.30.2", 30},
		{"v1.28.0", 28},
		{"invalid", 0},
	}
	for _, tc := range tests {
		t.Run(tc.input, func(t *testing.T) {
			t.Parallel()
			if got := parseMinorVersion(tc.input); got != tc.want {
				t.Errorf("parseMinorVersion(%q) = %d, want %d", tc.input, got, tc.want)
			}
		})
	}
}

// summarizeFindings tests

func TestSummarizeFindings_Empty(t *testing.T) {
	t.Parallel()
	s := summarizeFindings(nil, 3)
	if s.TotalClusters != 3 {
		t.Errorf("TotalClusters = %d, want 3", s.TotalClusters)
	}
	if s.Critical != 0 || s.Warning != 0 || s.Info != 0 {
		t.Errorf("expected all zeros, got %d/%d/%d", s.Critical, s.Warning, s.Info)
	}
}

func TestSummarizeFindings_Mixed(t *testing.T) {
	t.Parallel()
	findings := []store.DriftFinding{
		{Severity: SeverityCritical, Resource: "apps/v1/deployments", Name: "nginx"},
		{Severity: SeverityWarning, Resource: "apps/v1/deployments", Name: "nginx"}, // same resource
		{Severity: SeverityWarning, Resource: "helm-release", Name: "cert-manager"},
		{Severity: SeverityInfo, Resource: "addon", Name: "istio"},
	}
	s := summarizeFindings(findings, 5)
	if s.Critical != 1 {
		t.Errorf("Critical = %d, want 1", s.Critical)
	}
	if s.Warning != 2 {
		t.Errorf("Warning = %d, want 2", s.Warning)
	}
	if s.Info != 1 {
		t.Errorf("Info = %d, want 1", s.Info)
	}
	// "apps/v1/deployments/nginx" deduplicated, "helm-release/cert-manager", "addon/istio"
	if s.TotalResources != 3 {
		t.Errorf("TotalResources = %d, want 3", s.TotalResources)
	}
}
