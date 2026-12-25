// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"encoding/json"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/status"
)

// A short Deployment whose deadline passes between the browser's list and
// the watch's is sent again when the watch resumes from the browser's
// list: the watch found it Unavailable already, with nothing left to
// change, and said only "resumed", so the browser kept the Progressing
// its list had. On the cache path and on the API path alike.
func TestResourceWatcher_ResumingSendsADeploymentWhoseDeadlinePassedMeanwhile(t *testing.T) {
	t.Parallel()
	long := metav1.NewTime(time.Now().Add(-72 * time.Hour))
	// Unready for 29.5 s with a deadline of 30 s: it turns 0.5 s from now,
	// after the browser's list and before the watch opens. A resuming watch
	// sends it again only within that deadline of its turn (turnedLately),
	// so the two watches below have 30 s to open: with a 2 s deadline, on a
	// CI runner busy with the other tests (2026-12-25), the second was late.
	unreadySince := metav1.NewTime(time.Now().Add(-29500 * time.Millisecond))
	pod := func(ns string) *corev1.Pod {
		return &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: "web-abc-x", Namespace: ns, UID: types.UID("p-" + ns), CreationTimestamp: long,
				OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "ReplicaSet", Name: "web-abc", UID: types.UID("rs-" + ns), Controller: ptr.To(true)}},
			},
			Status: corev1.PodStatus{Phase: corev1.PodRunning, Conditions: []corev1.PodCondition{
				{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: unreadySince},
			}},
		}
	}

	f := newAPIDeployments(t, 1, 30, 0)
	f.dyn.PrependReactor("list", "pods", func(a k8stesting.Action) (bool, runtime.Object, error) {
		return true, &unstructured.UnstructuredList{Items: []unstructured.Unstructured{unstructuredOf(t, pod(a.GetNamespace()), "v1", "Pod")}}, nil
	})
	var cached appsv1.Deployment
	if err := runtime.DefaultUnstructuredConverter.FromUnstructured(f.deploys[0].Object, &cached); err != nil {
		t.Fatal(err)
	}
	cs := fake.NewClientset(&cached, &appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
		Name: "web-abc", Namespace: "ns-0", UID: "rs-ns-0",
		OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", UID: "d-ns-0", Controller: ptr.To(true)}},
	}}, pod("ns-0"))
	clients := &k8s.Clients{Context: "test", Clientset: cs, Config: &rest.Config{Host: "https://test"}}

	time.Sleep(time.Second) // the browser listed before; the watch opens after the deadline
	hub := NewHub(t.Context())
	t.Cleanup(hub.CloseAll)
	for _, path := range []string{"cache", "API"} {
		server, client := wsPair(t)
		cfg := WatchConfig{
			GVR: deploymentsGVR, Namespace: "ns-0", CoalesceWindow: 20 * time.Millisecond,
			Since: k8s.ListVersion{Fingerprint: fingerprint("d-ns-0", "90"), ResourceVersion: "90"},
		}
		rw := NewResourceWatcher("rw-resume-deadline", server, hub, f.dyn, []WatchConfig{cfg}, nil)
		if path == "cache" {
			rw = rw.WithCache(k8s.NewListCache(), clients)
		}
		read := startWatcher(t, rw, client)
		readMessage(t, read, MessageTypeResourceWatchResumed)
		var evt WatchEvent
		_ = json.Unmarshal(readMessage(t, read, MessageTypeResourceWatch).Payload, &evt)
		if evt.EventType != "MODIFIED" || evt.Name != "web" || evt.Summary.Problem != status.Unavailable {
			t.Errorf("%s path: then %s %s %+v, want web MODIFIED, Unavailable", path, evt.EventType, evt.Name, evt.Summary)
		}
	}
}
