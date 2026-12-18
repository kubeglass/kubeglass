// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package inventory

import (
	"context"
	"sync"
	"testing"

	"github.com/rs/zerolog"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// testScanner creates an Scanner that doesn't need a real KubeManager or Store.
func testScanner() *Scanner {
	return &Scanner{
		logger:   zerolog.Nop(),
		cache:    make(map[string]*cachedInventory),
		cacheTTL: 0, // no caching in tests
	}
}

// testClusterClient builds a k8s.ClusterClient with fake clients.
func testClusterClient(cs *fake.Clientset, dc *fakedynamic.FakeDynamicClient) *k8s.ClusterClient {
	return &k8s.ClusterClient{
		Clientset:     cs,
		DynamicClient: dc,
		RESTConfig:    &rest.Config{Host: "https://localhost:6443"},
		Context:       "test-context",
	}
}

// newFakeDynamic returns a fake dynamic client with standard scheme.
func newFakeDynamic(objects ...runtime.Object) *fakedynamic.FakeDynamicClient {
	scheme := runtime.NewScheme()
	return fakedynamic.NewSimpleDynamicClient(scheme, objects...)
}

// scanClusterMeta

func TestScanClusterMeta_WithNodes(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset(
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-1"}},
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-2"}},
		&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "node-3"}},
	)
	dc := newFakeDynamic()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	scanner.scanClusterMeta(context.Background(), cc, inv)

	if inv.NodeCount != 3 {
		t.Errorf("NodeCount = %d, want 3", inv.NodeCount)
	}
	// Fake clientset returns empty version string, but the code path still runs.
	// The key is that no panic occurs and node count is correct.
}

func TestScanClusterMeta_NoNodes(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	dc := newFakeDynamic()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	scanner.scanClusterMeta(context.Background(), cc, inv)

	if inv.NodeCount != 0 {
		t.Errorf("NodeCount = %d, want 0", inv.NodeCount)
	}
}

// scanOperators

func TestScanOperators_WithCSVs(t *testing.T) {
	t.Parallel()
	csvGVR := schema.GroupVersionResource{
		Group: "operators.coreos.com", Version: "v1alpha1", Resource: "clusterserviceversions",
	}

	csv1 := &unstructured.Unstructured{}
	csv1.SetGroupVersionKind(schema.GroupVersionKind{
		Group: "operators.coreos.com", Version: "v1alpha1", Kind: "ClusterServiceVersion",
	})
	csv1.SetName("prometheus-operator.v0.65.0")
	csv1.SetNamespace("monitoring")
	unstructured.SetNestedField(csv1.Object, "0.65.0", "spec", "version")
	unstructured.SetNestedField(csv1.Object, "Succeeded", "status", "phase")
	unstructured.SetNestedField(csv1.Object, "community-operators", "status", "catalogSource")

	csv2 := &unstructured.Unstructured{}
	csv2.SetGroupVersionKind(schema.GroupVersionKind{
		Group: "operators.coreos.com", Version: "v1alpha1", Kind: "ClusterServiceVersion",
	})
	csv2.SetName("elastic-operator.v2.9.0")
	csv2.SetNamespace("elastic-system")
	unstructured.SetNestedField(csv2.Object, "2.9.0", "spec", "version")
	unstructured.SetNestedField(csv2.Object, "Installing", "status", "phase")

	scheme := runtime.NewScheme()
	dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{csvGVR: "ClusterServiceVersionList"},
		csv1, csv2,
	)

	cs := fake.NewSimpleClientset()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	var mu sync.Mutex
	scanner.scanOperators(context.Background(), cc, inv, &mu)

	if len(inv.Operators) != 2 {
		t.Fatalf("len(Operators) = %d, want 2", len(inv.Operators))
	}

	// Find prometheus operator.
	var found bool
	for _, op := range inv.Operators {
		if op.Name == "prometheus-operator.v0.65.0" {
			found = true
			if op.Version != "0.65.0" {
				t.Errorf("Version = %q, want 0.65.0", op.Version)
			}
			if op.Health != "Succeeded" {
				t.Errorf("Health = %q, want Succeeded", op.Health)
			}
			if op.Source != "community-operators" {
				t.Errorf("Source = %q, want community-operators", op.Source)
			}
			if op.Namespace != "monitoring" {
				t.Errorf("Namespace = %q, want monitoring", op.Namespace)
			}
		}
	}
	if !found {
		t.Error("prometheus-operator not found in results")
	}
}

