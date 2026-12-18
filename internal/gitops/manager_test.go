// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package gitops

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

// mockProvider - implements Provider for testing Manager aggregation methods
// without requiring a real Kubernetes cluster or dynamic client.

type mockProvider struct {
	kind       ProviderKind
	instanceID string
	name       string
	version    string
	healthy    bool
	apps       []Application
	appsErr    error
	sources    []Source
	sourcesErr error
	tree       []ResourceNode
	treeErr    error
	events     []AppEvent
	eventsErr  error
}

func (m *mockProvider) Kind() ProviderKind             { return m.kind }
func (m *mockProvider) InstanceID() string             { return m.instanceID }
func (m *mockProvider) Name() string                   { return m.name }
func (m *mockProvider) Version() string                { return m.version }
func (m *mockProvider) Healthy(_ context.Context) bool { return m.healthy }

func (m *mockProvider) ListApplications(_ context.Context) ([]Application, error) {
	return m.apps, m.appsErr
}

func (m *mockProvider) GetApplication(_ context.Context, _, _, _ string) (*Application, error) {
	if len(m.apps) > 0 {
		return &m.apps[0], nil
	}
	return nil, m.appsErr
}

func (m *mockProvider) ListSources(_ context.Context) ([]Source, error) {
	return m.sources, m.sourcesErr
}

func (m *mockProvider) GetApplicationTree(_ context.Context, _, _, _ string) ([]ResourceNode, error) {
	return m.tree, m.treeErr
}

func (m *mockProvider) GetApplicationEvents(_ context.Context, _, _, _ string) ([]AppEvent, error) {
	return m.events, m.eventsErr
}

func (m *mockProvider) SyncApplication(_ context.Context, _, _, _ string, _ SyncOptions) (*SyncResult, error) {
	return nil, nil
}

func (m *mockProvider) RefreshApplication(_ context.Context, _, _, _ string, _ bool) error {
	return nil
}

func (m *mockProvider) TerminateSync(_ context.Context, _, _, _ string) error {
	return nil
}

func (m *mockProvider) RollbackApplication(_ context.Context, _, _, _ string, _ RollbackOptions) (*SyncResult, error) {
	return nil, nil
}

func (m *mockProvider) GetSyncHistory(_ context.Context, _, _, _ string) ([]SyncHistoryEntry, error) {
	return nil, nil
}

// Manager constructor & provider access tests

func TestNewManager(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	m := NewManager(dc, cs)
	if m == nil {
		t.Fatal("expected non-nil Manager")
	}
	if m.cacheTTL != defaultDiscoveryCacheTTL {
		t.Errorf("cacheTTL = %v, want %v", m.cacheTTL, defaultDiscoveryCacheTTL)
	}
	if len(m.Providers()) != 0 {
		t.Errorf("expected 0 providers initially, got %d", len(m.Providers()))
	}
}

func TestManager_Providers_Empty(t *testing.T) {
	t.Parallel()
	m := &Manager{}
	if got := m.Providers(); got != nil {
		t.Errorf("expected nil providers, got %v", got)
	}
}

func TestManager_GetProvider_Found(t *testing.T) {
	t.Parallel()
	mp := &mockProvider{kind: ProviderArgoCD, instanceID: "argocd/argocd"}
	m := &Manager{providers: []Provider{mp}}
	got := m.GetProvider(ProviderArgoCD)
	if got == nil || got.Kind() != ProviderArgoCD {
		t.Errorf("expected argocd provider, got %v", got)
	}
}

func TestManager_GetProvider_NotFound(t *testing.T) {
	t.Parallel()
	mp := &mockProvider{kind: ProviderArgoCD}
	m := &Manager{providers: []Provider{mp}}
	if got := m.GetProvider(ProviderFlux); got != nil {
		t.Errorf("expected nil, got %v", got)
	}
}

func TestManager_GetProviderByInstance(t *testing.T) {
	t.Parallel()
	mp := &mockProvider{kind: ProviderFlux, instanceID: "flux/custom-ns"}
	m := &Manager{providers: []Provider{mp}}
	got := m.GetProviderByInstance("flux/custom-ns")
	if got == nil || got.InstanceID() != "flux/custom-ns" {
		t.Errorf("expected flux/custom-ns, got %v", got)
	}
	if m.GetProviderByInstance("flux/missing") != nil {
		t.Error("expected nil for missing instance")
	}
}

func TestManager_InvalidateCache(t *testing.T) {
	t.Parallel()
	mp := &mockProvider{kind: ProviderArgoCD}
	m := &Manager{
		providers:     []Provider{mp},
		lastDiscovery: time.Now(),
	}
	m.InvalidateCache()
	if len(m.providers) != 0 {
		t.Errorf("expected 0 providers after invalidate, got %d", len(m.providers))
	}
	if !m.lastDiscovery.IsZero() {
		t.Error("expected zero lastDiscovery after invalidate")
	}
}

// Manager aggregation tests

func TestManager_ListAllApplications_MultipleProviders(t *testing.T) {
	t.Parallel()
	p1 := &mockProvider{
		kind:       ProviderArgoCD,
		instanceID: "argocd/argocd",
		apps: []Application{
			{Name: "beta-app", Namespace: "default", Provider: ProviderArgoCD, InstanceID: "argocd/argocd"},
			{Name: "alpha-app", Namespace: "default", Provider: ProviderArgoCD, InstanceID: "argocd/argocd"},
		},
	}
	p2 := &mockProvider{
		kind:       ProviderFlux,
		instanceID: "flux/flux-system",
		apps: []Application{
			{Name: "gamma-app", Namespace: "kube-system", Provider: ProviderFlux, InstanceID: "flux/flux-system"},
		},
	}
	m := &Manager{providers: []Provider{p1, p2}}
	apps, failed := m.ListAllApplications(context.Background())
	if failed != nil {
		t.Fatalf("unexpected error: %v", failed)
	}
	if len(apps) != 3 {
		t.Fatalf("expected 3 apps, got %d", len(apps))
	}
	// Sorted by namespace, then name.
	if apps[0].Name != "alpha-app" {
		t.Errorf("first app = %q, want alpha-app", apps[0].Name)
	}
	if apps[1].Name != "beta-app" {
		t.Errorf("second app = %q, want beta-app", apps[1].Name)
	}
	if apps[2].Name != "gamma-app" {
		t.Errorf("third app = %q, want gamma-app", apps[2].Name)
	}
}

func TestManager_ListAllApplications_ProviderError(t *testing.T) {
	t.Parallel()
	p1 := &mockProvider{
		kind:       ProviderArgoCD,
		instanceID: "argocd/argocd",
		appsErr:    context.DeadlineExceeded,
	}
	p2 := &mockProvider{
		kind: ProviderFlux,
		apps: []Application{{Name: "good-app", Namespace: "default"}},
	}
	m := &Manager{providers: []Provider{p1, p2}}
	apps, failed := m.ListAllApplications(context.Background())
	if len(failed) != 1 || failed[0].InstanceID != "argocd/argocd" || !errors.Is(failed[0], context.DeadlineExceeded) {
		t.Fatalf("failed = %v, want the errored provider's error", failed)
	}
	if len(apps) != 1 {
		t.Fatalf("expected 1 app (the other provider's), got %d", len(apps))
	}
}

func TestManager_ListAllSources(t *testing.T) {
	t.Parallel()
	p1 := &mockProvider{
		kind:    ProviderArgoCD,
		sources: []Source{{Name: "proj1", Kind: "AppProject"}},
	}
	p2 := &mockProvider{
		kind:    ProviderFlux,
		sources: []Source{{Name: "gitrepo1", Kind: "GitRepository"}},
	}
	m := &Manager{providers: []Provider{p1, p2}}
	sources, failed := m.ListAllSources(context.Background())
	if failed != nil {
		t.Fatalf("unexpected error: %v", failed)
	}
	if len(sources) != 2 {
		t.Fatalf("expected 2 sources, got %d", len(sources))
	}
}

