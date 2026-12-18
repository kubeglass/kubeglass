// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/status"
)

// A Deployment short of replicas turns Unavailable when its progress
// deadline passes, though nothing in it changes; the watch sends it again
// then. Until a reload the list kept it Progressing.
//
// Its pod stopped being ready a second ago and the deadline is 5 seconds,
// so the first snapshot has 4 seconds to come within it. With 2 seconds
// it had one, and a CI runner under -race took that long.
func TestResourceWatcher_SendsADeploymentAgainWhenItsDeadlinePasses(t *testing.T) {
	t.Parallel()
	labels := map[string]string{"app": "web"}
	long := metav1.NewTime(time.Now().Add(-72 * time.Hour))
	cs := fake.NewClientset(
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: "deploy-web", Generation: 2},
			Spec: appsv1.DeploymentSpec{
				Replicas: ptr.To[int32](3), Selector: &metav1.LabelSelector{MatchLabels: labels}, ProgressDeadlineSeconds: ptr.To[int32](5),
			},
			Status: appsv1.DeploymentStatus{
				ObservedGeneration: 2, Replicas: 3, UpdatedReplicas: 3, ReadyReplicas: 2, AvailableReplicas: 2,
				Conditions: []appsv1.DeploymentCondition{
					{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionTrue, LastTransitionTime: long},
					{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionTrue, Reason: "NewReplicaSetAvailable", LastUpdateTime: long},
				},
			},
		},
		&appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
			Name: "web-abc", Namespace: "shop", UID: "rs-web",
			OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", UID: "deploy-web", Controller: ptr.To(true)}},
		}},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: "web-abc-x", Namespace: "shop", UID: "pod-x", Labels: labels, CreationTimestamp: long,
				OwnerReferences: []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "ReplicaSet", Name: "web-abc", UID: "rs-web", Controller: ptr.To(true)}},
			},
			Status: corev1.PodStatus{Phase: corev1.PodRunning, Conditions: []corev1.PodCondition{
				{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: metav1.NewTime(time.Now().Add(-time.Second))},
			}},
		},
	)
	clients := &k8s.Clients{Context: "test", Clientset: cs, Config: &rest.Config{Host: "https://test"}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub := NewHub(ctx)
	t.Cleanup(hub.CloseAll)
	server, client := wsPair(t)

	cfg := WatchConfig{GVR: schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}, Namespace: "shop", CoalesceWindow: 20 * time.Millisecond}
	rw := NewResourceWatcher("rw-deadline", server, hub, nil, []WatchConfig{cfg}, nil).WithCache(k8s.NewListCache(), clients)
	if err := rw.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer rw.Stop()

	read := func() Message {
		t.Helper()
		_ = client.SetReadDeadline(time.Now().Add(10 * time.Second))
		var m Message
		if err := client.ReadJSON(&m); err != nil {
			t.Fatalf("no message: %v", err)
		}
		return m
	}
	var snap WatchSnapshot
	if m := read(); m.Type != MessageTypeResourceWatchSnapshot || json.Unmarshal(m.Payload, &snap) != nil {
		t.Fatalf("first message = %s, want a snapshot", m.Type)
	}
	if s := snap.Summaries["deploy-web"]; s.Tone != status.ToneProgress || s.State != "Progressing" {
		t.Fatalf("snapshot summary = %+v, want web progressing within its deadline", s)
	}
	m := read()
	var evt WatchEvent
	_ = json.Unmarshal(m.Payload, &evt)
	if m.Type != MessageTypeResourceWatch || evt.EventType != "MODIFIED" || evt.Name != "web" || evt.Summary.Problem != status.Unavailable {
		t.Errorf("then %s %s %s %+v, want web MODIFIED, Unavailable", m.Type, evt.EventType, evt.Name, evt.Summary)
	}
}