func TestScanOperators_NoOLM(t *testing.T) {
	t.Parallel()
	csvGVR := schema.GroupVersionResource{
		Group: "operators.coreos.com", Version: "v1alpha1", Resource: "clusterserviceversions",
	}
	scheme := runtime.NewScheme()
	dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{csvGVR: "ClusterServiceVersionList"},
	)
	cs := fake.NewSimpleClientset()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	var mu sync.Mutex
	scanner.scanOperators(context.Background(), cc, inv, &mu)

	if len(inv.Operators) != 0 {
		t.Errorf("len(Operators) = %d, want 0", len(inv.Operators))
	}
}

// scanHelmReleases

func TestScanHelmReleases_WithSecrets(t *testing.T) {
	t.Parallel()

	releaseData := makeHelmSecretData(t, "nginx-ingress", "4.7.0", "1.8.1", "deployed", map[string]any{"replicas": 2})

	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "sh.helm.release.v1.nginx.v1",
			Namespace: "ingress-nginx",
			Labels: map[string]string{
				"owner":   "helm",
				"name":    "nginx",
				"version": "1",
				"status":  "deployed",
			},
		},
		Data: map[string][]byte{
			"release": releaseData,
		},
	}

	cs := fake.NewSimpleClientset(secret)
	dc := newFakeDynamic()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	var mu sync.Mutex
	if err := scanner.scanHelmReleases(context.Background(), cc, inv, &mu); err != nil {
		t.Fatal(err)
	}

	if len(inv.HelmReleases) != 1 {
		t.Fatalf("len(HelmReleases) = %d, want 1", len(inv.HelmReleases))
	}

	hr := inv.HelmReleases[0]
	if hr.Name != "nginx" {
		t.Errorf("Name = %q, want nginx", hr.Name)
	}
	if hr.Chart != "nginx-ingress" {
		t.Errorf("Chart = %q, want nginx-ingress", hr.Chart)
	}
	if hr.ChartVersion != "4.7.0" {
		t.Errorf("ChartVersion = %q, want 4.7.0", hr.ChartVersion)
	}
	if hr.AppVersion != "1.8.1" {
		t.Errorf("AppVersion = %q, want 1.8.1", hr.AppVersion)
	}
	if hr.Namespace != "ingress-nginx" {
		t.Errorf("Namespace = %q, want ingress-nginx", hr.Namespace)
	}
}

func TestScanHelmReleases_Deduplication(t *testing.T) {
	t.Parallel()

	data1 := makeHelmSecretData(t, "myapp", "1.0.0", "1.0", "deployed", nil)
	data2 := makeHelmSecretData(t, "myapp", "1.1.0", "1.1", "deployed", nil)

	secret1 := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name: "sh.helm.release.v1.myapp.v1", Namespace: "default",
			Labels: map[string]string{"owner": "helm", "name": "myapp", "version": "1", "status": "deployed"},
		},
		Data: map[string][]byte{"release": data1},
	}
	secret2 := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name: "sh.helm.release.v1.myapp.v2", Namespace: "default",
			Labels: map[string]string{"owner": "helm", "name": "myapp", "version": "2", "status": "deployed"},
		},
		Data: map[string][]byte{"release": data2},
	}

	cs := fake.NewSimpleClientset(secret1, secret2)
	dc := newFakeDynamic()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	var mu sync.Mutex
	if err := scanner.scanHelmReleases(context.Background(), cc, inv, &mu); err != nil {
		t.Fatal(err)
	}

	if len(inv.HelmReleases) != 1 {
		t.Fatalf("len(HelmReleases) = %d, want 1 (dedup)", len(inv.HelmReleases))
	}
	// Should keep the latest version (v2).
	if inv.HelmReleases[0].ChartVersion != "1.1.0" {
		t.Errorf("ChartVersion = %q, want 1.1.0 (latest)", inv.HelmReleases[0].ChartVersion)
	}
}