func TestManager_ListAllSources_ProviderError(t *testing.T) {
	t.Parallel()
	p1 := &mockProvider{kind: ProviderArgoCD, sourcesErr: context.DeadlineExceeded}
	p2 := &mockProvider{kind: ProviderFlux, sources: []Source{{Name: "s1"}}}
	m := &Manager{providers: []Provider{p1, p2}}
	sources, failed := m.ListAllSources(context.Background())
	if len(failed) != 1 || !errors.Is(failed[0], context.DeadlineExceeded) {
		t.Fatalf("failed = %v, want the errored provider's error", failed)
	}
	if len(sources) != 1 {
		t.Fatalf("expected 1 source, got %d", len(sources))
	}
}

func TestManager_GetResourceOwnership(t *testing.T) {
	t.Parallel()
	now := time.Now()
	mp := &mockProvider{
		kind:       ProviderArgoCD,
		instanceID: "argocd/argocd",
		apps: []Application{
			{
				Name: "myapp", Namespace: "argocd",
				Provider: ProviderArgoCD, InstanceID: "argocd/argocd",
				SyncStatus: SyncStatusSynced, HealthStatus: HealthStatusHealthy,
				LastSyncedAt: &now, LastSyncCommit: "abc123",
			},
		},
		tree: []ResourceNode{
			{Group: "apps", Kind: "Deployment", Namespace: "default", Name: "web"},
			{Group: "", Kind: "Service", Namespace: "default", Name: "web-svc"},
		},
	}
	m := &Manager{providers: []Provider{mp}}
	refs, err := m.GetResourceOwnership(context.Background())
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(refs) != 2 {
		t.Fatalf("expected 2 refs, got %d", len(refs))
	}
	if refs[0].AppName != "myapp" {
		t.Errorf("refs[0].AppName = %q, want myapp", refs[0].AppName)
	}
	if refs[0].Kind != "Deployment" {
		t.Errorf("refs[0].Kind = %q, want Deployment", refs[0].Kind)
	}
	if refs[0].LastSyncCommit != "abc123" {
		t.Errorf("refs[0].LastSyncCommit = %q, want abc123", refs[0].LastSyncCommit)
	}
}

func TestManager_GetManagedClusters(t *testing.T) {
	t.Parallel()
	mp := &mockProvider{
		kind:       ProviderArgoCD,
		instanceID: "argocd/argocd",
		apps: []Application{
			{
				Name: "app1", Namespace: "argocd",
				DestServer: "https://kubernetes.default.svc",
				Provider:   ProviderArgoCD, InstanceID: "argocd/argocd",
				HealthStatus: HealthStatusHealthy, SyncStatus: SyncStatusSynced,
			},
			{
				Name: "app2", Namespace: "argocd",
				DestCluster: "prod-cluster",
				Provider:    ProviderArgoCD, InstanceID: "argocd/argocd",
				HealthStatus: HealthStatusDegraded, SyncStatus: SyncStatusOutOfSync,
			},
			{
				Name: "app3", Namespace: "argocd",
				DestServer: "https://kubernetes.default.svc",
				Provider:   ProviderArgoCD, InstanceID: "argocd/argocd",
				HealthStatus: HealthStatusHealthy, SyncStatus: SyncStatusSynced,
			},
		},
	}
	m := &Manager{providers: []Provider{mp}}
	clusters, failed := m.GetManagedClusters(context.Background())
	if failed != nil {
		t.Fatalf("unexpected error: %v", failed)
	}
	if len(clusters) != 2 {
		t.Fatalf("expected 2 clusters, got %d", len(clusters))
	}
	// in-cluster should be first (IsLocal=true sorting).
	if !clusters[0].IsLocal {
		t.Error("expected first cluster to be local")
	}
	if clusters[0].AppCount != 2 {
		t.Errorf("in-cluster AppCount = %d, want 2", clusters[0].AppCount)
	}
	if clusters[1].Name != "prod-cluster" {
		t.Errorf("second cluster name = %q, want prod-cluster", clusters[1].Name)
	}
	if clusters[1].Degraded != 1 {
		t.Errorf("prod-cluster Degraded = %d, want 1", clusters[1].Degraded)
	}
	if clusters[1].OutOfSync != 1 {
		t.Errorf("prod-cluster OutOfSync = %d, want 1", clusters[1].OutOfSync)
	}
}

func TestManager_GetTopology(t *testing.T) {
	t.Parallel()
	mp := &mockProvider{
		kind:       ProviderArgoCD,
		instanceID: "argocd/argocd",
		name:       "Argo CD",
		healthy:    true,
		apps: []Application{
			{
				Name: "app1", Namespace: "argocd",
				Provider: ProviderArgoCD, InstanceID: "argocd/argocd",
				DestServer:   "https://kubernetes.default.svc",
				HealthStatus: HealthStatusHealthy,
			},
		},
	}
	m := &Manager{providers: []Provider{mp}}
	nodes, failed := m.GetTopology(context.Background())
	if failed != nil {
		t.Fatalf("unexpected error: %v", failed)
	}
	// Expect: 1 controller + 1 app + 1 cluster = 3 nodes.
	if len(nodes) != 3 {
		t.Fatalf("expected 3 topology nodes, got %d", len(nodes))
	}

	// First node should be controller.
	if nodes[0].Kind != "controller" {
		t.Errorf("nodes[0].Kind = %q, want controller", nodes[0].Kind)
	}
	if nodes[0].Health != "Healthy" {
		t.Errorf("nodes[0].Health = %q, want Healthy", nodes[0].Health)
	}
	if nodes[0].AppCount != 1 {
		t.Errorf("nodes[0].AppCount = %d, want 1", nodes[0].AppCount)
	}

	// Second should be the app.
	if nodes[1].Kind != "app" {
		t.Errorf("nodes[1].Kind = %q, want app", nodes[1].Kind)
	}
	if nodes[1].ParentID != "ctrl:argocd/argocd" {
		t.Errorf("nodes[1].ParentID = %q, want ctrl:argocd/argocd", nodes[1].ParentID)
	}

	// Third is cluster.
	if nodes[2].Kind != "cluster" {
		t.Errorf("nodes[2].Kind = %q, want cluster", nodes[2].Kind)
	}
}

func TestManager_GetTopology_DegradedController(t *testing.T) {
	t.Parallel()
	mp := &mockProvider{
		kind: ProviderArgoCD, instanceID: "argocd/argocd",
		name: "Argo CD", healthy: false,
	}
	m := &Manager{providers: []Provider{mp}}
	nodes, failed := m.GetTopology(context.Background())
	if failed != nil {
		t.Fatalf("unexpected error: %v", failed)
	}
	if nodes[0].Health != "Degraded" {
		t.Errorf("expected Degraded, got %q", nodes[0].Health)
	}
}

// resolveAppOfAppsHierarchy tests

func TestResolveAppOfAppsHierarchy(t *testing.T) {
	t.Parallel()
	m := &Manager{}
	apps := []Application{
		{
			Name: "parent", Namespace: "argocd", ChildCount: 1,
			Project: "myproject", InstanceID: "argocd/argocd",
		},
		{
			Name: "child", Namespace: "argocd",
			Project: "myproject", InstanceID: "argocd/argocd",
			Labels: map[string]string{"app.kubernetes.io/instance": "parent-child"},
		},
	}
	m.resolveAppOfAppsHierarchy(apps)
	if apps[1].ManagedBy != "argocd/parent" {
		t.Errorf("child ManagedBy = %q, want argocd/parent", apps[1].ManagedBy)
	}
}

func TestResolveAppOfAppsHierarchy_NoMatch(t *testing.T) {
	t.Parallel()
	m := &Manager{}
	apps := []Application{
		{Name: "parent", Namespace: "argocd", ChildCount: 1, Project: "proj1", InstanceID: "argocd/argocd"},
		{Name: "other", Namespace: "argocd", Project: "proj2", InstanceID: "argocd/argocd"},
	}
	m.resolveAppOfAppsHierarchy(apps)
	if apps[1].ManagedBy != "" {
		t.Errorf("expected empty ManagedBy, got %q", apps[1].ManagedBy)
	}
}

