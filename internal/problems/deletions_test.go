// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package problems

import (
	"context"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/utils/ptr"
)

func deletedAgo(d time.Duration) *metav1.Time { t := metav1.NewTime(now.Add(-d)); return &t }

func mounting(name, claim string, phase corev1.PodPhase) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop", UID: types.UID("uid-" + name)},
		Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}}, Volumes: []corev1.Volume{{
			Name: "data", VolumeSource: corev1.VolumeSource{PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{ClaimName: claim}},
		}}},
		Status: corev1.PodStatus{Phase: phase, Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionTrue}}},
	}
}

// onNode is p scheduled to a node, which is when pvc-protection counts it.
func onNode(p *corev1.Pod) *corev1.Pod { p.Spec.NodeName = "colima"; return p }

// A claim deleted while a pod mounts it waits for that pod; it read as a
// stuck finalizer whose controller may be gone, and stripping that
// finalizer deletes the volume under the pod.
func TestCollectNamesThePodsAClaimWaitsFor(t *testing.T) {
	claim := &corev1.PersistentVolumeClaim{ObjectMeta: metav1.ObjectMeta{
		Name: "data", Namespace: "shop", UID: "uid-data", DeletionTimestamp: deletedAgo(10 * time.Minute), Finalizers: []string{"kubernetes.io/pvc-protection"},
	}, Status: corev1.PersistentVolumeClaimStatus{Phase: corev1.ClaimBound}}
	// As pvc-protection counts them: every pod on a node that names it, a finished one too, and
	// not one that no node runs yet.
	res := Collect(context.Background(), fixture(nil, claim, onNode(mounting("user", "data", corev1.PodRunning)), onNode(mounting("done", "data", corev1.PodSucceeded)),
		mounting("waiting", "data", corev1.PodPending), onNode(mounting("other", "logs", corev1.PodRunning))), Options{Namespace: "shop", Now: now})
	if len(res.Rows) != 1 {
		t.Fatalf("rows = %+v", res.Rows)
	}
	r := res.Rows[0]
	if r.Kind != "PersistentVolumeClaim" || r.Summary.Problem != "ClaimInUse" || r.Summary.Message != "Still held by pods done, user" || r.Summary.Since != now.Add(-10*time.Minute).Format(time.RFC3339) {
		t.Errorf("row = %+v", r)
	}
	// Held by a finished Job's pod alone, it stays for good: it was listed nowhere.
	res = Collect(context.Background(), fixture(nil, claim, onNode(mounting("done", "data", corev1.PodSucceeded))), Options{Namespace: "shop", Now: now})
	if len(res.Rows) != 1 || res.Rows[0].Summary.Message != "Still held by pod done" {
		t.Errorf("rows = %+v, want the finished pod named", res.Rows)
	}

	// Within the minutes a delete takes, or once no pod holds it, nothing.
	claim.DeletionTimestamp = deletedAgo(time.Minute)
	if res := Collect(context.Background(), fixture(nil, claim, onNode(mounting("user", "data", corev1.PodRunning))), Options{Namespace: "shop", Now: now}); len(res.Rows) != 0 {
		t.Errorf("rows = %+v a minute after the delete", res.Rows)
	}
	claim.DeletionTimestamp = deletedAgo(10 * time.Minute)
	if res := Collect(context.Background(), fixture(nil, claim), Options{Namespace: "shop", Now: now}); len(res.Rows) != 0 {
		t.Errorf("rows = %+v with no pod mounting it", res.Rows)
	}
}

// A claim and its pod deleted together (kubectl delete -f, helm uninstall,
// a namespace's deletion), the pod in a 15-minute grace period: the claim
// was ClaimInUse 5 minutes later, saying to delete a pod already being
// deleted, where the only delete left is a force delete that cuts its
// shutdown short.
func TestCollectSaysNothingOfAClaimWhosePodsAreGoing(t *testing.T) {
	claim := &corev1.PersistentVolumeClaim{ObjectMeta: metav1.ObjectMeta{
		Name: "dbdata", Namespace: "shop", UID: "uid-dbdata", DeletionTimestamp: deletedAgo(5*time.Minute + 30*time.Second), Finalizers: []string{"kubernetes.io/pvc-protection"},
	}, Status: corev1.PersistentVolumeClaimStatus{Phase: corev1.ClaimBound}}
	db := onNode(mounting("db", "dbdata", corev1.PodRunning))
	db.DeletionGracePeriodSeconds = ptr.To(int64(900))
	// Its deletionTimestamp is the end of its grace period, 9.5 minutes off.
	end := metav1.NewTime(now.Add(9*time.Minute + 30*time.Second))
	db.DeletionTimestamp = &end
	if res := Collect(context.Background(), fixture(nil, claim, db), Options{Namespace: "shop", Now: now}); len(res.Rows) != 0 {
		t.Errorf("rows = %+v while the claim's only pod is in its grace period", res.Rows)
	}
	// A pod that isn't going still holds it, beside one that is.
	user := onNode(mounting("user", "dbdata", corev1.PodRunning))
	if res := Collect(context.Background(), fixture(nil, claim, db, user), Options{Namespace: "shop", Now: now}); len(res.Rows) != 1 || res.Rows[0].Summary.Message != "Still held by pod user" {
		t.Errorf("rows = %+v, want the claim held by user alone", res.Rows)
	}
	// Stuck past its grace period, the pod holds it, and has its own row that says why.
	stuck := metav1.NewTime(now.Add(-6 * time.Minute))
	db.DeletionTimestamp = &stuck
	claim.DeletionTimestamp = deletedAgo(21 * time.Minute)
	res := Collect(context.Background(), fixture(nil, claim, db), Options{Namespace: "shop", Now: now})
	byKind := map[string]Row{}
	for _, r := range res.Rows {
		byKind[r.Kind] = r
	}
	if len(res.Rows) != 2 || byKind["Pod"].Summary.Problem != "StuckDeleting" ||
		byKind["PersistentVolumeClaim"].Summary.Message != "Still held by pod db (stuck deleting)" {
		t.Errorf("rows = %+v, want the stuck pod's row and the claim held by it", res.Rows)
	}
}

