// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package healthscan

import (
	"slices"
	"testing"

	"k8s.io/apimachinery/pkg/labels"
)

// Pod checks

func TestCheckMissingProbes_WithProbes(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "healthy-pod", Namespace: "default", Phase: "Running",
			OwnerKind: "Deployment", OwnerName: "web",
			Containers: []ContainerInfo{{
				Name: "web", HasReadiness: true, HasLiveness: true,
			}},
		}},
	}
	findings := checkMissingProbes(snap)
	if len(findings) != 0 {
		t.Errorf("expected 0 findings, got %d", len(findings))
	}
}

func TestCheckMissingProbes_NoProbes(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "probe-pod", Namespace: "default", Phase: "Running",
			OwnerKind: "Deployment", OwnerName: "web",
			Containers: []ContainerInfo{{
				Name: "web", HasReadiness: false, HasLiveness: false,
			}},
		}},
	}
	findings := checkMissingProbes(snap)
	if len(findings) != 2 {
		t.Fatalf("expected 2 findings (readiness + liveness), got %d", len(findings))
	}
}

func TestCheckMissingProbes_StandalonePodSkipped(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "debug-pod", Namespace: "default", Phase: "Running",
			// No OwnerKind - standalone pod.
			Containers: []ContainerInfo{{
				Name: "debug",
			}},
		}},
	}
	findings := checkMissingProbes(snap)
	if len(findings) != 0 {
		t.Errorf("expected standalone pod to be skipped, got %d findings", len(findings))
	}
}

func TestCheckLatestTag(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "tag-pod", Namespace: "default",
			Containers: []ContainerInfo{
				{Name: "c1", Image: "nginx:latest"},
				{Name: "c2", Image: "redis"},
				{Name: "c3", Image: "postgres:16.1"},
			},
		}},
	}
	findings := checkLatestTag(snap)
	if len(findings) != 2 {
		t.Fatalf("expected 2 findings (latest + untagged), got %d", len(findings))
	}
}

// Resource limit/request checks

func TestCheckNoResourceLimits(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "nolimit-pod", Namespace: "default", Phase: "Running",
			Containers: []ContainerInfo{{
				Name: "web", CPULimit: 0, MemoryLimit: 0,
			}},
		}},
	}
	findings := checkNoResourceLimits(snap)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Rule != "RES-001" {
		t.Errorf("expected rule RES-001, got %q", findings[0].Rule)
	}
}

func TestCheckNoResourceRequests(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "noreq-pod", Namespace: "default", Phase: "Running",
			Containers: []ContainerInfo{{
				Name: "web", CPURequest: 0, MemoryRequest: 0,
			}},
		}},
	}
	findings := checkNoResourceRequests(snap)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Rule != "RES-002" {
		t.Errorf("expected rule RES-002, got %q", findings[0].Rule)
	}
}

// Security checks

func TestCheckRunAsRoot(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "root-pod", Namespace: "default",
			Containers: []ContainerInfo{{
				Name: "web", RunAsRoot: true, HasSecContext: false,
			}},
		}},
	}
	findings := checkRunAsRoot(snap)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Rule != "SEC-001" {
		t.Errorf("expected rule SEC-001, got %q", findings[0].Rule)
	}
}

func TestCheckPrivilegedContainers(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "priv-pod", Namespace: "default",
			Containers: []ContainerInfo{{
				Name: "web", Privileged: true,
			}},
		}},
	}
	findings := checkPrivilegedContainers(snap)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Severity != SeverityCritical {
		t.Errorf("expected critical severity for privileged, got %q", findings[0].Severity)
	}
}

func TestCheckNoSecurityContext(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "nosec-pod", Namespace: "default", Phase: "Running",
			Containers: []ContainerInfo{{
				Name: "web", HasSecContext: false,
			}},
		}},
	}
	findings := checkNoSecurityContext(snap)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Rule != "SEC-003" {
		t.Errorf("expected rule SEC-003, got %q", findings[0].Rule)
	}
}