// Discovery detection tests with fake clientset

func newFakeManagerWithDeployments(objects ...runtime.Object) *Manager {
	cs := fake.NewSimpleClientset(objects...)
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	return NewManager(dc, cs)
}

func TestDetectAllArgoInstances(t *testing.T) {
	t.Parallel()
	dep1 := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "argocd-server", Namespace: "argocd"},
	}
	dep2 := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "argocd-server", Namespace: "argocd-staging"},
	}
	dep3 := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{
			Name: "custom-argo", Namespace: "team-platform",
			Labels: map[string]string{"app.kubernetes.io/part-of": "argocd"},
		},
	}
	m := newFakeManagerWithDeployments(dep1, dep2, dep3)
	namespaces := m.detectAllArgoInstances(context.Background())
	if len(namespaces) != 3 {
		t.Fatalf("expected 3 instances, got %d: %v", len(namespaces), namespaces)
	}
	// Sorted alphabetically.
	if namespaces[0] != "argocd" || namespaces[1] != "argocd-staging" || namespaces[2] != "team-platform" {
		t.Errorf("unexpected order: %v", namespaces)
	}
}

func TestDetectAllArgoInstances_NoDeployments(t *testing.T) {
	t.Parallel()
	m := newFakeManagerWithDeployments()
	namespaces := m.detectAllArgoInstances(context.Background())
	if len(namespaces) != 0 {
		t.Errorf("expected 0, got %v", namespaces)
	}
}

func TestDetectAllFluxInstances(t *testing.T) {
	t.Parallel()
	dep1 := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "source-controller", Namespace: "flux-system"},
	}
	dep2 := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "kustomize-controller", Namespace: "flux-prod"},
	}
	m := newFakeManagerWithDeployments(dep1, dep2)
	namespaces := m.detectAllFluxInstances(context.Background())
	if len(namespaces) != 2 {
		t.Fatalf("expected 2, got %d: %v", len(namespaces), namespaces)
	}
	if namespaces[0] != "flux-prod" || namespaces[1] != "flux-system" {
		t.Errorf("unexpected order: %v", namespaces)
	}
}

func TestDetectAllFluxInstances_ByLabel(t *testing.T) {
	t.Parallel()
	dep := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{
			Name: "custom-flux", Namespace: "infra",
			Labels: map[string]string{"app.kubernetes.io/part-of": "flux"},
		},
	}
	m := newFakeManagerWithDeployments(dep)
	namespaces := m.detectAllFluxInstances(context.Background())
	if len(namespaces) != 1 || namespaces[0] != "infra" {
		t.Errorf("expected [infra], got %v", namespaces)
	}
}

func TestDetectArgoNamespaceFallback(t *testing.T) {
	t.Parallel()
	ns := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "argocd"}}
	m := newFakeManagerWithDeployments(ns)
	found := m.detectArgoNamespaceFallback(context.Background())
	if len(found) != 1 || found[0] != "argocd" {
		t.Errorf("expected [argocd], got %v", found)
	}
}

func TestDetectFluxNamespaceFallback(t *testing.T) {
	t.Parallel()
	ns := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "flux-system"}}
	m := newFakeManagerWithDeployments(ns)
	found := m.detectFluxNamespaceFallback(context.Background())
	if len(found) != 1 || found[0] != "flux-system" {
		t.Errorf("expected [flux-system], got %v", found)
	}
}

func TestDetectFluxNamespaceFallback_NoneFound(t *testing.T) {
	t.Parallel()
	m := newFakeManagerWithDeployments()
	found := m.detectFluxNamespaceFallback(context.Background())
	if len(found) != 0 {
		t.Errorf("expected empty, got %v", found)
	}
}

// Discover integration test with fake clients

func TestManager_Discover_NoGitOps(t *testing.T) {
	t.Parallel()
	m := newFakeManagerWithDeployments()
	info, err := m.Discover(context.Background())
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if info != nil {
		t.Errorf("expected nil (no controllers), got %v", info)
	}
}

func TestManager_Discover_CacheHit(t *testing.T) {
	t.Parallel()
	mp := &mockProvider{
		kind:       ProviderArgoCD,
		instanceID: "argocd/argocd",
		name:       "Argo CD",
		healthy:    true,
	}
	m := &Manager{
		providers:     []Provider{mp},
		lastDiscovery: time.Now(),
		cacheTTL:      defaultDiscoveryCacheTTL,
		clientset:     fake.NewSimpleClientset(),
	}
	info, err := m.Discover(context.Background())
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(info) != 1 {
		t.Fatalf("expected 1 cached provider, got %d", len(info))
	}
	if info[0].Kind != ProviderArgoCD {
		t.Errorf("kind = %q, want argocd", info[0].Kind)
	}
}

// ArgoCD provider constructor & method tests

func TestNewArgoCDProvider(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewArgoCDProvider(dc, cs, "argocd")
	if p.Kind() != ProviderArgoCD {
		t.Errorf("Kind = %q, want argocd", p.Kind())
	}
	if p.InstanceID() != "argocd/argocd" {
		t.Errorf("InstanceID = %q, want argocd/argocd", p.InstanceID())
	}
	if p.Name() != "Argo CD" {
		t.Errorf("Name = %q, want Argo CD", p.Name())
	}
	if p.controllerNamespace() != "argocd" {
		t.Errorf("controllerNamespace = %q, want argocd", p.controllerNamespace())
	}
}

func TestNewArgoCDProvider_EmptyNamespace(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewArgoCDProvider(dc, cs, "")
	if p.InstanceID() != "argocd/argocd" {
		t.Errorf("InstanceID = %q, want argocd/argocd", p.InstanceID())
	}
	// Empty namespace -> controllerNamespace() returns "argocd" default.
	if p.controllerNamespace() != "argocd" {
		t.Errorf("controllerNamespace = %q, want argocd", p.controllerNamespace())
	}
}

func TestArgoCDProvider_Healthy(t *testing.T) {
	t.Parallel()
	dep := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "argocd-server", Namespace: "argocd"},
		Status:     appsv1.DeploymentStatus{AvailableReplicas: 1},
	}
	cs := fake.NewSimpleClientset(dep)
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	p := NewArgoCDProvider(dc, cs, "argocd")
	if !p.Healthy(context.Background()) {
		t.Error("expected healthy")
	}
}

func TestArgoCDProvider_NotHealthy(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	p := NewArgoCDProvider(dc, cs, "argocd")
	if p.Healthy(context.Background()) {
		t.Error("expected not healthy with no deployments")
	}
}

