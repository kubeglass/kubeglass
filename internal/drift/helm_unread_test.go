// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package drift

import (
	"context"
	"testing"

	"github.com/kubeglass/kubeglass/internal/inventory"
)

// A target whose Helm releases couldn't be read hasn't lost the reference's.
func TestHelmReleaseDrift_LeavesOutClustersWhoseReleasesWerentRead(t *testing.T) {
	t.Parallel()
	ref := &inventory.ClusterInventory{ContextName: "ref", HelmReleases: []inventory.HelmRelease{{Name: "ingress", Namespace: "ingress", ChartVersion: "4.11.0"}}}
	unread := &inventory.ClusterInventory{ContextName: "unread", Unread: map[string]string{inventory.PartHelm: "secrets is forbidden"}}

	findings, err := (&HelmReleaseDrift{}).Detect(context.Background(), ref, map[string]*inventory.ClusterInventory{"unread": unread})
	if err != nil {
		t.Fatal(err)
	}
	if len(findings) != 0 {
		t.Errorf("findings = %+v, want none for a target whose releases weren't read", findings)
	}

	// Nor does a reference whose releases weren't read tell what a target lacks or adds.
	ref.HelmReleases, ref.Unread = nil, map[string]string{inventory.PartHelm: "secrets is forbidden"}
	target := &inventory.ClusterInventory{ContextName: "t", HelmReleases: []inventory.HelmRelease{{Name: "ingress", Namespace: "ingress", ChartVersion: "4.11.0"}}}
	findings, err = (&HelmReleaseDrift{}).Detect(context.Background(), ref, map[string]*inventory.ClusterInventory{"t": target})
	if err != nil {
		t.Fatal(err)
	}
	if len(findings) != 0 {
		t.Errorf("findings = %+v, want none against a reference whose releases weren't read", findings)
	}
}

// The same holds for each part a detector compares: a target whose CRDs,
// operators or GitOps applications weren't read lacks none of the
// reference's.
func TestDetectors_LeaveOutPartsThatWerentRead(t *testing.T) {
	t.Parallel()
	ref := &inventory.ClusterInventory{
		ContextName: "ref",
		CRDs:        []inventory.InstalledCRD{{Group: "cert-manager.io", Kind: "Certificate", Versions: []string{"v1"}}},
		Operators:   []inventory.InstalledOperator{{Name: "etcd", Version: "1.0.0"}},
	}
	unread := &inventory.ClusterInventory{ContextName: "unread", Unread: map[string]string{
		inventory.PartCRDs: "customresourcedefinitions is forbidden", inventory.PartOperators: "clusterserviceversions is forbidden",
	}}
	for _, d := range []Detector{&CRDSchemaDrift{}, &OperatorVersionDrift{}} {
		findings, err := d.Detect(context.Background(), ref, map[string]*inventory.ClusterInventory{"unread": unread})
		if err != nil {
			t.Fatal(err)
		}
		if len(findings) != 0 {
			t.Errorf("%s: findings %+v, want none for a target whose part wasn't read", d.Name(), findings)
		}
	}
}
