// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package inventory

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

// helmRevision is the Secret Helm keeps revision rev of a release in.
func helmRevision(t *testing.T, release string, rev int, chartVersion, status string) *corev1.Secret {
	t.Helper()
	return &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name: fmt.Sprintf("sh.helm.release.v1.%s.v%d", release, rev), Namespace: "ingress",
			Labels: map[string]string{"owner": "helm", "name": release, "version": fmt.Sprint(rev), "status": status},
		},
		Data: map[string][]byte{"release": makeHelmSecretData(t, "ingress-nginx", chartVersion, chartVersion, status, nil)},
	}
}

// The release is its highest revision, as helm list shows it, whatever
// order the Secrets come in and whatever the chart's version looks like.
func TestScanHelmReleases_KeepsTheHighestRevision(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(
		helmRevision(t, "ingress", 2, "4.10.0", "superseded"),
		helmRevision(t, "ingress", 3, "4.11.0", "deployed"),
		helmRevision(t, "many", 9, "1.9.0", "superseded"),
		helmRevision(t, "many", 10, "1.10.0", "deployed"),
		helmRevision(t, "gone", 1, "2.0.0", "superseded"),
		helmRevision(t, "gone", 2, "2.0.0", "uninstalled"),
	)
	inv := &ClusterInventory{ContextName: "test"}
	if err := testScanner().scanHelmReleases(context.Background(), testClusterClient(cs, newFakeDynamic()), inv, &sync.Mutex{}); err != nil {
		t.Fatal(err)
	}

	got := map[string]string{}
	for _, hr := range inv.HelmReleases {
		got[hr.Name] = hr.ChartVersion + " " + hr.Status
	}
	want := map[string]string{"ingress": "4.11.0 deployed", "many": "1.10.0 deployed"}
	if len(got) != len(want) || got["ingress"] != want["ingress"] || got["many"] != want["many"] {
		t.Errorf("releases = %v, want %v (an uninstalled release kept with --keep-history is left out)", got, want)
	}
}

// A cluster whose Secrets KubeGlass may not list has Helm releases nobody
// knows of, not none: the drift detectors leave them out. Any other failure
// fails the scan.
// A revision in progress (pending-install, pending-upgrade,
// pending-rollback) or being uninstalled isn't what runs while a deployed
// revision does: helm list doesn't show it either. The deployed one is
// compared.
func TestScanHelmReleases_ARevisionInProgressGivesWayToTheDeployedOne(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset(
		helmRevision(t, "ingress", 3, "4.11.0", "deployed"),
		helmRevision(t, "ingress", 4, "4.12.0", "pending-upgrade"),
		helmRevision(t, "back", 5, "1.5.0", "deployed"),
		helmRevision(t, "back", 6, "1.4.0", "pending-rollback"),
		helmRevision(t, "leaving", 2, "2.0.0", "deployed"),
		helmRevision(t, "leaving", 3, "2.1.0", "uninstalling"),
		helmRevision(t, "new", 1, "0.1.0", "pending-install"),
	)
	inv := &ClusterInventory{ContextName: "test"}
	if err := testScanner().scanHelmReleases(context.Background(), testClusterClient(cs, newFakeDynamic()), inv, &sync.Mutex{}); err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, hr := range inv.HelmReleases {
		got[hr.Name] = hr.ChartVersion + " " + hr.Status
	}
	want := map[string]string{"ingress": "4.11.0 deployed", "back": "1.5.0 deployed", "leaving": "2.0.0 deployed", "new": "0.1.0 pending-install"}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("releases = %v, want %v", got, want)
	}
}

func TestScanHelmReleases_ListErrors(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name     string
		err      error
		wantErr  bool
		wantNote bool
	}{
		{"forbidden", apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, "", errors.New("no")), false, true},
		{"server error", apierrors.NewInternalError(errors.New("etcd")), true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cs := fake.NewClientset()
			cs.PrependReactor("list", "secrets", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, tc.err })
			inv := &ClusterInventory{ContextName: "test"}
			err := testScanner().scanHelmReleases(context.Background(), testClusterClient(cs, newFakeDynamic()), inv, &sync.Mutex{})
			if (err != nil) != tc.wantErr {
				t.Errorf("err = %v, want an error: %v", err, tc.wantErr)
			}
			if (inv.Unread[PartHelm] != "") != tc.wantNote {
				t.Errorf("Unread[helm] = %q, want it set: %v", inv.Unread[PartHelm], tc.wantNote)
			}
		})
	}
}