func TestArgoCDProvider_ParseArgoApp(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewArgoCDProvider(dc, cs, "argocd")

	obj := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "argoproj.io/v1alpha1",
			"kind":       "Application",
			"metadata": map[string]any{
				"name":              "web-app",
				"namespace":         "argocd",
				"creationTimestamp": "2026-01-15T10:00:00Z",
				"labels": map[string]any{
					"team": "platform",
				},
				"annotations": map[string]any{
					"note": "test",
				},
			},
			"spec": map[string]any{
				"project": "default",
				"source": map[string]any{
					"repoURL":        "https://github.com/myorg/myrepo.git",
					"path":           "k8s/",
					"targetRevision": "main",
				},
				"destination": map[string]any{
					"server":    "https://kubernetes.default.svc",
					"namespace": "production",
				},
			},
			"status": map[string]any{
				"sync": map[string]any{
					"status":   "Synced",
					"revision": "abc123def456",
				},
				"health": map[string]any{
					"status":  "Healthy",
					"message": "all good",
				},
				"operationState": map[string]any{
					"finishedAt": "2026-01-15T12:00:00Z",
				},
				"resources": []any{
					map[string]any{"group": "apps", "kind": "Deployment", "name": "web", "namespace": "production", "status": "Synced"},
					map[string]any{"group": "", "kind": "Service", "name": "web-svc", "namespace": "production", "status": "OutOfSync"},
				},
				"conditions": []any{
					map[string]any{
						"type": "SyncError", "status": "True",
						"reason": "ComparisonError", "message": "diff error",
						"lastTransitionTime": "2026-01-15T11:00:00Z",
					},
				},
			},
		},
	}

	app := p.parseArgoApp(obj)
	if app.Name != "web-app" {
		t.Errorf("Name = %q, want web-app", app.Name)
	}
	if app.Namespace != "argocd" {
		t.Errorf("Namespace = %q, want argocd", app.Namespace)
	}
	if app.Provider != ProviderArgoCD {
		t.Errorf("Provider = %q, want argocd", app.Provider)
	}
	if app.RepoURL != "https://github.com/myorg/myrepo.git" {
		t.Errorf("RepoURL = %q", app.RepoURL)
	}
	if app.Path != "k8s/" {
		t.Errorf("Path = %q, want k8s/", app.Path)
	}
	if app.TargetRef != "main" {
		t.Errorf("TargetRef = %q, want main", app.TargetRef)
	}
	if app.SourceType != "git" {
		t.Errorf("SourceType = %q, want git", app.SourceType)
	}
	if app.RepoOrg != "myorg" {
		t.Errorf("RepoOrg = %q, want myorg", app.RepoOrg)
	}
	if app.DestServer != "https://kubernetes.default.svc" {
		t.Errorf("DestServer = %q", app.DestServer)
	}
	if app.DestCluster != "in-cluster" {
		t.Errorf("DestCluster = %q, want in-cluster", app.DestCluster)
	}
	if app.DestNamespace != "production" {
		t.Errorf("DestNamespace = %q, want production", app.DestNamespace)
	}
	if app.SyncStatus != SyncStatusSynced {
		t.Errorf("SyncStatus = %q, want Synced", app.SyncStatus)
	}
	if app.HealthStatus != HealthStatusHealthy {
		t.Errorf("HealthStatus = %q, want Healthy", app.HealthStatus)
	}
	if app.Message != "all good" {
		t.Errorf("Message = %q", app.Message)
	}
	if app.Project != "default" {
		t.Errorf("Project = %q, want default", app.Project)
	}
	if app.RawKind != "Application" {
		t.Errorf("RawKind = %q, want Application", app.RawKind)
	}
	if app.ResourceCount != 2 {
		t.Errorf("ResourceCount = %d, want 2", app.ResourceCount)
	}
	if app.SyncedCount != 1 {
		t.Errorf("SyncedCount = %d, want 1", app.SyncedCount)
	}
	if app.OutOfSyncCount != 1 {
		t.Errorf("OutOfSyncCount = %d, want 1", app.OutOfSyncCount)
	}
	if app.LastSyncedAt == nil {
		t.Fatal("LastSyncedAt should not be nil")
	}
	if app.LastSyncCommit != "abc123def456" {
		t.Errorf("LastSyncCommit = %q, want abc123def456", app.LastSyncCommit)
	}
	if len(app.Conditions) != 1 {
		t.Fatalf("expected 1 condition, got %d", len(app.Conditions))
	}
	if app.Conditions[0].Type != "SyncError" {
		t.Errorf("condition type = %q, want SyncError", app.Conditions[0].Type)
	}
}

func TestArgoCDProvider_ParseArgoApp_AppOfApps(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewArgoCDProvider(dc, cs, "argocd")

	obj := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "argoproj.io/v1alpha1",
			"kind":       "Application",
			"metadata": map[string]any{
				"name": "root-app", "namespace": "argocd",
			},
			"spec": map[string]any{
				"source":      map[string]any{"repoURL": "https://github.com/org/repo"},
				"destination": map[string]any{"server": "https://kubernetes.default.svc"},
			},
			"status": map[string]any{
				"resources": []any{
					map[string]any{"group": "argoproj.io", "kind": "Application", "name": "child1"},
					map[string]any{"group": "argoproj.io", "kind": "Application", "name": "child2"},
				},
			},
		},
	}
	app := p.parseArgoApp(obj)
	if app.ChildCount != 2 {
		t.Errorf("ChildCount = %d, want 2 (app-of-apps pattern)", app.ChildCount)
	}
}

func TestArgoCDProvider_ParseArgoApp_OwnedByAppSet(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewArgoCDProvider(dc, cs, "argocd")

	obj := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "argoproj.io/v1alpha1",
			"kind":       "Application",
			"metadata": map[string]any{
				"name": "generated-app", "namespace": "argocd",
				"ownerReferences": []any{
					map[string]any{
						"apiVersion": "argoproj.io/v1alpha1",
						"kind":       "ApplicationSet",
						"name":       "my-appset",
					},
				},
			},
			"spec": map[string]any{
				"source":      map[string]any{},
				"destination": map[string]any{},
			},
		},
	}
	app := p.parseArgoApp(obj)
	if app.ManagedBy != "argocd/my-appset" {
		t.Errorf("ManagedBy = %q, want argocd/my-appset", app.ManagedBy)
	}
}

func TestArgoCDProvider_ParseArgoApp_ManagedByAnnotation(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewArgoCDProvider(dc, cs, "argocd")

	obj := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "argoproj.io/v1alpha1",
			"kind":       "Application",
			"metadata": map[string]any{
				"name": "managed-app", "namespace": "argocd",
				"annotations": map[string]any{
					"argocd.argoproj.io/managed-by": "argocd/parent-app",
				},
			},
			"spec": map[string]any{
				"source":      map[string]any{},
				"destination": map[string]any{},
			},
		},
	}
	app := p.parseArgoApp(obj)
	if app.ManagedBy != "argocd/parent-app" {
		t.Errorf("ManagedBy = %q, want argocd/parent-app", app.ManagedBy)
	}
}

func TestArgoCDProvider_ListApplications_WithDynamic(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()

	argoApp := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "argoproj.io/v1alpha1",
			"kind":       "Application",
			"metadata":   map[string]any{"name": "test-app", "namespace": "argocd"},
			"spec": map[string]any{
				"source":      map[string]any{"repoURL": "https://github.com/org/repo"},
				"destination": map[string]any{"server": "https://kubernetes.default.svc"},
			},
		},
	}
	argoApp.SetGroupVersionKind(schema.GroupVersionKind{
		Group: "argoproj.io", Version: "v1alpha1", Kind: "Application",
	})

	dc := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			argoAppGVR: "ApplicationList",
		},
		argoApp,
	)
	cs := fake.NewSimpleClientset()
	p := NewArgoCDProvider(dc, cs, "argocd")

	apps, err := p.ListApplications(context.Background())
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(apps) != 1 {
		t.Fatalf("expected 1 app, got %d", len(apps))
	}
	if apps[0].Name != "test-app" {
		t.Errorf("app name = %q, want test-app", apps[0].Name)
	}
}

func TestArgoCDProvider_GetApplicationTree(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()

	argoApp := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "argoproj.io/v1alpha1",
			"kind":       "Application",
			"metadata":   map[string]any{"name": "myapp", "namespace": "argocd"},
			"status": map[string]any{
				"resources": []any{
					map[string]any{"group": "apps", "kind": "Deployment", "namespace": "default", "name": "web", "version": "v1", "status": "Synced", "health": map[string]any{"status": "Healthy"}},
					map[string]any{"group": "", "kind": "Service", "namespace": "default", "name": "web-svc"},
				},
			},
		},
	}
	argoApp.SetGroupVersionKind(schema.GroupVersionKind{
		Group: "argoproj.io", Version: "v1alpha1", Kind: "Application",
	})

	dc := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{argoAppGVR: "ApplicationList"},
		argoApp,
	)
	cs := fake.NewSimpleClientset()
	p := NewArgoCDProvider(dc, cs, "argocd")

	nodes, err := p.GetApplicationTree(context.Background(), "argocd", "myapp", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(nodes) != 2 {
		t.Fatalf("expected 2 nodes, got %d", len(nodes))
	}
	if nodes[0].Kind != "Deployment" || nodes[0].Name != "web" {
		t.Errorf("node 0: %+v", nodes[0])
	}
	if nodes[0].Health != "Healthy" {
		t.Errorf("node 0 health = %q, want Healthy", nodes[0].Health)
	}
}

