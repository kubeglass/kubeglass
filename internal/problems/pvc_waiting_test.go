// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package problems

import (
	"context"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	storagev1 "k8s.io/api/storage/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/utils/ptr"
)

func storageClass(name string, mode storagev1.VolumeBindingMode) *storagev1.StorageClass {
	return &storagev1.StorageClass{ObjectMeta: metav1.ObjectMeta{Name: name}, Provisioner: "rancher.io/local-path", VolumeBindingMode: &mode}
}

func pendingClaim(name, class string, annotations map[string]string) *corev1.PersistentVolumeClaim {
	return &corev1.PersistentVolumeClaim{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop", UID: types.UID("uid-" + name), CreationTimestamp: metav1.NewTime(now.Add(-10 * time.Minute)), Annotations: annotations},
		Spec:       corev1.PersistentVolumeClaimSpec{StorageClassName: ptr.To(class)},
		Status:     corev1.PersistentVolumeClaimStatus{Phase: corev1.ClaimPending},
	}
}

// A claim made ahead of its pod under a class that binds on first consumer
// isn't a problem; one the scheduler placed that still has no volume, one
// under a class that binds at once, and one whose class doesn't exist are.
func TestCollectLeavesOutClaimsWaitingForTheirFirstPod(t *testing.T) {
	t.Parallel()
	list := fixture(nil,
		storageClass("local-path", storagev1.VolumeBindingWaitForFirstConsumer),
		storageClass("fast", storagev1.VolumeBindingImmediate),
		pendingClaim("data-later", "local-path", nil),
		pendingClaim("data-placed", "local-path", map[string]string{"volume.kubernetes.io/selected-node": "n1"}),
		pendingClaim("data-now", "fast", nil),
		pendingClaim("data-nowhere", "gone", nil),
	)
	res := Collect(context.Background(), list, Options{Now: now, Namespace: "shop"})
	got := map[string]string{}
	for _, r := range res.Rows {
		got[r.Name] = r.Summary.Problem
	}
	want := map[string]string{"data-placed": "PVCPending", "data-now": "PVCPending", "data-nowhere": "PVCPending"}
	if len(got) != len(want) {
		t.Errorf("rows = %v, want %v", got, want)
	}
	for name, problem := range want {
		if got[name] != problem {
			t.Errorf("%s: problem %q, want %q", name, got[name], problem)
		}
	}
	if len(res.Unavailable) != 0 {
		t.Errorf("unavailable = %v; the storage classes are read to tell claims apart, not checked", res.Unavailable)
	}
}

// Without the storage classes, as for a user who may not list them, a claim
// that has waited a while stays a problem.
func TestCollectKeepsWaitingClaimsWhenClassesCantBeRead(t *testing.T) {
	t.Parallel()
	list := fixture(map[string]bool{"storageclasses": true}, pendingClaim("data-later", "local-path", nil))
	res := Collect(context.Background(), list, Options{Now: now, Namespace: "shop"})
	if len(res.Rows) != 1 || res.Rows[0].Summary.Problem != "PVCPending" {
		t.Errorf("rows = %+v, want the claim, PVCPending", res.Rows)
	}
	if len(res.Unavailable) != 0 {
		t.Errorf("unavailable = %v", res.Unavailable)
	}
}
