// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package healthscan

import (
	"context"
	"fmt"
	"slices"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
)

func int32Ptr(i int32) *int32 { return &i }
func boolPtr(b bool) *bool    { return &b }

// seedFakeCluster populates a fake clientset with a representative set of
// Kubernetes resources to exercise collectSnapshot end-to-end.
func seedFakeCluster(t *testing.T) *fake.Clientset {
	t.Helper()

	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: "web-1", Namespace: "default",
			Labels:      map[string]string{"app": "web"},
			Annotations: map[string]string{},
			OwnerReferences: []metav1.OwnerReference{
				{Kind: "ReplicaSet", Name: "web-rs"},
			},
		},
		Spec: corev1.PodSpec{
			NodeName:           "node-1",
			ServiceAccountName: "default",
			Containers: []corev1.Container{
				{
					Name:  "app",
					Image: "myapp:latest",
					Resources: corev1.ResourceRequirements{
						Requests: corev1.ResourceList{
							corev1.ResourceCPU:    resource.MustParse("100m"),
							corev1.ResourceMemory: resource.MustParse("128Mi"),
						},
						Limits: corev1.ResourceList{
							corev1.ResourceCPU:    resource.MustParse("200m"),
							corev1.ResourceMemory: resource.MustParse("256Mi"),
						},
					},
					LivenessProbe:  &corev1.Probe{},
					ReadinessProbe: &corev1.Probe{},
					SecurityContext: &corev1.SecurityContext{
						Privileged:             boolPtr(false),
						ReadOnlyRootFilesystem: boolPtr(true),
						RunAsNonRoot:           boolPtr(true),
					},
					Env: []corev1.EnvVar{{Name: "APP_ENV", Value: "prod"}},
				},
			},
			InitContainers: []corev1.Container{
				{Name: "init", Image: "busybox:1.35"},
			},
		},
		Status: corev1.PodStatus{
			Phase: corev1.PodRunning,
			Conditions: []corev1.PodCondition{
				{Type: corev1.PodReady, Status: corev1.ConditionTrue},
			},
			ContainerStatuses: []corev1.ContainerStatus{
				{Name: "app", Ready: true, RestartCount: 0, State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}},
			},
			InitContainerStatuses: []corev1.ContainerStatus{
				{Name: "init", Ready: true, State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{}}},
			},
		},
	}

	dep := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "default"},
		Spec: appsv1.DeploymentSpec{
			Replicas: int32Ptr(2),
			Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "web"}},
		},
		Status: appsv1.DeploymentStatus{ReadyReplicas: 2, AvailableReplicas: 2},
	}

	sts := &appsv1.StatefulSet{
		ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "default"},
		Spec:       appsv1.StatefulSetSpec{Replicas: int32Ptr(3)},
		Status:     appsv1.StatefulSetStatus{ReadyReplicas: 3},
	}

	ds := &appsv1.DaemonSet{
		ObjectMeta: metav1.ObjectMeta{Name: "monitor", Namespace: "default"},
		Status:     appsv1.DaemonSetStatus{DesiredNumberScheduled: 5, NumberReady: 5},
	}

	job := &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{Name: "migrate", Namespace: "default"},
		Status: batchv1.JobStatus{
			Succeeded: 1,
			Conditions: []batchv1.JobCondition{
				{Type: "Complete", Status: "True"},
			},
		},
	}

	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{Name: "web-svc", Namespace: "default"},
		Spec: corev1.ServiceSpec{
			Type:      corev1.ServiceTypeClusterIP,
			ClusterIP: "10.0.0.1",
			Selector:  map[string]string{"app": "web"},
		},
	}

	ep := &corev1.Endpoints{
		ObjectMeta: metav1.ObjectMeta{Name: "web-svc", Namespace: "default"},
		Subsets: []corev1.EndpointSubset{
			{Addresses: []corev1.EndpointAddress{{IP: "10.0.1.1"}}},
		},
	}

	pvc := &corev1.PersistentVolumeClaim{
		ObjectMeta: metav1.ObjectMeta{Name: "data-pvc", Namespace: "default"},
		Spec:       corev1.PersistentVolumeClaimSpec{VolumeName: "pv-1"},
		Status:     corev1.PersistentVolumeClaimStatus{Phase: corev1.ClaimBound},
	}

	pv := &corev1.PersistentVolume{
		ObjectMeta: metav1.ObjectMeta{Name: "pv-1"},
		Status:     corev1.PersistentVolumeStatus{Phase: corev1.VolumeBound},
	}

	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: "node-1"},
		Status: corev1.NodeStatus{
			Conditions: []corev1.NodeCondition{
				{Type: corev1.NodeReady, Status: corev1.ConditionTrue},
			},
		},
	}

	pdb := &policyv1.PodDisruptionBudget{
		ObjectMeta: metav1.ObjectMeta{Name: "web-pdb", Namespace: "default"},
		Spec: policyv1.PodDisruptionBudgetSpec{
			Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"app": "web"}},
		},
	}

	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{Name: "app-config", Namespace: "default"},
	}

	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "app-secret", Namespace: "default"},
		Type:       corev1.SecretTypeOpaque,
	}

	saToken := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "sa-token", Namespace: "default"},
		Type:       corev1.SecretTypeServiceAccountToken,
	}

	return fake.NewSimpleClientset(
		pod, dep, sts, ds, job,
		svc, ep, pvc, pv, node,
		pdb, cm, secret, saToken,
	)
}

