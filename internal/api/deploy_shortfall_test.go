// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/status"
)

// shortDeployment is web in shop, 10 replicas with 9 available, its
// rollout three days done, with its ReplicaSet web-abc.
func shortDeployment() []runtime.Object {
	labels := map[string]string{"app": "web"}
	long := metav1.NewTime(time.Now().Add(-72 * time.Hour))
	return []runtime.Object{
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: "deploy-web", Generation: 2},
			Spec:       appsv1.DeploymentSpec{Replicas: ptr.To[int32](10), Selector: &metav1.LabelSelector{MatchLabels: labels}},
			Status: appsv1.DeploymentStatus{
				ObservedGeneration: 2, Replicas: 10, UpdatedReplicas: 10, ReadyReplicas: 9, AvailableReplicas: 9,
				Conditions: []appsv1.DeploymentCondition{
					{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionTrue, LastTransitionTime: long},
					{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionTrue, Reason: "NewReplicaSetAvailable", LastUpdateTime: long},
				},
			},
		},
		&appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
			Name: "web-abc", Namespace: "shop", UID: "rs-web", Labels: labels,
			OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", UID: "deploy-web", Controller: ptr.To(true)}},
		}},
	}
}

// unreadyPod is a pod of ReplicaSet rs (by UID), created three days ago,
// whose Ready condition turned False unreadyFor ago.
func unreadyPod(name string, rs types.UID, unreadyFor time.Duration) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: name, Namespace: "shop", UID: types.UID("uid-" + name), Labels: map[string]string{"app": "web"},
			CreationTimestamp: metav1.NewTime(time.Now().Add(-72 * time.Hour)),
			OwnerReferences:   []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "ReplicaSet", Name: "web-abc", UID: rs, Controller: ptr.To(true)}},
		},
		Status: corev1.PodStatus{Phase: corev1.PodRunning, Conditions: []corev1.PodCondition{
			{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: metav1.NewTime(time.Now().Add(-unreadyFor))},
		}},
	}
}

// A Deployment's shortfall is timed from when each of its pods stopped
// being ready, not from the pods' creation: one that ran for three days
// and turned unready a minute ago made it Unavailable at once, dated three
// days back. A pod being deleted isn't counted, nor one that only matches
// its selector: the pods are the Deployment's ReplicaSets', as Problems
// takes them.
func TestListObjectsDeploymentShortfallIsTimedFromThePodsTurningUnready(t *testing.T) {
	since := func(d time.Duration) string { return time.Now().Add(-d).UTC().Format(time.RFC3339) }
	deleting := unreadyPod("web-old", "rs-web", 70*time.Hour)
	deleting.DeletionTimestamp = ptr.To(metav1.NewTime(time.Now().Add(-time.Hour)))
	for _, tc := range []struct {
		what               string
		pods               []runtime.Object
		tone, state, since string
	}{
		{"a pod unready for a minute", []runtime.Object{unreadyPod("web-j", "rs-web", time.Minute)}, status.ToneProgress, "Progressing", since(time.Minute)},
		{"a pod unready for 11 minutes", []runtime.Object{unreadyPod("web-j", "rs-web", 11*time.Minute)}, status.ToneError, "Degraded", since(11 * time.Minute)},
		{"and one being deleted", []runtime.Object{unreadyPod("web-j", "rs-web", time.Minute), deleting}, status.ToneProgress, "Progressing", since(time.Minute)},
		{"another ReplicaSet's pod", []runtime.Object{unreadyPod("web-j", "rs-web", time.Minute), unreadyPod("other-x", "rs-other", 20*time.Minute)}, status.ToneProgress, "Progressing", since(time.Minute)},
	} {
		_, router := testAPIRouter(t, append(shortDeployment(), tc.pods...)...)
		rec := apiGet(t, router, "/api/v1/objects/apps/v1/deployments?namespace=shop")
		if rec.Code != http.StatusOK {
			t.Fatalf("deployments: %d %s", rec.Code, rec.Body)
		}
		s := decodeObjects(t, rec.Body.Bytes()).Summaries["deploy-web"]
		if s.Tone != tc.tone || s.State != tc.state || !closeTo(s.Since, tc.since) {
			t.Errorf("%s: summary %+v, want %s %s since %s", tc.what, s, tc.tone, tc.state, tc.since)
		}
	}
}

// closeTo reports whether two RFC 3339 times are within two seconds.
func closeTo(a, b string) bool {
	x, errX := time.Parse(time.RFC3339, a)
	y, errY := time.Parse(time.RFC3339, b)
	if errX != nil || errY != nil {
		return a == b
	}
	return x.Sub(y).Abs() <= 2*time.Second
}

// A user who may list pods only in some namespaces gets the same: the
// pods come from the API server when the cache can't serve them, as they
// do for Problems. The list stayed Progressing while Problems said
// Unavailable.
func TestListObjectsDeploymentShortfallForAUserLimitedToNamespaces(t *testing.T) {
	h, router := testAPIRouter(t, append(shortDeployment(), unreadyPod("web-j", "rs-web", 11*time.Minute))...)
	fakeClientset(t, h).PrependReactor("list", "pods", func(a k8stesting.Action) (bool, runtime.Object, error) {
		if a.GetNamespace() == "" {
			return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "", nil)
		}
		return false, nil, nil
	})
	rec := apiGet(t, router, "/api/v1/objects/apps/v1/deployments?namespace=shop")
	if rec.Code != http.StatusOK {
		t.Fatalf("deployments: %d %s", rec.Code, rec.Body)
	}
	if s := decodeObjects(t, rec.Body.Bytes()).Summaries["deploy-web"]; s.Tone != status.ToneError || s.Problem != status.Unavailable || !closeTo(s.Since, time.Now().Add(-11*time.Minute).UTC().Format(time.RFC3339)) {
		t.Errorf("summary %+v, want Unavailable since its pod turned unready", s)
	}
}

// The map sums a Deployment up with its pods too: a shortfall past its
// deadline is an error there, as on Problems.
func TestGraph_ADeploymentShortPastItsDeadline(t *testing.T) {
	objs := shortDeployment()
	objs[0].(*appsv1.Deployment).Spec.ProgressDeadlineSeconds = ptr.To[int32](30)
	// A minute unready: past its deadline, and not yet a NotReady pod.
	_, router := testAPIRouter(t, append(objs, unreadyPod("web-j", "rs-web", time.Minute))...)
	rec := apiGet(t, router, "/api/v1/graph?namespace=shop")
	if rec.Code != http.StatusOK {
		t.Fatalf("graph: %d %s", rec.Code, rec.Body)
	}
	for _, n := range decodeGraph(t, rec.Body.Bytes()).Nodes {
		if n.ID == "Deployment/shop/web" {
			if n.Summary.Tone != status.ToneError || n.Summary.Problem != status.Unavailable || n.Problem == nil || n.Problem.Summary.Since != n.Summary.Since {
				t.Errorf("web: summary %+v, problem %+v; want Unavailable, as its problem says", n.Summary, n.Problem)
			}
			return
		}
	}
	t.Fatal("no Deployment/shop/web on the map")
}