func TestScanHelmReleases_NoNameLabel(t *testing.T) {
	t.Parallel()

	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name: "helm-orphan", Namespace: "default",
			Labels: map[string]string{"owner": "helm"}, // no "name" label
		},
		Data: map[string][]byte{"release": []byte("ignored")},
	}

	cs := fake.NewSimpleClientset(secret)
	dc := newFakeDynamic()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	var mu sync.Mutex
	if err := scanner.scanHelmReleases(context.Background(), cc, inv, &mu); err != nil {
		t.Fatal(err)
	}

	if len(inv.HelmReleases) != 0 {
		t.Errorf("len(HelmReleases) = %d, want 0 (skipped, no name label)", len(inv.HelmReleases))
	}
}

// scanArgoCD

func TestScanArgoCD_WithApps(t *testing.T) {
	t.Parallel()
	appGVR := schema.GroupVersionResource{
		Group: "argoproj.io", Version: "v1alpha1", Resource: "applications",
	}

	app := &unstructured.Unstructured{}
	app.SetGroupVersionKind(schema.GroupVersionKind{
		Group: "argoproj.io", Version: "v1alpha1", Kind: "Application",
	})
	app.SetName("my-app")
	app.SetNamespace("argocd")
	unstructured.SetNestedField(app.Object, "Synced", "status", "sync", "status")
	unstructured.SetNestedField(app.Object, "Healthy", "status", "health", "status")
	unstructured.SetNestedField(app.Object, "https://github.com/org/repo.git", "spec", "source", "repoURL")
	unstructured.SetNestedField(app.Object, "HEAD", "spec", "source", "targetRevision")
	unstructured.SetNestedField(app.Object, "abc123", "status", "sync", "revision")

	scheme := runtime.NewScheme()
	dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{appGVR: "ApplicationList"},
		app,
	)
	cs := fake.NewSimpleClientset()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	var mu sync.Mutex
	scanner.scanArgoCD(context.Background(), cc, inv, &mu)

	if len(inv.GitOpsApps) != 1 {
		t.Fatalf("len(GitOpsApps) = %d, want 1", len(inv.GitOpsApps))
	}

	a := inv.GitOpsApps[0]
	if a.Name != "my-app" {
		t.Errorf("Name = %q", a.Name)
	}
	if a.Type != "ArgoCD" {
		t.Errorf("Type = %q, want ArgoCD", a.Type)
	}
	if a.SyncStatus != "Synced" {
		t.Errorf("SyncStatus = %q, want Synced", a.SyncStatus)
	}
	if a.HealthStatus != "Healthy" {
		t.Errorf("HealthStatus = %q, want Healthy", a.HealthStatus)
	}
	if a.RepoURL != "https://github.com/org/repo.git" {
		t.Errorf("RepoURL = %q", a.RepoURL)
	}
	if a.TargetRevision != "HEAD" {
		t.Errorf("TargetRevision = %q", a.TargetRevision)
	}
	if a.ActualRevision != "abc123" {
		t.Errorf("ActualRevision = %q", a.ActualRevision)
	}
}

