// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"encoding/json"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/status"
)

// shortWeb is Deployment web in shop, 2 of 3 replicas available, its
// rollout long done, with a progress deadline of deadline seconds.
func shortWeb(deadline int32) *appsv1.Deployment {
	long := metav1.NewTime(time.Now().Add(-72 * time.Hour))
	return &appsv1.Deployment{
		TypeMeta:   metav1.TypeMeta{APIVersion: "apps/v1", Kind: "Deployment"},
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: "deploy-web", Generation: 2},
		Spec:       appsv1.DeploymentSpec{Replicas: ptr.To[int32](3), ProgressDeadlineSeconds: ptr.To(deadline)},
		Status: appsv1.DeploymentStatus{
			ObservedGeneration: 2, Replicas: 3, UpdatedReplicas: 3, ReadyReplicas: 2, AvailableReplicas: 2,
			Conditions: []appsv1.DeploymentCondition{
				{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionTrue, LastTransitionTime: long},
				{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionTrue, Reason: "NewReplicaSetAvailable", LastUpdateTime: long},
			},
		},
	}
}

// dueAt rechecks what ts holds at now and applies what that finds, as the
// rechecks goroutine and the sender do, and returns the events to send.
func dueAt(ts *timedSummaries, now time.Time) []WatchEvent {
	var out []WatchEvent
	for _, r := range ts.recheck(now) {
		if evt, ok := ts.apply(r); ok {
			out = append(out, evt)
		}
	}
	return out
}

// slowPods is an env whose pods are unready since now, and whose
// NotReadyPods waits for release once block is called, as a list on a slow
// API server does.
type slowPods struct {
	slow    atomic.Bool
	release chan struct{}
	once    sync.Once
}

func newSlowPods(t *testing.T) *slowPods {
	p := &slowPods{release: make(chan struct{})}
	t.Cleanup(p.unblock)
	return p
}

func (p *slowPods) env(now time.Time) status.Env {
	return status.Env{NotReadyPods: func(*appsv1.Deployment) (time.Time, time.Time, bool) {
		if p.slow.Load() {
			<-p.release
		}
		return now, now, true
	}}
}

func (p *slowPods) block()   { p.slow.Store(true) }
func (p *slowPods) unblock() { p.once.Do(func() { close(p.release) }) }

// A snapshot (a list again after the watch expired) replaces the objects
// timed holds. A short Deployment deleted while the watch was down was
// still sent as MODIFIED at its deadline, and the browser's list added it
// back as a row.
func TestTimedSummaries_ASnapshotReplacesWhatTheyHold(t *testing.T) {
	t.Parallel()
	now := time.Now()
	web := shortWeb(60)
	env := status.Env{NotReadyPods: func(*appsv1.Deployment) (time.Time, time.Time, bool) { return now, now, true }}
	cfg := WatchConfig{GVR: deploymentsGVR}
	ts := newTimedSummaries(cfg, env)
	noteAll(ts, cfg, []runtime.Object{web})
	if got := dueAt(ts, now.Add(2*time.Minute)); len(got) != 1 || got[0].Name != "web" {
		t.Fatalf("before the relist: %+v, want web sent again at its deadline", got)
	}

	ts = newTimedSummaries(cfg, env)
	noteAll(ts, cfg, []runtime.Object{web})
	noteAll(ts, cfg, nil) // the relist no longer holds web
	if got := dueAt(ts, now.Add(2*time.Minute)); len(got) != 0 {
		t.Errorf("after a relist without web: %+v, want nothing sent", got)
	}
}

// readEvents reads client's watch events, one to a message or batched,
// until none comes within quiet.
func readEvents(client *websocket.Conn, quiet time.Duration) []WatchEvent {
	var out []WatchEvent
	for {
		_ = client.SetReadDeadline(time.Now().Add(quiet))
		var m Message
		if err := client.ReadJSON(&m); err != nil {
			return out
		}
		switch m.Type {
		case MessageTypeResourceWatch:
			var evt WatchEvent
			_ = json.Unmarshal(m.Payload, &evt)
			out = append(out, evt)
		case "resource_watch_batch":
			var evts []WatchEvent
			_ = json.Unmarshal(m.Payload, &evts)
			out = append(out, evts...)
		}
	}
}