func TestNewScanner(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	s := NewScanner(cs)
	if s == nil {
		t.Fatal("expected non-nil scanner")
	}
}

func TestScan_AllNamespaces(t *testing.T) {
	t.Parallel()
	cs := seedFakeCluster(t)
	s := NewScanner(cs)

	result, err := s.Scan(context.Background(), ScanOptions{})
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}

	if result.Score < 0 || result.Score > 100 {
		t.Errorf("score = %d, want 0-100", result.Score)
	}
	if result.Grade == "" {
		t.Error("grade should not be empty")
	}
	if result.Scope != "cluster" {
		t.Errorf("scope = %q, want %q", result.Scope, "cluster")
	}
	if result.DurationMs < 0 {
		t.Error("duration should be non-negative")
	}

	// Verify resource counts from snapshot.
	if result.ResourceCounts["pods"] != 1 {
		t.Errorf("pods count = %d, want 1", result.ResourceCounts["pods"])
	}
	if result.ResourceCounts["deployments"] != 1 {
		t.Errorf("deployments count = %d, want 1", result.ResourceCounts["deployments"])
	}
	if result.ResourceCounts["nodes"] != 1 {
		t.Errorf("nodes count = %d, want 1", result.ResourceCounts["nodes"])
	}
}

func TestScan_SingleNamespace(t *testing.T) {
	t.Parallel()
	cs := seedFakeCluster(t)
	s := NewScanner(cs)

	result, err := s.Scan(context.Background(), ScanOptions{
		Namespaces: []string{"default"},
	})
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if result.Scope != "namespace:default" {
		t.Errorf("scope = %q, want %q", result.Scope, "namespace:default")
	}
}

func TestScan_MultipleNamespaces(t *testing.T) {
	t.Parallel()
	cs := seedFakeCluster(t)
	s := NewScanner(cs)

	result, err := s.Scan(context.Background(), ScanOptions{
		Namespaces: []string{"default", "production"},
	})
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if result.Scope != "namespaces:default,production" {
		t.Errorf("scope = %q, want %q", result.Scope, "namespaces:default,production")
	}
}

func TestScan_CategoryFilter(t *testing.T) {
	t.Parallel()
	cs := seedFakeCluster(t)
	s := NewScanner(cs)

	result, err := s.Scan(context.Background(), ScanOptions{
		Categories: []string{"pods"},
	})
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}

	// All findings should be in the "pods" category.
	for _, f := range result.Findings {
		if f.Category != "pods" {
			t.Errorf("finding category = %q, want %q", f.Category, "pods")
		}
	}
}

func TestScan_IncludeSystem(t *testing.T) {
	t.Parallel()
	// Add a system-namespace pod.
	systemPod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "kube-dns", Namespace: "kube-system"},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "dns", Image: "coredns:1.11"}}},
		Status:     corev1.PodStatus{Phase: corev1.PodRunning},
	}
	cs := fake.NewSimpleClientset(systemPod)
	s := NewScanner(cs)

	// Without IncludeSystem - system pods excluded.
	r1, err := s.Scan(context.Background(), ScanOptions{})
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if r1.ResourceCounts["pods"] != 0 {
		t.Errorf("expected 0 pods without IncludeSystem, got %d", r1.ResourceCounts["pods"])
	}

	// With IncludeSystem - system pods included.
	r2, err := s.Scan(context.Background(), ScanOptions{IncludeSystem: true})
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if r2.ResourceCounts["pods"] != 1 {
		t.Errorf("expected 1 pod with IncludeSystem, got %d", r2.ResourceCounts["pods"])
	}
}

func TestScan_EmptyCluster(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	s := NewScanner(cs)

	result, err := s.Scan(context.Background(), ScanOptions{})
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if result.Score != 100 {
		t.Errorf("score = %d, want 100 for empty cluster", result.Score)
	}
	if result.Grade != "A" {
		t.Errorf("grade = %q, want %q", result.Grade, "A")
	}
}