func TestArgoCDProvider_ListSources(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	proj := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "argoproj.io/v1alpha1",
			"kind":       "AppProject",
			"metadata":   map[string]any{"name": "default", "namespace": "argocd"},
			"spec": map[string]any{
				"sourceRepos": []any{"https://github.com/org/repo1", "https://github.com/org/repo2"},
			},
		},
	}
	proj.SetGroupVersionKind(schema.GroupVersionKind{Group: "argoproj.io", Version: "v1alpha1", Kind: "AppProject"})

	dc := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{argoAppProjectGVR: "AppProjectList"},
		proj,
	)
	cs := fake.NewSimpleClientset()
	p := NewArgoCDProvider(dc, cs, "argocd")

	sources, err := p.ListSources(context.Background())
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(sources) != 2 {
		t.Fatalf("expected 2 sources, got %d", len(sources))
	}
	if sources[0].Kind != "AppProject" {
		t.Errorf("source kind = %q, want AppProject", sources[0].Kind)
	}
	if sources[0].URL != "https://github.com/org/repo1" {
		t.Errorf("source URL = %q", sources[0].URL)
	}
}

// Flux provider constructor & method tests

func TestNewFluxProvider(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "flux-system")
	if p.Kind() != ProviderFlux {
		t.Errorf("Kind = %q, want flux", p.Kind())
	}
	if p.InstanceID() != "flux/flux-system" {
		t.Errorf("InstanceID = %q, want flux/flux-system", p.InstanceID())
	}
	if p.Name() != "Flux CD" {
		t.Errorf("Name = %q, want Flux CD", p.Name())
	}
}

func TestNewFluxProvider_EmptyNamespace(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "")
	if p.InstanceID() != "flux/flux-system" {
		t.Errorf("InstanceID = %q, want flux/flux-system", p.InstanceID())
	}
	if p.controllerNamespace() != "flux-system" {
		t.Errorf("controllerNamespace = %q, want flux-system", p.controllerNamespace())
	}
}

func TestFluxProvider_Healthy(t *testing.T) {
	t.Parallel()
	dep := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "source-controller", Namespace: "flux-system"},
		Status:     appsv1.DeploymentStatus{AvailableReplicas: 1},
	}
	cs := fake.NewSimpleClientset(dep)
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	p := NewFluxProvider(dc, cs, "flux-system")
	if !p.Healthy(context.Background()) {
		t.Error("expected healthy")
	}
}

func TestFluxProvider_NotHealthy(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	p := NewFluxProvider(dc, cs, "flux-system")
	if p.Healthy(context.Background()) {
		t.Error("expected not healthy")
	}
}

func TestFluxProvider_ParseKustomization(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "flux-system")

	obj := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "kustomize.toolkit.fluxcd.io/v1",
			"kind":       "Kustomization",
			"metadata": map[string]any{
				"name": "web-ks", "namespace": "flux-system",
				"creationTimestamp": "2026-01-15T10:00:00Z",
			},
			"spec": map[string]any{
				"path":            "./deploy/production",
				"targetNamespace": "production",
				"sourceRef": map[string]any{
					"kind": "GitRepository",
					"name": "main-repo",
				},
			},
			"status": map[string]any{
				"lastAppliedRevision":   "main@sha1:abc123def456",
				"lastAttemptedRevision": "main@sha1:abc123def456",
				"conditions": []any{
					map[string]any{
						"type": "Ready", "status": "True",
						"message":            "Applied revision: main@sha1:abc123def456",
						"lastTransitionTime": "2026-01-15T12:00:00Z",
					},
				},
				"inventory": map[string]any{
					"entries": []any{
						map[string]any{"id": "production_web_apps_Deployment", "v": "v1"},
						map[string]any{"id": "production_web-svc__Service", "v": "v1"},
					},
				},
			},
		},
	}
	app := p.parseFluxKustomization(obj)
	if app.Name != "web-ks" {
		t.Errorf("Name = %q", app.Name)
	}
	if app.Provider != ProviderFlux {
		t.Errorf("Provider = %q", app.Provider)
	}
	if app.RawKind != "Kustomization" {
		t.Errorf("RawKind = %q, want Kustomization", app.RawKind)
	}
	if app.Path != "./deploy/production" {
		t.Errorf("Path = %q", app.Path)
	}
	if app.TargetRef != "main-repo" {
		t.Errorf("TargetRef = %q, want main-repo", app.TargetRef)
	}
	if app.DestNamespace != "production" {
		t.Errorf("DestNamespace = %q", app.DestNamespace)
	}
	if app.SyncStatus != SyncStatusSynced {
		t.Errorf("SyncStatus = %q, want Synced", app.SyncStatus)
	}
	if app.HealthStatus != HealthStatusHealthy {
		t.Errorf("HealthStatus = %q, want Healthy", app.HealthStatus)
	}
	if app.Revision != "main@sha1:abc123def456" {
		t.Errorf("Revision = %q", app.Revision)
	}
	if app.LastSyncCommit != "abc123def456" {
		t.Errorf("LastSyncCommit = %q", app.LastSyncCommit)
	}
	if app.ResourceCount != 2 {
		t.Errorf("ResourceCount = %d, want 2", app.ResourceCount)
	}
	if len(app.Conditions) != 1 {
		t.Fatalf("expected 1 condition, got %d", len(app.Conditions))
	}
}

func TestFluxProvider_ParseKustomization_Suspended(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "flux-system")

	obj := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "kustomize.toolkit.fluxcd.io/v1",
			"kind":       "Kustomization",
			"metadata":   map[string]any{"name": "suspended-ks", "namespace": "flux-system"},
			"spec": map[string]any{
				"suspend": true,
				"path":    "./k8s",
			},
			"status": map[string]any{},
		},
	}
	app := p.parseFluxKustomization(obj)
	if app.HealthStatus != HealthStatusSuspended {
		t.Errorf("HealthStatus = %q, want Suspended", app.HealthStatus)
	}
}

func TestFluxProvider_ParseKustomization_OutOfSync(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "flux-system")

	obj := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "kustomize.toolkit.fluxcd.io/v1",
			"kind":       "Kustomization",
			"metadata":   map[string]any{"name": "stale-ks", "namespace": "flux-system"},
			"spec":       map[string]any{},
			"status": map[string]any{
				"lastAppliedRevision":   "main@sha1:old123",
				"lastAttemptedRevision": "main@sha1:new456",
			},
		},
	}
	app := p.parseFluxKustomization(obj)
	if app.SyncStatus != SyncStatusOutOfSync {
		t.Errorf("SyncStatus = %q, want OutOfSync (applied != attempted)", app.SyncStatus)
	}
}

func TestFluxProvider_ParseKustomization_CrossCluster(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "flux-system")

	obj := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "kustomize.toolkit.fluxcd.io/v1",
			"kind":       "Kustomization",
			"metadata":   map[string]any{"name": "remote-ks", "namespace": "flux-system"},
			"spec": map[string]any{
				"kubeConfig": map[string]any{
					"secretRef": map[string]any{"name": "prod-cluster-kubeconfig"},
				},
			},
			"status": map[string]any{},
		},
	}
	app := p.parseFluxKustomization(obj)
	if app.DestCluster != "prod-cluster-kubeconfig" {
		t.Errorf("DestCluster = %q, want prod-cluster-kubeconfig", app.DestCluster)
	}
}

