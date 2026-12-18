// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// Problems dates crash loops from BackOff events. The top bar asks for
// Problems every 15 seconds on every page, so the events are listed once
// a minute per cluster and identity, and only while a pod backs off. The
// API server reads them from etcd all the same (it keeps no watch cache
// for events by default); resourceVersion 0 lets one that keeps one use it.
func TestProblems_BackOffEventsAreListedOnceAMinute(t *testing.T) {
	t.Parallel()
	crash := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "crash", Namespace: "shop", UID: "crash-uid"},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "c"}}},
		Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{
			{Name: "c", RestartCount: 9, State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}}},
		}},
	}
	h, router := testAPIRouter(t, crash)
	cs := fakeClientset(t, h)
	var mu sync.Mutex
	var lists []metav1.ListOptions
	cs.PrependReactor("list", "events", func(a k8stesting.Action) (bool, runtime.Object, error) {
		mu.Lock()
		defer mu.Unlock()
		if la, ok := a.(k8stesting.ListActionImpl); ok {
			lists = append(lists, la.GetListOptions())
		}
		return false, nil, nil
	})

	for range 3 {
		requireStatus(t, apiGet(t, router, "/api/v1/problems"), http.StatusOK)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(lists) != 1 {
		t.Fatalf("three loads listed events %d times, want once: %+v", len(lists), lists)
	}
	if o := lists[0]; o.ResourceVersion != "0" || o.FieldSelector != "reason=BackOff" {
		t.Errorf("list options = %+v, want resourceVersion 0 and reason=BackOff", o)
	}
}

// A refused events list is kept as long as one that is answered. For a
// user who may not list events across the cluster, every all-namespaces
// Problems poll (each 15 seconds) asked for the cluster's events again, and
// then for each namespace's, refused there too.
func TestProblems_ARefusedEventsListIsKeptToo(t *testing.T) {
	t.Parallel()
	crash := func(namespace string) *corev1.Pod {
		return &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "crash", Namespace: namespace, UID: types.UID(namespace + "-crash")},
			Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "c"}}},
			Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{
				{Name: "c", RestartCount: 9, State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}}},
			}},
		}
	}
	h, router := testAPIRouter(t, crash("shop"), crash("lab"))
	var mu sync.Mutex
	lists := map[string]int{}
	fakeClientset(t, h).PrependReactor("list", "events", func(a k8stesting.Action) (bool, runtime.Object, error) {
		mu.Lock()
		defer mu.Unlock()
		ns := a.GetNamespace()
		lists[ns]++
		if ns == "" || ns == "lab" {
			return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "events"}, "", errors.New("no"))
		}
		return false, nil, nil
	})

	for range 3 {
		requireStatus(t, apiGet(t, router, "/api/v1/problems"), http.StatusOK)
	}
	mu.Lock()
	defer mu.Unlock()
	if want := map[string]int{"": 1, "lab": 1, "shop": 1}; !maps.Equal(lists, want) {
		t.Errorf("three loads listed events %v by namespace, want %v", lists, want)
	}
}

func TestProblems_NoBackOffEventsWhenNothingBacksOff(t *testing.T) {
	t.Parallel()
	ok := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "ok", Namespace: "shop"},
		Status: corev1.PodStatus{Phase: corev1.PodRunning, ContainerStatuses: []corev1.ContainerStatus{
			{Name: "c", Ready: true, State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}},
		}},
	}
	h, router := testAPIRouter(t, ok)
	listed := false
	fakeClientset(t, h).PrependReactor("list", "events", func(k8stesting.Action) (bool, runtime.Object, error) {
		listed = true
		return false, nil, nil
	})
	requireStatus(t, apiGet(t, router, "/api/v1/problems"), http.StatusOK)
	if listed {
		t.Error("events were listed though no pod backs off")
	}
}

// Clients put together by hand have no ID to keep a list under, so two of
// them for different clusters would share one: they list each time.
func TestEventLister_ClientsWithoutAnIDKeepNothing(t *testing.T) {
	t.Parallel()
	cs := fake.NewClientset()
	var lists atomic.Int32
	cs.PrependReactor("list", "events", func(k8stesting.Action) (bool, runtime.Object, error) {
		lists.Add(1)
		return false, nil, nil
	})
	list := eventLister(&k8s.Clients{Context: "by-hand", Clientset: cs})
	for range 2 {
		if _, err := list(context.Background(), "by-hand-ns", "BackOff"); err != nil {
			t.Fatal(err)
		}
	}
	if n := lists.Load(); n != 2 {
		t.Errorf("two asks listed events %d times, want twice", n)
	}
}