func TestScanArgoCD_NotInstalled(t *testing.T) {
	t.Parallel()
	appGVR := schema.GroupVersionResource{
		Group: "argoproj.io", Version: "v1alpha1", Resource: "applications",
	}
	scheme := runtime.NewScheme()
	dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{appGVR: "ApplicationList"},
	)
	cs := fake.NewSimpleClientset()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	var mu sync.Mutex
	scanner.scanArgoCD(context.Background(), cc, inv, &mu)

	if len(inv.GitOpsApps) != 0 {
		t.Errorf("len(GitOpsApps) = %d, want 0", len(inv.GitOpsApps))
	}
}

// scanFlux

func TestScanFlux_WithKustomizations(t *testing.T) {
	t.Parallel()
	kustomGVR := schema.GroupVersionResource{
		Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Resource: "kustomizations",
	}
	helmGVR := schema.GroupVersionResource{
		Group: "helm.toolkit.fluxcd.io", Version: "v2", Resource: "helmreleases",
	}

	kust := &unstructured.Unstructured{}
	kust.SetGroupVersionKind(schema.GroupVersionKind{
		Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Kind: "Kustomization",
	})
	kust.SetName("infra")
	kust.SetNamespace("flux-system")
	unstructured.SetNestedField(kust.Object, "main/abc123", "status", "lastAppliedRevision")
	unstructured.SetNestedField(kust.Object, "flux-source", "spec", "sourceRef", "name")
	// Set Ready=True condition.
	unstructured.SetNestedSlice(kust.Object, []any{
		map[string]any{"type": "Ready", "status": "True"},
	}, "status", "conditions")

	scheme := runtime.NewScheme()
	dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			kustomGVR: "KustomizationList",
			helmGVR:   "HelmReleaseList",
		},
		kust,
	)
	cs := fake.NewSimpleClientset()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	var mu sync.Mutex
	scanner.scanFlux(context.Background(), cc, inv, &mu)

	if len(inv.GitOpsApps) != 1 {
		t.Fatalf("len(GitOpsApps) = %d, want 1", len(inv.GitOpsApps))
	}

	a := inv.GitOpsApps[0]
	if a.Name != "infra" {
		t.Errorf("Name = %q", a.Name)
	}
	if a.Type != "Flux" {
		t.Errorf("Type = %q", a.Type)
	}
	if a.SyncStatus != "Synced" {
		t.Errorf("SyncStatus = %q, want Synced", a.SyncStatus)
	}
	if a.HealthStatus != "Healthy" {
		t.Errorf("HealthStatus = %q, want Healthy", a.HealthStatus)
	}
	if a.ActualRevision != "main/abc123" {
		t.Errorf("ActualRevision = %q", a.ActualRevision)
	}
	if a.RepoURL != "flux-source" {
		t.Errorf("RepoURL = %q", a.RepoURL)
	}
}

func TestScanFlux_WithHelmReleases(t *testing.T) {
	t.Parallel()
	kustomGVR := schema.GroupVersionResource{
		Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Resource: "kustomizations",
	}
	helmGVR := schema.GroupVersionResource{
		Group: "helm.toolkit.fluxcd.io", Version: "v2", Resource: "helmreleases",
	}

	hr := &unstructured.Unstructured{}
	hr.SetGroupVersionKind(schema.GroupVersionKind{
		Group: "helm.toolkit.fluxcd.io", Version: "v2", Kind: "HelmRelease",
	})
	hr.SetName("redis")
	hr.SetNamespace("databases")
	unstructured.SetNestedField(hr.Object, "v15.0.0", "status", "lastAppliedRevision")
	unstructured.SetNestedSlice(hr.Object, []any{
		map[string]any{"type": "Ready", "status": "False", "reason": "DependencyNotReady"},
	}, "status", "conditions")

	scheme := runtime.NewScheme()
	dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			kustomGVR: "KustomizationList",
			helmGVR:   "HelmReleaseList",
		},
		hr,
	)
	cs := fake.NewSimpleClientset()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	var mu sync.Mutex
	scanner.scanFlux(context.Background(), cc, inv, &mu)

	if len(inv.GitOpsApps) != 1 {
		t.Fatalf("len(GitOpsApps) = %d, want 1", len(inv.GitOpsApps))
	}

	a := inv.GitOpsApps[0]
	if a.SyncStatus != "OutOfSync" {
		t.Errorf("SyncStatus = %q, want OutOfSync", a.SyncStatus)
	}
	if a.HealthStatus != "DependencyNotReady" {
		t.Errorf("HealthStatus = %q, want DependencyNotReady", a.HealthStatus)
	}
}