func TestFluxProvider_ParseHelmRelease(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "flux-system")

	obj := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "helm.toolkit.fluxcd.io/v2",
			"kind":       "HelmRelease",
			"metadata": map[string]any{
				"name": "nginx", "namespace": "flux-system",
				"creationTimestamp": "2026-01-15T10:00:00Z",
			},
			"spec": map[string]any{
				"targetNamespace": "web",
				"chart": map[string]any{
					"spec": map[string]any{
						"chart":   "nginx-ingress",
						"version": "4.0.0",
						"sourceRef": map[string]any{
							"kind": "HelmRepository",
							"name": "bitnami",
						},
					},
				},
			},
			"status": map[string]any{
				"lastAppliedRevision": "4.0.0",
				"conditions": []any{
					map[string]any{"type": "Ready", "status": "True", "message": "Release reconciled"},
				},
			},
		},
	}
	app := p.parseFluxHelmRelease(obj)
	if app.Name != "nginx" {
		t.Errorf("Name = %q", app.Name)
	}
	if app.RawKind != "HelmRelease" {
		t.Errorf("RawKind = %q, want HelmRelease", app.RawKind)
	}
	if app.Chart != "nginx-ingress" {
		t.Errorf("Chart = %q, want nginx-ingress", app.Chart)
	}
	if app.TargetRef != "4.0.0" {
		t.Errorf("TargetRef = %q, want 4.0.0", app.TargetRef)
	}
	if app.SourceType != "helm" {
		t.Errorf("SourceType = %q, want helm", app.SourceType)
	}
	if app.DestNamespace != "web" {
		t.Errorf("DestNamespace = %q, want web", app.DestNamespace)
	}
	if app.SyncStatus != SyncStatusSynced {
		t.Errorf("SyncStatus = %q, want Synced", app.SyncStatus)
	}
	if app.Revision != "4.0.0" {
		t.Errorf("Revision = %q, want 4.0.0", app.Revision)
	}
}

func TestFluxProvider_ParseHelmRelease_Suspended(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "flux-system")

	obj := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "helm.toolkit.fluxcd.io/v2",
			"kind":       "HelmRelease",
			"metadata":   map[string]any{"name": "suspended-hr", "namespace": "flux-system"},
			"spec": map[string]any{
				"suspend": true,
				"chart":   map[string]any{"spec": map[string]any{}},
			},
			"status": map[string]any{},
		},
	}
	app := p.parseFluxHelmRelease(obj)
	if app.HealthStatus != HealthStatusSuspended {
		t.Errorf("HealthStatus = %q, want Suspended", app.HealthStatus)
	}
}

func TestFluxProvider_ParseFluxSource(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "flux-system")

	obj := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "source.toolkit.fluxcd.io/v1",
			"kind":       "GitRepository",
			"metadata":   map[string]any{"name": "main-repo", "namespace": "flux-system"},
			"spec": map[string]any{
				"url": "https://github.com/myorg/myrepo.git",
				"ref": map[string]any{"branch": "main"},
			},
			"status": map[string]any{
				"conditions": []any{
					map[string]any{"type": "Ready", "status": "True", "message": "stored artifact"},
				},
				"artifact": map[string]any{
					"lastUpdateTime": "2026-01-15T12:00:00Z",
				},
			},
		},
	}
	src := p.parseFluxSource(obj, "GitRepository")
	if src.Name != "main-repo" {
		t.Errorf("Name = %q", src.Name)
	}
	if src.Kind != "GitRepository" {
		t.Errorf("Kind = %q", src.Kind)
	}
	if src.URL != "https://github.com/myorg/myrepo.git" {
		t.Errorf("URL = %q", src.URL)
	}
	if src.Ref != "main" {
		t.Errorf("Ref = %q, want main", src.Ref)
	}
	if src.RepoOrg != "myorg" {
		t.Errorf("RepoOrg = %q, want myorg", src.RepoOrg)
	}
	if !src.Ready {
		t.Error("expected Ready=true")
	}
	if src.LastFetch == nil {
		t.Error("expected LastFetch to be set")
	}
}

func TestFluxProvider_ListApplications_WithDynamic(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()

	ks := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "kustomize.toolkit.fluxcd.io/v1",
			"kind":       "Kustomization",
			"metadata":   map[string]any{"name": "my-ks", "namespace": "flux-system"},
			"spec":       map[string]any{},
			"status":     map[string]any{},
		},
	}
	ks.SetGroupVersionKind(schema.GroupVersionKind{
		Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Kind: "Kustomization",
	})

	dc := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			fluxKustomizationGVR: "KustomizationList",
			fluxHelmReleaseGVR:   "HelmReleaseList",
		},
		ks,
	)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "flux-system")

	apps, err := p.ListApplications(context.Background())
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(apps) != 1 {
		t.Fatalf("expected 1 app, got %d", len(apps))
	}
	if apps[0].Name != "my-ks" {
		t.Errorf("app name = %q, want my-ks", apps[0].Name)
	}
}

func TestFluxProvider_GetApplicationTree_Kustomization(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()

	ks := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "kustomize.toolkit.fluxcd.io/v1",
			"kind":       "Kustomization",
			"metadata":   map[string]any{"name": "web-ks", "namespace": "flux-system"},
			"status": map[string]any{
				"inventory": map[string]any{
					"entries": []any{
						map[string]any{"id": "default_web_apps_Deployment", "v": "v1"},
						map[string]any{"id": "default_web-svc__Service", "v": "v1"},
					},
				},
			},
		},
	}
	ks.SetGroupVersionKind(schema.GroupVersionKind{
		Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Kind: "Kustomization",
	})

	dc := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			fluxKustomizationGVR: "KustomizationList",
		},
		ks,
	)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "flux-system")

	nodes, err := p.GetApplicationTree(context.Background(), "flux-system", "web-ks", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(nodes) != 2 {
		t.Fatalf("expected 2 nodes, got %d", len(nodes))
	}
	if nodes[0].Namespace != "default" || nodes[0].Name != "web" || nodes[0].Kind != "Deployment" {
		t.Errorf("node 0: %+v", nodes[0])
	}
}

// Flux condition helper tests

