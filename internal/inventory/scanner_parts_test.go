// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package inventory

import (
	"context"
	"errors"
	"sync"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

// listKinds are the lists the sub-scans run, as the dynamic client needs them.
var listKinds = map[schema.GroupVersionResource]string{
	{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"}:    "CustomResourceDefinitionList",
	{Group: "operators.coreos.com", Version: "v1alpha1", Resource: "clusterserviceversions"}: "ClusterServiceVersionList",
	{Group: "argoproj.io", Version: "v1alpha1", Resource: "applications"}:                    "ApplicationList",
	{Group: "helm.toolkit.fluxcd.io", Version: "v2", Resource: "helmreleases"}:               "HelmReleaseList",
	{Group: "kustomize.toolkit.fluxcd.io", Version: "v1", Resource: "kustomizations"}:        "KustomizationList",
}

// A sub-scan whose list is refused marks its part unread, so drift leaves
// it out for that cluster: a CRD list that failed reported every reference
// CRD as missing there. A kind the cluster doesn't have is none; any other
// failure fails the scan.
func TestSubScans_ListErrors(t *testing.T) {
	t.Parallel()
	notFound := apierrors.NewNotFound(schema.GroupResource{Resource: "x"}, "")
	forbidden := apierrors.NewForbidden(schema.GroupResource{Resource: "x"}, "", errors.New("no"))
	failing := apierrors.NewInternalError(errors.New("etcd"))
	s := testScanner()
	for _, tc := range []struct {
		part, resource string
		scan           func(context.Context, *ClusterInventory, *fakedynamic.FakeDynamicClient) error
	}{
		{PartCRDs, "customresourcedefinitions", func(ctx context.Context, inv *ClusterInventory, dc *fakedynamic.FakeDynamicClient) error {
			return s.scanCRDs(ctx, testClusterClient(fake.NewClientset(), dc), inv, &sync.Mutex{})
		}},
		{PartOperators, "clusterserviceversions", func(ctx context.Context, inv *ClusterInventory, dc *fakedynamic.FakeDynamicClient) error {
			return s.scanOperators(ctx, testClusterClient(fake.NewClientset(), dc), inv, &sync.Mutex{})
		}},
		{PartGitOps, "applications", func(ctx context.Context, inv *ClusterInventory, dc *fakedynamic.FakeDynamicClient) error {
			return s.scanArgoCD(ctx, testClusterClient(fake.NewClientset(), dc), inv, &sync.Mutex{})
		}},
		{PartGitOps, "kustomizations", func(ctx context.Context, inv *ClusterInventory, dc *fakedynamic.FakeDynamicClient) error {
			return s.scanFlux(ctx, testClusterClient(fake.NewClientset(), dc), inv, &sync.Mutex{})
		}},
	} {
		for _, c := range []struct {
			err        error
			wantErr    bool
			wantUnread bool
		}{{notFound, false, false}, {forbidden, false, true}, {failing, true, false}} {
			dc := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), listKinds)
			dc.PrependReactor("list", tc.resource, func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, c.err })
			inv := &ClusterInventory{ContextName: "test"}
			err := tc.scan(context.Background(), inv, dc)
			if (err != nil) != c.wantErr || (inv.Unread[tc.part] != "") != c.wantUnread {
				t.Errorf("%s on %v: err %v, unread %q; want an error %v, unread %v", tc.resource, c.err, err, inv.Unread[tc.part], c.wantErr, c.wantUnread)
			}
		}
	}
}