func TestScanFlux_NotInstalled(t *testing.T) {
	t.Parallel()
	kustomGVR := schema.GroupVersionResource{
		Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Resource: "kustomizations",
	}
	helmGVR := schema.GroupVersionResource{
		Group: "helm.toolkit.fluxcd.io", Version: "v2", Resource: "helmreleases",
	}
	scheme := runtime.NewScheme()
	dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			kustomGVR: "KustomizationList",
			helmGVR:   "HelmReleaseList",
		},
	)
	cs := fake.NewSimpleClientset()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	var mu sync.Mutex
	scanner.scanFlux(context.Background(), cc, inv, &mu)

	if len(inv.GitOpsApps) != 0 {
		t.Errorf("len(GitOpsApps) = %d, want 0", len(inv.GitOpsApps))
	}
}

// scanCRDs

func TestScanCRDs_WithCRDs(t *testing.T) {
	t.Parallel()
	crdGVR := schema.GroupVersionResource{
		Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions",
	}

	crd := &unstructured.Unstructured{}
	crd.SetGroupVersionKind(schema.GroupVersionKind{
		Group: "apiextensions.k8s.io", Version: "v1", Kind: "CustomResourceDefinition",
	})
	crd.SetName("certificates.cert-manager.io")
	unstructured.SetNestedField(crd.Object, "cert-manager.io", "spec", "group")
	unstructured.SetNestedField(crd.Object, "Certificate", "spec", "names", "kind")
	unstructured.SetNestedField(crd.Object, "Namespaced", "spec", "scope")
	unstructured.SetNestedSlice(crd.Object, []any{
		map[string]any{"name": "v1", "storage": true, "served": true},
		map[string]any{"name": "v1alpha1", "storage": false, "served": true},
	}, "spec", "versions")

	scheme := runtime.NewScheme()
	dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{crdGVR: "CustomResourceDefinitionList"},
		crd,
	)
	cs := fake.NewSimpleClientset()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	var mu sync.Mutex
	scanner.scanCRDs(context.Background(), cc, inv, &mu)

	if len(inv.CRDs) != 1 {
		t.Fatalf("len(CRDs) = %d, want 1", len(inv.CRDs))
	}

	c := inv.CRDs[0]
	if c.Group != "cert-manager.io" {
		t.Errorf("Group = %q", c.Group)
	}
	if c.Kind != "Certificate" {
		t.Errorf("Kind = %q", c.Kind)
	}
	if c.Scope != "Namespaced" {
		t.Errorf("Scope = %q", c.Scope)
	}
	if c.StoredVersion != "v1" {
		t.Errorf("StoredVersion = %q, want v1", c.StoredVersion)
	}
	if len(c.Versions) != 2 {
		t.Errorf("len(Versions) = %d, want 2", len(c.Versions))
	}
}

func TestScanCRDs_NoCRDs(t *testing.T) {
	t.Parallel()
	crdGVR := schema.GroupVersionResource{
		Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions",
	}
	scheme := runtime.NewScheme()
	dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{crdGVR: "CustomResourceDefinitionList"},
	)
	cs := fake.NewSimpleClientset()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	var mu sync.Mutex
	scanner.scanCRDs(context.Background(), cc, inv, &mu)

	if len(inv.CRDs) != 0 {
		t.Errorf("len(CRDs) = %d, want 0", len(inv.CRDs))
	}
}

// scanAddons