// A re-check at a deadline lists the Deployment's pods, which a slow API
// server makes slow; the watch's other events go out meanwhile. The
// re-check ran on the sender, so every batch of the watch waited for it.
func TestSendCoalesced_ARecheckDoesntHoldBackOtherEvents(t *testing.T) {
	t.Parallel()
	pods := newSlowPods(t)
	cfg := WatchConfig{GVR: deploymentsGVR}
	ts := newTimedSummaries(cfg, pods.env(time.Now()))
	noteAll(ts, cfg, []runtime.Object{shortWeb(1)})
	pods.block()

	hub := NewHub(t.Context())
	t.Cleanup(hub.CloseAll)
	server, client := wsPair(t)
	rw := NewResourceWatcher("rw-slow", server, hub, nil, nil, nil)
	events := make(chan WatchEvent)
	go rw.sendCoalesced(t.Context(), events, 20*time.Millisecond, ts)

	time.Sleep(1500 * time.Millisecond) // past web's deadline: its re-check waits on the API server
	select {
	case events <- WatchEvent{EventType: "MODIFIED", Resource: "configmaps", Version: "v1", Namespace: "shop", Name: "other"}:
	case <-time.After(time.Second):
		t.Fatal("the sender took no event while a re-check waited")
	}
	read := func() WatchEvent {
		t.Helper()
		_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
		var m Message
		if err := client.ReadJSON(&m); err != nil {
			t.Fatalf("no message: %v", err)
		}
		var evt WatchEvent
		_ = json.Unmarshal(m.Payload, &evt)
		return evt
	}
	if evt := read(); evt.Name != "other" {
		t.Errorf("first %s %s, want other", evt.EventType, evt.Name)
	}
	pods.unblock()
	if evt := read(); evt.Name != "web" || evt.Summary.Problem != status.Unavailable {
		t.Errorf("then %s %s %+v, want web Unavailable", evt.EventType, evt.Name, evt.Summary)
	}
}

// A re-check that finds web Unavailable while its pods are listed, after
// an event replaced web with a version whose rollout is in progress, isn't
// sent: what it found is of the old version, and sending it would put the
// old summary back over the new one.
func TestSendCoalesced_DropsARecheckOfAnObjectAnEventReplaced(t *testing.T) {
	t.Parallel()
	pods := newSlowPods(t)
	web := shortWeb(1)
	cfg := WatchConfig{GVR: deploymentsGVR}
	ts := newTimedSummaries(cfg, pods.env(time.Now()))
	noteAll(ts, cfg, []runtime.Object{web})
	pods.block()

	hub := NewHub(t.Context())
	t.Cleanup(hub.CloseAll)
	server, client := wsPair(t)
	rw := NewResourceWatcher("rw-replaced", server, hub, nil, nil, nil)
	events := make(chan WatchEvent)
	go rw.sendCoalesced(t.Context(), events, 20*time.Millisecond, ts)

	time.Sleep(1500 * time.Millisecond) // past web's deadline: its re-check waits on the API server
	newer := web.DeepCopy()
	newer.ResourceVersion = "101"
	events <- WatchEvent{
		EventType: "MODIFIED", Resource: "deployments", Group: "apps", Version: "v1", Namespace: "shop", Name: "web",
		ResourceVersion: "101", Object: newer, changesAt: time.Now().Add(time.Hour),
		Summary: status.Summary{Tone: status.ToneProgress, State: "Progressing", Ready: "2/3"},
	}
	time.Sleep(200 * time.Millisecond)
	pods.unblock()

	got := readEvents(client, time.Second)
	if len(got) == 0 {
		t.Fatal("the newer web wasn't sent")
	}
	for _, evt := range got {
		if evt.Summary.Problem == status.Unavailable {
			t.Errorf("sent %s %s rv %q Unavailable after the event that replaced it", evt.EventType, evt.Name, evt.ResourceVersion)
		}
	}
}
