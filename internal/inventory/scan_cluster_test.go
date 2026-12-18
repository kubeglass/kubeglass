// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package inventory

import (
	"context"
	"testing"
	"time"

	"github.com/rs/zerolog"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// TestScanCluster_WithFakeKubeManager exercises the full ScanCluster path
// using a test KubeManager with a registered cluster client.
func TestScanCluster_WithFakeKubeManager(t *testing.T) {
	t.Parallel()

	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: "node-1"},
		Status: corev1.NodeStatus{
			NodeInfo: corev1.NodeSystemInfo{KubeletVersion: "v1.31.0"},
		},
	}
	cs := fake.NewSimpleClientset(node)

	scheme := runtime.NewScheme()
	dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"}:    "CustomResourceDefinitionList",
			{Group: "operators.coreos.com", Version: "v1alpha1", Resource: "clusterserviceversions"}: "ClusterServiceVersionList",
			{Group: "argoproj.io", Version: "v1alpha1", Resource: "applications"}:                    "ApplicationList",
			{Group: "helm.toolkit.fluxcd.io", Version: "v2", Resource: "helmreleases"}:               "HelmReleaseList",
			{Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Resource: "kustomizations"}:        "KustomizationList",
		},
	)

	km := k8s.NewTestKubeManager(cs, dc)
	k8s.RegisterTestClusterClient(km, "test-context", cs, dc)

	scanner := NewScanner(km, zerolog.Nop())
	scanner.cacheTTL = 0 // disable caching

	inv, err := scanner.ScanCluster(context.Background(), "test-context")
	if err != nil {
		t.Fatalf("ScanCluster: %v", err)
	}
	if inv == nil {
		t.Fatal("expected non-nil inventory")
	}
	if inv.ContextName != "test-context" {
		t.Errorf("ContextName = %q, want test-context", inv.ContextName)
	}
	// Fake clientset returns the Go runtime version for Discovery().ServerVersion().
	if inv.KubernetesVersion == "" {
		t.Error("KubernetesVersion should not be empty")
	}
	if inv.NodeCount != 1 {
		t.Errorf("NodeCount = %d, want 1", inv.NodeCount)
	}
}

// TestScanCluster_CacheHit exercises the cache path.
func TestScanCluster_CacheHit(t *testing.T) {
	t.Parallel()

	cs := fake.NewSimpleClientset()
	scheme := runtime.NewScheme()
	dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"}:    "CustomResourceDefinitionList",
			{Group: "operators.coreos.com", Version: "v1alpha1", Resource: "clusterserviceversions"}: "ClusterServiceVersionList",
			{Group: "argoproj.io", Version: "v1alpha1", Resource: "applications"}:                    "ApplicationList",
			{Group: "helm.toolkit.fluxcd.io", Version: "v2", Resource: "helmreleases"}:               "HelmReleaseList",
			{Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Resource: "kustomizations"}:        "KustomizationList",
		},
	)

	km := k8s.NewTestKubeManager(cs, dc)
	k8s.RegisterTestClusterClient(km, "test-context", cs, dc)

	scanner := NewScanner(km, zerolog.Nop())
	scanner.cacheTTL = 5 * time.Minute

	// First call populates cache.
	inv1, err := scanner.ScanCluster(context.Background(), "test-context")
	if err != nil {
		t.Fatal(err)
	}

	// Second call hits cache.
	inv2, err := scanner.ScanCluster(context.Background(), "test-context")
	if err != nil {
		t.Fatal(err)
	}
	if inv1 != inv2 {
		t.Error("expected same pointer from cache hit")
	}
}

// TestScanCluster_BadContext exercises the error path.
func TestScanCluster_BadContext(t *testing.T) {
	t.Parallel()

	cs := fake.NewSimpleClientset()
	km := k8s.NewTestKubeManager(cs, nil)

	scanner := NewScanner(km, zerolog.Nop())
	scanner.cacheTTL = 0

	_, err := scanner.ScanCluster(context.Background(), "nonexistent")
	if err == nil {
		t.Error("expected error for nonexistent context")
	}
}