func TestCheckWritableRootFS(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "writable-pod", Namespace: "default",
			Containers: []ContainerInfo{{
				Name: "web", HasSecContext: true, ReadOnlyRootFS: false,
			}},
		}},
	}
	findings := checkWritableRootFS(snap)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Rule != "SEC-004" {
		t.Errorf("expected rule SEC-004, got %q", findings[0].Rule)
	}
}

func TestCheckHostNetwork(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "hostnet-pod", Namespace: "default",
			Containers: []ContainerInfo{
				{Name: "c1", HostNetwork: true},
				{Name: "c2", HostNetwork: true},
			},
		}},
	}
	findings := checkHostNetwork(snap)
	// Only 1 finding per pod even though 2 containers have HostNetwork.
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding (dedup per pod), got %d", len(findings))
	}
}

// Workload checks

func TestCheckSingleReplicaDeployments(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Deployments: []DeploymentInfo{
			{Name: "single", Namespace: "default", Replicas: 1},
			{Name: "ha", Namespace: "default", Replicas: 3},
		},
	}
	findings := checkSingleReplicaDeployments(snap)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Resource.Name != "single" {
		t.Errorf("expected 'single' deployment, got %q", findings[0].Resource.Name)
	}
}

// Networking checks

func TestCheckServicesSelectingNothing(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Services: []ServiceInfo{
			{Name: "web", Namespace: "default", Type: "ClusterIP", Selector: map[string]string{"app": "web"}},
			{Name: "typo", Namespace: "default", Type: "ClusterIP", Selector: map[string]string{"app": "wbe"}},
			{Name: "scaled-down", Namespace: "default", Type: "ClusterIP", Selector: map[string]string{"app": "batch"}},
			{Name: "elsewhere", Namespace: "other", Type: "ClusterIP", Selector: map[string]string{"app": "web"}},
			{Name: "external", Namespace: "default", Type: "ExternalName"},
			{Name: "manual", Namespace: "default", Type: "ClusterIP"},
		},
		Pods:        []PodInfo{{Name: "web-1", Namespace: "default", Labels: map[string]string{"app": "web", "tier": "front"}}},
		Deployments: []DeploymentInfo{{Name: "batch", Namespace: "default", MatchLabels: map[string]string{"app": "batch"}}},
	}
	findings := checkServicesSelectingNothing(snap)
	got := map[string]bool{}
	for _, f := range findings {
		got[f.Resource.Namespace+"/"+f.Resource.Name] = true
	}
	if len(findings) != 2 || !got["default/typo"] || !got["other/elsewhere"] {
		t.Errorf("findings = %+v, want the typo and the Service in another namespace", findings)
	}
}

// Storage checks

func TestCheckReleasedPVs(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		PVs: []PVInfo{
			{Name: "released-pv", Phase: "Released"},
			{Name: "bound-pv", Phase: "Bound"},
		},
	}
	findings := checkReleasedPVs(snap)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
}

// PDB checks

func TestCheckNoPDB_WithPDB(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Deployments: []DeploymentInfo{
			{Name: "web", Namespace: "default", Replicas: 3, MatchLabels: map[string]string{"app": "web"}},
		},
		PDBs: []PDBInfo{
			{Name: "web-pdb", Namespace: "default", MatchLabels: map[string]string{"app": "web"}},
		},
	}
	findings := checkNoPDB(snap)
	if len(findings) != 0 {
		t.Errorf("expected 0 findings when PDB exists, got %d", len(findings))
	}
}

func TestCheckNoPDB_NoPDB(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Deployments: []DeploymentInfo{
			{Name: "web", Namespace: "default", Replicas: 3, MatchLabels: map[string]string{"app": "web"}},
		},
	}
	findings := checkNoPDB(snap)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Rule != "WRK-006" {
		t.Errorf("expected rule WRK-006, got %q", findings[0].Rule)
	}
}

// AllChecks - sanity check

func TestAllChecks_EmptySnapshot(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{}
	var total int
	for _, check := range AllChecks() {
		total += len(check(snap))
	}
	if total != 0 {
		t.Errorf("expected 0 findings on empty snapshot, got %d", total)
	}
}

func TestAllChecks_Count(t *testing.T) {
	t.Parallel()
	checks := AllChecks()
	if len(checks) != 19 {
		t.Errorf("expected 19 checks, got %d", len(checks))
	}
}