// Foreground deletion waits for what the object owns; while those are
// still within their grace period that is no problem.
func TestCollectSaysWhatAForegroundDeletionWaitsFor(t *testing.T) {
	owner := &appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
		Name: "db", Namespace: "shop", UID: "uid-db", DeletionTimestamp: deletedAgo(6 * time.Minute), Finalizers: []string{"foregroundDeletion"},
	}}
	pod := func(name string, deadline *metav1.Time) *corev1.Pod {
		p := mounting(name, "x", corev1.PodRunning)
		p.OwnerReferences = []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "ReplicaSet", Name: "db", UID: "uid-db", Controller: ptr.To(true)}}
		p.DeletionTimestamp = deadline
		p.DeletionGracePeriodSeconds = ptr.To(int64(600))
		return p
	}
	// Its pod has a 10-minute grace period, 4 minutes of it left.
	inGrace := metav1.NewTime(now.Add(4 * time.Minute))
	if res := Collect(context.Background(), fixture(nil, owner, pod("db-0", &inGrace)), Options{Namespace: "shop", Now: now}); len(res.Rows) != 0 {
		t.Errorf("rows = %+v while its pod is still in its grace period", res.Rows)
	}
	// A pod that isn't being deleted keeps it.
	res := Collect(context.Background(), fixture(nil, owner, pod("db-0", nil), pod("db-1", nil)), Options{Namespace: "shop", Now: now})
	if len(res.Rows) != 1 || res.Rows[0].Summary.Problem != "WaitingForDependents" || res.Rows[0].Summary.Message != "Waiting for what it owns: Pod/db-0, Pod/db-1" {
		t.Errorf("rows = %+v", res.Rows)
	}
	// Owning nothing listed, there is nothing to say.
	if res := Collect(context.Background(), fixture(nil, owner), Options{Namespace: "shop", Now: now}); len(res.Rows) != 0 {
		t.Errorf("rows = %+v", res.Rows)
	}
}

// The garbage collector deletes a foreground-deleted Deployment's
// ReplicaSet in the foreground too, so the ReplicaSet waits for its pods as
// the Deployment does: a pod in a long grace period flagged the
// Deployment, naming the ReplicaSet, 5 minutes after the delete.
func TestCollectFollowsAForegroundDeletionDownItsOwners(t *testing.T) {
	foreground := func(o *metav1.ObjectMeta, ago time.Duration) {
		o.DeletionTimestamp, o.Finalizers = deletedAgo(ago), []string{"foregroundDeletion"}
	}
	dep := &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "slowstop", Namespace: "shop", UID: "uid-dep"}}
	foreground(&dep.ObjectMeta, 6*time.Minute)
	rs := &appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{Name: "slowstop-7469", Namespace: "shop", UID: "uid-rs"}}
	rs.OwnerReferences = []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "Deployment", Name: "slowstop", UID: "uid-dep", Controller: ptr.To(true)}}
	foreground(&rs.ObjectMeta, 6*time.Minute)
	pod := onNode(mounting("slowstop-7469-x", "none", corev1.PodRunning))
	pod.OwnerReferences = []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "ReplicaSet", Name: "slowstop-7469", UID: "uid-rs", Controller: ptr.To(true)}}
	pod.DeletionGracePeriodSeconds = ptr.To(int64(600))

	// Its 10-minute grace period has 4 minutes left: nothing waits wrongly.
	inGrace := metav1.NewTime(now.Add(4 * time.Minute))
	pod.DeletionTimestamp = &inGrace
	if res := Collect(context.Background(), fixture(nil, dep, rs, pod), Options{Namespace: "shop", Now: now}); len(res.Rows) != 0 {
		t.Errorf("rows = %+v while the pod is in its grace period", res.Rows)
	}
	// Stuck well past it, the pod says why, on the Deployment's row.
	pod.DeletionTimestamp = deletedAgo(10 * time.Minute)
	res := Collect(context.Background(), fixture(nil, dep, rs, pod), Options{Namespace: "shop", Now: now})
	if len(res.Rows) != 1 || res.Rows[0].Kind != "Deployment" || res.Rows[0].Summary.Problem != "StuckDeleting" {
		t.Errorf("rows = %+v, want the Deployment's row with its stuck pod", res.Rows)
	}
}

// Every tab asks for problems every 15 seconds; with nothing being
// deleted the deletions pass did its work on every listed object anyway.
func TestWaitingDeletionsCostsNothingWithoutDeletions(t *testing.T) {
	listed := map[objectKey]objectRef{}
	for i := range 2000 {
		name := "cm-" + string(rune('a'+i%26)) + time.Duration(i).String()
		listed[objectKey{"configmaps", "shop", name}] = objectRef{kind: "ConfigMap", namespace: "shop", name: name, uid: name}
	}
	owners := map[string][]metav1.OwnerReference{"cm-a0s": {{UID: "x"}}}
	young := []deletion{{obj: objectRef{kind: "Deployment", uid: "d"}, at: now.Add(-time.Minute), finalizers: []string{"foregroundDeletion"}}}
	if allocs := testing.AllocsPerRun(20, func() { _ = waitingDeletions(young, nil, owners, listed, now) }); allocs > 2 {
		t.Errorf("%v allocations with no deletion due, want next to none", allocs)
	}
}
