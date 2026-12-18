// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package inventory

import (
	"context"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// A scan cut short by its context leaves parts of the inventory out, which
// a drift scan would report as missing: it fails, and isn't cached.
func TestScanCluster_CutShortIsNoScan(t *testing.T) {
	t.Parallel()
	cs := fake.NewSimpleClientset()
	dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
		{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"}:    "CustomResourceDefinitionList",
		{Group: "operators.coreos.com", Version: "v1alpha1", Resource: "clusterserviceversions"}: "ClusterServiceVersionList",
		{Group: "argoproj.io", Version: "v1alpha1", Resource: "applications"}:                    "ApplicationList",
		{Group: "helm.toolkit.fluxcd.io", Version: "v2", Resource: "helmreleases"}:               "HelmReleaseList",
		{Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Resource: "kustomizations"}:        "KustomizationList",
	})
	km := k8s.NewTestKubeManager(cs, dc)
	k8s.RegisterTestClusterClient(km, "test-context", cs, dc)
	scanner := NewScanner(km, zerolog.Nop())
	scanner.cacheTTL = 5 * time.Minute

	ended, cancel := context.WithCancel(context.Background())
	cancel()
	if inv, err := scanner.ScanCluster(ended, "test-context"); err == nil {
		t.Fatalf("a scan whose context ended gave an inventory: %+v", inv)
	}
	scanner.cacheMu.RLock()
	_, cached := scanner.cache["test-context"]
	scanner.cacheMu.RUnlock()
	if cached {
		t.Error("the scan cut short was cached")
	}
	if _, err := scanner.ScanCluster(context.Background(), "test-context"); err != nil {
		t.Errorf("the next scan: %v", err)
	}
}
