// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package drift

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/rs/zerolog"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/inventory"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/store"
)

// A target the scan couldn't scan is named in the result, with why, not
// left out without a word.
func TestRunScan_NamesTheTargetsItCouldNotScan(t *testing.T) {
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
	for _, name := range []string{"ref", "good"} {
		k8s.RegisterTestClusterClient(km, name, cs, dc)
	}
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	e := NewEngine(km, st, inventory.NewScanner(km, zerolog.Nop()), nil, DefaultDetectorConfig())

	got, err := e.RunAdHocScan(context.Background(), "ref", []string{"good", "gone"})
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Unscanned) != 1 || got.Unscanned[0].Cluster != "gone" || got.Unscanned[0].Reason == "" {
		t.Errorf("unscanned = %+v, want gone with a reason", got.Unscanned)
	}
	if got.Summary.TotalClusters != 1 {
		t.Errorf("total clusters = %d, want the one scanned", got.Summary.TotalClusters)
	}
}

// A cluster whose Helm release Secrets KubeGlass may not list (the chart's
// rbac.readSecrets off) has its releases left out of the comparison, and
// the result says so instead of listing it as scanned with no Helm drift.
func TestRunScan_NamesTheClustersWhoseHelmReleasesWerentRead(t *testing.T) {
	t.Parallel()
	gvrs := map[schema.GroupVersionResource]string{
		{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"}:    "CustomResourceDefinitionList",
		{Group: "operators.coreos.com", Version: "v1alpha1", Resource: "clusterserviceversions"}: "ClusterServiceVersionList",
		{Group: "argoproj.io", Version: "v1alpha1", Resource: "applications"}:                    "ApplicationList",
		{Group: "helm.toolkit.fluxcd.io", Version: "v2", Resource: "helmreleases"}:               "HelmReleaseList",
		{Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Resource: "kustomizations"}:        "KustomizationList",
	}
	dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), gvrs)
	readable, locked := fake.NewSimpleClientset(), fake.NewSimpleClientset()
	locked.PrependReactor("list", "secrets", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, "", nil)
	})
	km := k8s.NewTestKubeManager(readable, dc)
	k8s.RegisterTestClusterClient(km, "ref", readable, dc)
	k8s.RegisterTestClusterClient(km, "good", readable, dc)
	k8s.RegisterTestClusterClient(km, "locked", locked, dc)
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	e := NewEngine(km, st, inventory.NewScanner(km, zerolog.Nop()), nil, DefaultDetectorConfig())

	got, err := e.RunAdHocScan(context.Background(), "ref", []string{"good", "locked"})
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Unscanned) != 1 || got.Unscanned[0].Cluster != "locked" || !strings.Contains(got.Unscanned[0].Reason, "Helm releases") {
		t.Errorf("unscanned = %+v, want locked, saying its Helm releases weren't compared", got.Unscanned)
	}

	got, err = e.RunAdHocScan(context.Background(), "locked", []string{"good"})
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Unscanned) != 1 || got.Unscanned[0].Cluster != "locked" || !strings.Contains(got.Unscanned[0].Reason, "reference") {
		t.Errorf("unscanned = %+v, want the reference locked, saying no Helm releases were compared", got.Unscanned)
	}

	// A refused CRD list too, in the same entry for its cluster.
	dcLocked := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), gvrs)
	dcLocked.PrependReactor("list", "customresourcedefinitions", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "customresourcedefinitions"}, "", nil)
	})
	k8s.RegisterTestClusterClient(km, "crdless", locked, dcLocked)
	got, err = e.RunAdHocScan(context.Background(), "ref", []string{"crdless"})
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Unscanned) != 1 || got.Unscanned[0].Cluster != "crdless" || !strings.Contains(got.Unscanned[0].Reason, "Helm releases") || !strings.Contains(got.Unscanned[0].Reason, "CRDs") {
		t.Errorf("unscanned = %+v, want crdless once, naming its Helm releases and CRDs", got.Unscanned)
	}
}

// Why a target wasn't scanned comes from its scan's error alone, not from
// whether the request's time had run out by the time it failed.
func TestUnscannedReason(t *testing.T) {
	t.Parallel()
	for _, err := range []error{context.Canceled, fmt.Errorf("the scan of b didn't finish: %w", context.DeadlineExceeded)} {
		if got := unscannedReason(err); got != "there was no time left to scan it; run the scan again" {
			t.Errorf("%v: %q", err, got)
		}
	}
	if got := unscannedReason(errors.New("get cluster client for gone: no context")); got != "get cluster client for gone: no context" {
		t.Errorf("another error: %q", got)
	}
}

// When no target was scanned, the error says time ran out if it did for
// any of them, whichever failed first.
func TestAllTargetsFailedFindsTheTimeout(t *testing.T) {
	t.Parallel()
	err := allTargetsFailed([]error{
		errors.New(`scan target "gone": get cluster client: no context`),
		fmt.Errorf(`scan target "slow": %w`, context.DeadlineExceeded),
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("%v doesn't say time ran out", err)
	}
}

// With the reference's GitOps applications unread, only their revisions go
// uncompared: each target's out-of-sync and degraded applications are
// still flagged. The reason said the applications weren't compared at all.
func TestUnreadParts_AReferenceWithoutGitOpsLeavesOutTheRevisions(t *testing.T) {
	t.Parallel()
	ref := &inventory.ClusterInventory{ContextName: "ref", Unread: map[string]string{inventory.PartHelm: "forbidden", inventory.PartGitOps: "forbidden"}}
	got := unreadParts([]Detector{&HelmReleaseDrift{}, &GitOpsSyncDrift{}}, "ref", ref, map[string]*inventory.ClusterInventory{"t": {ContextName: "t"}})
	want := "Helm releases and the revisions of GitOps applications weren't compared with any target: KubeGlass may not list them in the reference cluster"
	if len(got) != 1 || got[0].Cluster != "ref" || got[0].Reason != want {
		t.Errorf("unscanned = %+v, want ref: %s", got, want)
	}
}