func TestFluxReadyToSync(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "flux-system")

	tests := []struct {
		name   string
		status map[string]any
		want   SyncStatus
	}{
		{
			"ready true",
			map[string]any{"conditions": []any{map[string]any{"type": "Ready", "status": "True"}}},
			SyncStatusSynced,
		},
		{
			"ready false",
			map[string]any{"conditions": []any{map[string]any{"type": "Ready", "status": "False"}}},
			SyncStatusOutOfSync,
		},
		{
			"no conditions",
			map[string]any{},
			SyncStatusUnknown,
		},
		{
			"nil status",
			nil,
			SyncStatusUnknown,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := p.fluxReadyToSync(tc.status); got != tc.want {
				t.Errorf("fluxReadyToSync = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestFluxConditionHealth(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "flux-system")

	tests := []struct {
		name   string
		status map[string]any
		want   HealthStatus
	}{
		{
			"healthy",
			map[string]any{"conditions": []any{map[string]any{"type": "Ready", "status": "True"}}},
			HealthStatusHealthy,
		},
		{
			"degraded",
			map[string]any{"conditions": []any{map[string]any{"type": "Ready", "status": "False", "reason": "ReconcileFailed"}}},
			HealthStatusDegraded,
		},
		{
			"progressing",
			map[string]any{"conditions": []any{map[string]any{"type": "Ready", "status": "False", "reason": "Progressing"}}},
			HealthStatusProgessing,
		},
		{
			"artifact failed",
			map[string]any{"conditions": []any{map[string]any{"type": "Ready", "status": "False", "reason": "ArtifactFailed"}}},
			HealthStatusProgessing,
		},
		{
			"unknown",
			map[string]any{},
			HealthStatusUnknown,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := p.fluxConditionHealth(tc.status); got != tc.want {
				t.Errorf("fluxConditionHealth = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestFluxReadyMessage(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "flux-system")

	status := map[string]any{
		"conditions": []any{
			map[string]any{"type": "Ready", "status": "True", "message": "Applied revision: main@sha1:abc"},
		},
	}
	if got := p.fluxReadyMessage(status); got != "Applied revision: main@sha1:abc" {
		t.Errorf("fluxReadyMessage = %q", got)
	}

	if got := p.fluxReadyMessage(nil); got != "" {
		t.Errorf("expected empty for nil, got %q", got)
	}
}

func TestFluxParseConditions(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "flux-system")

	status := map[string]any{
		"conditions": []any{
			map[string]any{
				"type": "Ready", "status": "True", "reason": "Succeeded",
				"message":            "ok",
				"lastTransitionTime": "2026-01-15T12:00:00Z",
			},
			map[string]any{
				"type": "Healthy", "status": "True",
			},
		},
	}
	conds := p.parseFluxConditions(status)
	if len(conds) != 2 {
		t.Fatalf("expected 2 conditions, got %d", len(conds))
	}
	if conds[0].Type != "Ready" {
		t.Errorf("cond 0 type = %q", conds[0].Type)
	}
	if conds[0].LastAt.IsZero() {
		t.Error("expected non-zero LastAt for Ready condition")
	}
}

func TestNestedStringSlice(t *testing.T) {
	t.Parallel()
	obj := map[string]any{
		"spec": map[string]any{
			"sourceRepos": []any{"https://github.com/org/repo1", "https://github.com/org/repo2"},
		},
	}
	result := nestedStringSlice(obj, "spec", "sourceRepos")
	if len(result) != 2 {
		t.Fatalf("expected 2 items, got %d", len(result))
	}

	// Missing path returns nil.
	if nestedStringSlice(obj, "spec", "missing") != nil {
		t.Error("expected nil for missing path")
	}
}

// hasAPIGroup tests with fake discovery

func TestHasAPIGroup_Found(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	// The fake clientset registers some default API groups. Register ArgoCD.
	cs.Resources = append(cs.Resources, &metav1.APIResourceList{
		GroupVersion: "argoproj.io/v1alpha1",
		APIResources: []metav1.APIResource{
			{Name: "applications", Kind: "Application"},
		},
	})
	m := &Manager{clientset: cs}
	if !m.hasAPIGroup("argoproj.io") {
		t.Error("expected hasAPIGroup to return true for argoproj.io")
	}
}

func TestHasAPIGroup_NotFound(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	m := &Manager{clientset: cs}
	if m.hasAPIGroup("nonexistent.io") {
		t.Error("expected false for nonexistent API group")
	}
}

// The group list says what the cluster serves; an aggregated API that is
// down (whose resources can't be read) doesn't hide the others.
func TestHasAPIGroup_FromTheGroupList(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	cs.Resources = append(cs.Resources, &metav1.APIResourceList{
		GroupVersion: "kustomize.toolkit.fluxcd.io/v1",
		APIResources: []metav1.APIResource{{Name: "kustomizations", Kind: "Kustomization"}},
	})
	m := &Manager{clientset: cs}
	if !m.hasAPIGroup("kustomize.toolkit.fluxcd.io") || m.hasAPIGroup("argoproj.io") {
		t.Error("want the served Flux group and not Argo CD's")
	}
}

// Discover with registered API groups

func TestManager_Discover_WithArgoCD(t *testing.T) {
	t.Parallel()
	dep := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "argocd-server", Namespace: "argocd"},
		Status:     appsv1.DeploymentStatus{AvailableReplicas: 1},
	}
	cs := fake.NewSimpleClientset(dep)
	cs.Resources = append(cs.Resources, &metav1.APIResourceList{
		GroupVersion: "argoproj.io/v1alpha1",
		APIResources: []metav1.APIResource{
			{Name: "applications", Kind: "Application"},
		},
	})
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			argoAppGVR:        "ApplicationList",
			argoAppProjectGVR: "AppProjectList",
		},
	)
	m := NewManager(dc, cs)
	info, err := m.Discover(context.Background())
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(info) != 1 {
		t.Fatalf("expected 1 provider, got %d", len(info))
	}
	if info[0].Kind != ProviderArgoCD {
		t.Errorf("kind = %q, want argocd", info[0].Kind)
	}
	if info[0].Namespace != "argocd" {
		t.Errorf("namespace = %q, want argocd", info[0].Namespace)
	}
}

func TestManager_Discover_WithFlux(t *testing.T) {
	t.Parallel()
	dep := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "source-controller", Namespace: "flux-system"},
		Status:     appsv1.DeploymentStatus{AvailableReplicas: 1},
	}
	cs := fake.NewSimpleClientset(dep)
	cs.Resources = append(cs.Resources, &metav1.APIResourceList{
		GroupVersion: "source.toolkit.fluxcd.io/v1",
		APIResources: []metav1.APIResource{
			{Name: "gitrepositories", Kind: "GitRepository"},
		},
	})
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			fluxKustomizationGVR:      "KustomizationList",
			fluxHelmReleaseGVR:        "HelmReleaseList",
			fluxHelmReleaseV2Beta1GVR: "HelmReleaseList",
			fluxGitRepoGVR:            "GitRepositoryList",
			fluxHelmRepoGVR:           "HelmRepositoryList",
			fluxOCIRepoGVR:            "OCIRepositoryList",
		},
	)
	m := NewManager(dc, cs)
	info, err := m.Discover(context.Background())
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(info) != 1 {
		t.Fatalf("expected 1 provider, got %d", len(info))
	}
	if info[0].Kind != ProviderFlux {
		t.Errorf("kind = %q, want flux", info[0].Kind)
	}
}

func TestManager_Discover_ArgoFallbackDefault(t *testing.T) {
	t.Parallel()
	// API group exists but no deployments found -> falls back to default namespace.
	cs := fake.NewSimpleClientset()
	cs.Resources = append(cs.Resources, &metav1.APIResourceList{
		GroupVersion: "argoproj.io/v1alpha1",
		APIResources: []metav1.APIResource{
			{Name: "applications", Kind: "Application"},
		},
	})
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			argoAppGVR:        "ApplicationList",
			argoAppProjectGVR: "AppProjectList",
		},
	)
	m := NewManager(dc, cs)
	info, err := m.Discover(context.Background())
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(info) != 1 {
		t.Fatalf("expected 1 (fallback default), got %d", len(info))
	}
	if info[0].InstanceID != "argocd/argocd" {
		t.Errorf("instanceID = %q, want argocd/argocd", info[0].InstanceID)
	}
}

func TestManager_Discover_BothProviders(t *testing.T) {
	t.Parallel()
	argoDep := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "argocd-server", Namespace: "argocd"},
	}
	fluxDep := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "source-controller", Namespace: "flux-system"},
	}
	cs := fake.NewSimpleClientset(argoDep, fluxDep)
	cs.Resources = append(cs.Resources,
		&metav1.APIResourceList{
			GroupVersion: "argoproj.io/v1alpha1",
			APIResources: []metav1.APIResource{{Name: "applications", Kind: "Application"}},
		},
		&metav1.APIResourceList{
			GroupVersion: "kustomize.toolkit.fluxcd.io/v1",
			APIResources: []metav1.APIResource{{Name: "kustomizations", Kind: "Kustomization"}},
		},
	)
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			argoAppGVR:                "ApplicationList",
			argoAppProjectGVR:         "AppProjectList",
			fluxKustomizationGVR:      "KustomizationList",
			fluxHelmReleaseGVR:        "HelmReleaseList",
			fluxHelmReleaseV2Beta1GVR: "HelmReleaseList",
			fluxGitRepoGVR:            "GitRepositoryList",
			fluxHelmRepoGVR:           "HelmRepositoryList",
			fluxOCIRepoGVR:            "OCIRepositoryList",
		},
	)
	m := NewManager(dc, cs)
	info, err := m.Discover(context.Background())
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(info) != 2 {
		t.Fatalf("expected 2 providers (argo + flux), got %d", len(info))
	}
}