func TestScan_FindingsSortedBySeverity(t *testing.T) {
	t.Parallel()
	cs := seedFakeCluster(t)
	s := NewScanner(cs)

	result, err := s.Scan(context.Background(), ScanOptions{})
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}

	// Verify findings are sorted: critical before warning before info.
	prev := SeverityCritical
	for _, f := range result.Findings {
		if severityOrder(f.Severity) < severityOrder(prev) {
			t.Errorf("findings not sorted: %s appeared after %s", f.Severity, prev)
			break
		}
		prev = f.Severity
	}
}

func TestScan_CategorySummariesPopulated(t *testing.T) {
	t.Parallel()
	cs := seedFakeCluster(t)
	s := NewScanner(cs)

	result, err := s.Scan(context.Background(), ScanOptions{})
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}

	// If there are findings, category summaries should be populated.
	if len(result.Findings) > 0 && len(result.CategorySummaries) == 0 {
		t.Error("expected CategorySummaries to be populated when findings exist")
	}
}

func TestCollectSnapshot_ServiceAccountTokensSkipped(t *testing.T) {
	t.Parallel()
	saToken := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "sa-token", Namespace: "default"},
		Type:       corev1.SecretTypeServiceAccountToken,
	}
	opaque := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "app-secret", Namespace: "default"},
		Type:       corev1.SecretTypeOpaque,
	}
	cs := fake.NewSimpleClientset(saToken, opaque)
	s := NewScanner(cs)

	snap, _, err := s.collectSnapshot(context.Background(), &collector{clientset: cs})
	if err != nil {
		t.Fatalf("collectSnapshot: %v", err)
	}

	// Only the opaque secret should appear (SA tokens are filtered).
	if len(snap.Secrets) != 1 {
		t.Fatalf("expected 1 secret, got %d", len(snap.Secrets))
	}
	if snap.Secrets[0].Name != "app-secret" {
		t.Errorf("secret name = %q, want %q", snap.Secrets[0].Name, "app-secret")
	}
}

// Within a severity, findings keep the order the checks gave them: an
// unstable sort shuffled more than 12 findings of one severity.
// A scan's findings come in runs of one check's, which an unstable sort
// happened to leave in order; severities that alternate show it.
func TestSortFindings_KeepsTheOrderWithinASeverity(t *testing.T) {
	t.Parallel()
	severities := []Severity{SeverityCritical, SeverityWarning, SeverityInfo}
	findings := make([]Finding, 50)
	for i := range findings {
		findings[i] = Finding{Severity: severities[(i*7)%3], Message: fmt.Sprintf("%02d", i)}
	}
	sortFindings(findings)
	for i := 1; i < len(findings); i++ {
		a, b := findings[i-1], findings[i]
		if severityOrder(a.Severity) > severityOrder(b.Severity) || (a.Severity == b.Severity && a.Message > b.Message) {
			t.Fatalf("finding %d is %s %s, after %s %s", i, b.Severity, b.Message, a.Severity, a.Message)
		}
	}
}

func TestScan_KeepsTheChecksOrderWithinASeverity(t *testing.T) {
	t.Parallel()
	var objects []runtime.Object
	for i := range 20 {
		objects = append(objects, &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("web-%02d", i), Namespace: "shop"},
			Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app", Image: "shop:1.0"}}},
			Status:     corev1.PodStatus{Phase: corev1.PodRunning},
		})
	}
	cs := fake.NewSimpleClientset(objects...)
	s := NewScanner(cs)
	result, err := s.Scan(context.Background(), ScanOptions{})
	if err != nil {
		t.Fatal(err)
	}
	snap, _, err := s.collectSnapshot(context.Background(), &collector{clientset: cs})
	if err != nil {
		t.Fatal(err)
	}
	var want []Finding
	for _, check := range AllChecks() {
		want = append(want, check(snap)...)
	}
	slices.SortStableFunc(want, func(a, b Finding) int { return severityOrder(a.Severity) - severityOrder(b.Severity) })
	if len(want) < 13 {
		t.Fatalf("only %d findings; the test needs more than 12 of a severity", len(want))
	}
	if len(result.Findings) != len(want) {
		t.Fatalf("%d findings, want %d", len(result.Findings), len(want))
	}
	for i := range want {
		if result.Findings[i].Message != want[i].Message {
			t.Fatalf("finding %d is %q, want %q", i, result.Findings[i].Message, want[i].Message)
		}
	}
}