func TestScanAddons_WithDeployments(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset(
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "istiod", Namespace: "istio-system"},
			Spec: appsv1.DeploymentSpec{
				Template: corev1.PodTemplateSpec{
					Spec: corev1.PodSpec{
						Containers: []corev1.Container{
							{Name: "istiod", Image: "docker.io/istio/pilot:1.20.0"},
						},
					},
				},
			},
		},
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "cert-manager", Namespace: "cert-manager"},
			Spec: appsv1.DeploymentSpec{
				Template: corev1.PodTemplateSpec{
					Spec: corev1.PodSpec{
						Containers: []corev1.Container{
							{Name: "cert-manager", Image: "quay.io/jetstack/cert-manager-controller:v1.14.0"},
						},
					},
				},
			},
		},
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "gatekeeper-controller-manager", Namespace: "gatekeeper-system"},
			Spec: appsv1.DeploymentSpec{
				Template: corev1.PodTemplateSpec{
					Spec: corev1.PodSpec{
						Containers: []corev1.Container{
							{Name: "manager", Image: "openpolicyagent/gatekeeper:v3.15.0"},
						},
					},
				},
			},
		},
	)
	dc := newFakeDynamic()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	var mu sync.Mutex
	scanner.scanAddons(context.Background(), cc, inv, &mu)

	if len(inv.Addons) < 3 {
		t.Fatalf("len(Addons) = %d, want >= 3", len(inv.Addons))
	}

	addonMap := make(map[string]DetectedAddon)
	for _, a := range inv.Addons {
		addonMap[a.Name] = a
	}

	if istio, ok := addonMap["istio"]; ok {
		if istio.Version != "1.20.0" {
			t.Errorf("istio Version = %q, want 1.20.0", istio.Version)
		}
	} else {
		t.Error("istio addon not detected")
	}

	if cm, ok := addonMap["cert-manager"]; ok {
		if cm.Version != "1.14.0" {
			t.Errorf("cert-manager Version = %q, want 1.14.0", cm.Version)
		}
	} else {
		t.Error("cert-manager addon not detected")
	}

	if gk, ok := addonMap["opa-gatekeeper"]; ok {
		if gk.Version != "3.15.0" {
			t.Errorf("opa-gatekeeper Version = %q, want 3.15.0", gk.Version)
		}
	} else {
		t.Error("opa-gatekeeper addon not detected")
	}
}

func TestScanAddons_NoAddons(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	dc := newFakeDynamic()
	cc := testClusterClient(cs, dc)

	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	var mu sync.Mutex
	scanner.scanAddons(context.Background(), cc, inv, &mu)

	if len(inv.Addons) != 0 {
		t.Errorf("len(Addons) = %d, want 0", len(inv.Addons))
	}
}

// An add-on whose controller isn't where the probe looks is still found
// by its API group.
func TestScanAddons_FindsAddonsByTheirAPIGroup(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	cs.Resources = append(cs.Resources,
		&metav1.APIResourceList{GroupVersion: "cert-manager.io/v1", APIResources: []metav1.APIResource{{Name: "certificates", Kind: "Certificate"}}},
		&metav1.APIResourceList{GroupVersion: "constraints.gatekeeper.sh/v1beta1", APIResources: []metav1.APIResource{{Name: "k8srequiredlabels", Kind: "K8sRequiredLabels"}}},
	)
	scanner := testScanner()
	inv := &ClusterInventory{ContextName: "test"}
	var mu sync.Mutex
	scanner.scanAddons(context.Background(), testClusterClient(cs, newFakeDynamic()), inv, &mu)

	found := map[string]string{}
	for _, a := range inv.Addons {
		found[a.Name] = a.DetectionMethod
	}
	if len(found) != 2 || found["cert-manager"] != "api-group" || found["opa-gatekeeper"] != "api-group" {
		t.Fatalf("add-ons %v, want cert-manager and opa-gatekeeper by their API groups", found)
	}
}