// Scoring and grading (from scanner.go)

func TestComputeScore_PerfectScore(t *testing.T) {
	t.Parallel()
	score, grade := computeScore(nil, map[string]int{"pods": 10})
	if score != 100 || grade != "A" {
		t.Errorf("expected 100/A, got %d/%s", score, grade)
	}
}

func TestComputeScore_WithFindings(t *testing.T) {
	t.Parallel()
	findings := []Finding{
		{Severity: SeverityCritical},
		{Severity: SeverityWarning},
		{Severity: SeverityInfo},
	}
	// 10 + 3 + 1 = 14 deductions -> score = 86
	score, grade := computeScore(findings, map[string]int{"pods": 5})
	if score != 86 {
		t.Errorf("expected score 86, got %d", score)
	}
	if grade != "B" {
		t.Errorf("expected grade B, got %s", grade)
	}
}

func TestComputeScore_FloorAtZero(t *testing.T) {
	t.Parallel()
	findings := make([]Finding, 20)
	for i := range findings {
		findings[i].Severity = SeverityCritical // 20 * 10 = 200 deduction
	}
	score, grade := computeScore(findings, map[string]int{"pods": 1})
	if score != 0 {
		t.Errorf("expected score 0, got %d", score)
	}
	if grade != "F" {
		t.Errorf("expected grade F, got %s", grade)
	}
}

func TestBuildCategorySummaries(t *testing.T) {
	t.Parallel()
	findings := []Finding{
		{Severity: SeverityCritical, Category: "pods"},
		{Severity: SeverityWarning, Category: "pods"},
		{Severity: SeverityInfo, Category: "security"},
	}
	cats := buildCategorySummaries(findings)
	if len(cats) != 2 {
		t.Fatalf("expected 2 categories, got %d", len(cats))
	}
	pods := cats["pods"]
	if pods.Critical != 1 || pods.Warning != 1 {
		t.Errorf("pods category: critical=%d, warning=%d; want 1,1", pods.Critical, pods.Warning)
	}
	sec := cats["security"]
	if sec.Info != 1 {
		t.Errorf("security category: info=%d, want 1", sec.Info)
	}
}

func TestSeverityOrder(t *testing.T) {
	t.Parallel()
	if severityOrder(SeverityCritical) >= severityOrder(SeverityWarning) {
		t.Error("critical should sort before warning")
	}
	if severityOrder(SeverityWarning) >= severityOrder(SeverityInfo) {
		t.Error("warning should sort before info")
	}
}

func TestIsSystemNamespace(t *testing.T) {
	t.Parallel()
	if !isSystemNamespace("kube-system") {
		t.Error("kube-system should be system namespace")
	}
	if !isSystemNamespace("kube-public") {
		t.Error("kube-public should be system namespace")
	}
	if isSystemNamespace("default") {
		t.Error("default should not be system namespace")
	}
}

// A PDB with the same two-label selector as a Deployment covers it on
// every scan: the check used to compare the labels in map order, which Go
// changes from one range to the next, so it said "no PDB" now and then.
func TestCheckNoPDB_TwoLabelSelectorOnEveryScan(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Deployments: []DeploymentInfo{{Name: "web", Namespace: "default", Replicas: 3, MatchLabels: map[string]string{"app": "web", "tier": "frontend"}}},
		PDBs:        []PDBInfo{{Name: "web-pdb", Namespace: "default", MatchLabels: map[string]string{"tier": "frontend", "app": "web"}}},
	}
	for i := range 200 {
		if findings := checkNoPDB(snap); len(findings) != 0 {
			t.Fatalf("scan %d: %s", i, findings[0].Message)
		}
	}
}