// ArgoCD GetApplication with dynamic fake

func TestArgoCDProvider_GetApplication(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	argoApp := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "argoproj.io/v1alpha1",
			"kind":       "Application",
			"metadata":   map[string]any{"name": "myapp", "namespace": "argocd"},
			"spec": map[string]any{
				"source":      map[string]any{"repoURL": "https://github.com/org/repo"},
				"destination": map[string]any{"server": "https://kubernetes.default.svc"},
			},
		},
	}
	argoApp.SetGroupVersionKind(schema.GroupVersionKind{Group: "argoproj.io", Version: "v1alpha1", Kind: "Application"})
	dc := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{argoAppGVR: "ApplicationList"},
		argoApp,
	)
	cs := fake.NewSimpleClientset()
	p := NewArgoCDProvider(dc, cs, "argocd")
	app, err := p.GetApplication(context.Background(), "argocd", "myapp", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if app.Name != "myapp" {
		t.Errorf("Name = %q, want myapp", app.Name)
	}
}

func TestArgoCDProvider_GetApplicationEvents(t *testing.T) {
	t.Parallel()
	ev := &corev1.Event{
		ObjectMeta: metav1.ObjectMeta{Name: "myapp.123", Namespace: "argocd"},
		InvolvedObject: corev1.ObjectReference{
			Name: "myapp", Kind: "Application",
		},
		Type:    "Normal",
		Reason:  "Synced",
		Message: "Successfully synced",
		Source:  corev1.EventSource{Component: "argocd-application-controller"},
	}
	cs := fake.NewSimpleClientset(ev)
	scheme := runtime.NewScheme()
	dc := dynamicfake.NewSimpleDynamicClient(scheme)
	p := NewArgoCDProvider(dc, cs, "argocd")

	events, err := p.GetApplicationEvents(context.Background(), "argocd", "myapp", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	// Note: fake clientset doesn't support FieldSelector filtering, returns all events.
	if len(events) == 0 {
		t.Fatal("expected at least 1 event")
	}
	if events[0].Reason != "Synced" {
		t.Errorf("event reason = %q, want Synced", events[0].Reason)
	}
}

// Flux GetApplication, ListSources, GetApplicationEvents

func TestFluxProvider_GetApplication_Kustomization(t *testing.T) {
	t.Parallel()
	scheme := runtime.NewScheme()
	ks := &unstructured.Unstructured{
		Object: map[string]any{
			"apiVersion": "kustomize.toolkit.fluxcd.io/v1",
			"kind":       "Kustomization",
			"metadata":   map[string]any{"name": "myks", "namespace": "flux-system"},
			"spec":       map[string]any{},
			"status":     map[string]any{},
		},
	}
	ks.SetGroupVersionKind(schema.GroupVersionKind{Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Kind: "Kustomization"})
	dc := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{fluxKustomizationGVR: "KustomizationList"},
		ks,
	)
	cs := fake.NewSimpleClientset()
	p := NewFluxProvider(dc, cs, "flux-system")
	app, err := p.GetApplication(context.Background(), "flux-system", "myks", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if app.Name != "myks" {
		t.Errorf("Name = %q, want myks", app.Name)
	}
	if app.RawKind != "Kustomization" {
		t.Errorf("RawKind = %q, want Kustomization", app.RawKind)
	}
}

// Flux 2.8 removed source.toolkit.fluxcd.io/v1beta2, so HelmRepositories
// and OCIRepositories are read at v1, and at v1beta2 only from a Flux that
// serves no v1 for them yet.
func TestFluxProvider_ListSources_ReadsV1AndOlderFlux(t *testing.T) {
	t.Parallel()
	gvr := func(version, resource string) schema.GroupVersionResource {
		return schema.GroupVersionResource{Group: "source.toolkit.fluxcd.io", Version: version, Resource: resource}
	}
	source := func(version, kind, name string) runtime.Object {
		return &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "source.toolkit.fluxcd.io/" + version,
			"kind":       kind,
			"metadata":   map[string]any{"name": name, "namespace": "flux-system"},
			"spec":       map[string]any{"url": "https://example.com/" + name},
		}}
	}
	for _, tc := range []struct{ name, served, gone string }{
		{name: "Flux 2.8 and later", served: "v1", gone: "v1beta2"},
		{name: "Flux before 2.3", served: "v1beta2", gone: "v1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			dc := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
				map[schema.GroupVersionResource]string{
					gvr("v1", "gitrepositories"):       "GitRepositoryList",
					gvr("v1", "helmrepositories"):      "HelmRepositoryList",
					gvr("v1beta2", "helmrepositories"): "HelmRepositoryList",
					gvr("v1", "ocirepositories"):       "OCIRepositoryList",
					gvr("v1beta2", "ocirepositories"):  "OCIRepositoryList",
				},
				source("v1", "GitRepository", "flux-system"),
				source(tc.served, "HelmRepository", "podinfo"),
				source(tc.served, "OCIRepository", "manifests"),
			)
			// A version the API server doesn't serve answers 404.
			for _, resource := range []string{"helmrepositories", "ocirepositories"} {
				dc.PrependReactor("list", resource, func(a k8stesting.Action) (bool, runtime.Object, error) {
					if a.GetResource().Version != tc.gone {
						return false, nil, nil
					}
					return true, nil, apierrors.NewNotFound(a.GetResource().GroupResource(), "")
				})
			}

			sources, err := NewFluxProvider(dc, fake.NewSimpleClientset(), "flux-system").ListSources(context.Background())
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			got := make([]string, 0, len(sources))
			for _, s := range sources {
				got = append(got, s.Kind+"/"+s.Name)
			}
			slices.Sort(got)
			if want := []string{"GitRepository/flux-system", "HelmRepository/podinfo", "OCIRepository/manifests"}; !slices.Equal(got, want) {
				t.Errorf("sources = %v, want %v", got, want)
			}
		})
	}
}

func TestFluxProvider_GetApplicationEvents(t *testing.T) {
	t.Parallel()
	ev := &corev1.Event{
		ObjectMeta: metav1.ObjectMeta{Name: "myks.456", Namespace: "flux-system"},
		InvolvedObject: corev1.ObjectReference{
			Kind: "Kustomization",
			Name: "myks",
		},
		Type:    "Normal",
		Reason:  "ReconciliationSucceeded",
		Message: "Applied revision: main@sha1:abc",
		Source:  corev1.EventSource{Component: "kustomize-controller"},
	}
	cs := fake.NewSimpleClientset(ev)
	var selectors []string
	cs.PrependReactor("list", "events", func(a k8stesting.Action) (bool, runtime.Object, error) {
		selectors = append(selectors, a.(k8stesting.ListAction).GetListRestrictions().Fields.String())
		return false, nil, nil
	})
	p := NewFluxProvider(newFluxDC(newFluxHelmRelease("flux-system", "podinfo", nil)), cs, "flux-system")

	events, err := p.GetApplicationEvents(context.Background(), "flux-system", "myks", "Kustomization")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(events) == 0 {
		t.Fatal("expected at least 1 event")
	}
	if events[0].Reason != "ReconciliationSucceeded" {
		t.Errorf("event reason = %q, want ReconciliationSucceeded", events[0].Reason)
	}

	// Without a kind, the object's own: here a HelmRelease.
	if _, err := p.GetApplicationEvents(context.Background(), "flux-system", "podinfo", ""); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if want := []string{"involvedObject.kind=Kustomization,involvedObject.name=myks", "involvedObject.kind=HelmRelease,involvedObject.name=podinfo"}; !slices.Equal(selectors, want) {
		t.Errorf("field selectors = %v, want %v", selectors, want)
	}
}