// A PDB covers the Deployments in its namespace whose pods its selector
// matches, also with a narrower selector than theirs.
func TestCheckNoPDB_CoversWhatItSelects(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Deployments: []DeploymentInfo{
			{
				Name: "api", Namespace: "default", Replicas: 3, MatchLabels: map[string]string{"app": "api", "tier": "backend"},
				PodLabels: map[string]string{"app": "api", "tier": "backend", "version": "v2"},
			},
			{Name: "other-ns", Namespace: "shop", Replicas: 3, MatchLabels: map[string]string{"app": "api"}},
		},
		PDBs: []PDBInfo{{Name: "api-pdb", Namespace: "default", MatchLabels: map[string]string{"app": "api"}}},
	}
	if findings := checkNoPDB(snap); len(findings) != 1 || findings[0].Resource.Name != "other-ns" {
		t.Fatalf("findings %+v, want only other-ns, which no PDB in its namespace covers", findings)
	}
}

func TestCheckNoPDB_SelectorExpressions(t *testing.T) {
	t.Parallel()
	in, err := labels.Parse("app in (web,api)")
	if err != nil {
		t.Fatal(err)
	}
	dep := DeploymentInfo{Name: "web", Namespace: "default", Replicas: 2, MatchLabels: map[string]string{"app": "web"}}
	for _, tc := range []struct {
		name string
		pdb  PDBInfo
		want int
	}{
		{"matchExpressions", PDBInfo{Namespace: "default", Selector: in}, 0},
		{"an empty selector selects every pod", PDBInfo{Namespace: "default", Selector: labels.Everything()}, 0},
		{"no selector selects none", PDBInfo{Namespace: "default", Selector: labels.Nothing()}, 1},
		{"no labels selects none", PDBInfo{Namespace: "default"}, 1},
	} {
		if got := checkNoPDB(&ClusterSnapshot{Deployments: []DeploymentInfo{dep}, PDBs: []PDBInfo{tc.pdb}}); len(got) != tc.want {
			t.Errorf("%s: %d findings, want %d", tc.name, len(got), tc.want)
		}
	}
}

// The Kubernetes project's Ingress NGINX is retired; each workload that
// runs it is flagged once, as the Deployment that owns its ReplicaSet, and
// F5's NGINX Ingress Controller and plain nginx aren't.
func TestCheckRetiredIngressNginx(t *testing.T) {
	t.Parallel()
	pod := func(ns, name, ownerKind, owner, image string) PodInfo {
		return PodInfo{Name: name, Namespace: ns, OwnerKind: ownerKind, OwnerName: owner, Containers: []ContainerInfo{{Name: "controller", Image: image}}}
	}
	snap := &ClusterSnapshot{
		Deployments: []DeploymentInfo{{Name: "ingress-nginx-controller", Namespace: "ingress-nginx"}, {Name: "f5", Namespace: "edge"}},
		Pods: []PodInfo{
			pod("ingress-nginx", "a", "ReplicaSet", "ingress-nginx-controller-7c9f8d6b5", "registry.k8s.io/ingress-nginx/controller:v1.12.1@sha256:d2fb"),
			pod("ingress-nginx", "b", "ReplicaSet", "ingress-nginx-controller-7c9f8d6b5", "registry.k8s.io/ingress-nginx/controller:v1.12.1@sha256:d2fb"),
			pod("internal", "c", "DaemonSet", "edge-nginx", "mirror.example.com:5000/ingress-nginx/controller-chroot:v1.11.3"),
			pod("legacy", "d", "", "", "quay.io/kubernetes-ingress-controller/nginx-ingress-controller:0.32.0"),
			pod("edge", "e", "ReplicaSet", "f5-5d4c", "nginx/nginx-ingress:3.7.0"),
			pod("web", "f", "", "", "nginx:1.27"),
			pod("web", "g", "", "", "ghcr.io/example/ingress-nginx-fork/controller:v1"),
		},
	}
	var got []string
	for _, f := range checkRetiredIngressNginx(snap) {
		if f.Rule != "NET-002" || f.Severity != SeverityWarning {
			t.Errorf("finding %+v", f)
		}
		got = append(got, f.Resource.Namespace+"/"+f.Resource.Kind+"/"+f.Resource.Name)
	}
	want := []string{"ingress-nginx/Deployment/ingress-nginx-controller", "internal/DaemonSet/edge-nginx", "legacy/Pod/d"}
	if !slices.Equal(got, want) {
		t.Errorf("flagged %q, want %q", got, want)
	}
}
