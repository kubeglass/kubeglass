// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package problems

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// NotReadyPods lists a namespace once per notReadyPodsTTL, and drops the
// lists of other namespaces past it: a watch keeps its env for as long as
// it runs, and held the lists of every namespace it ever read.
func TestNotReadyReads_DropListsPastTheirTime(t *testing.T) {
	t.Parallel()
	var lists atomic.Int32
	r := &notReadyReads{
		list: func(context.Context, schema.GroupVersionResource, string) ([]runtime.Object, error) {
			lists.Add(1)
			return nil, nil
		},
		byNamespace: map[string]*notReadyRead{},
	}
	ctx := context.Background()
	start := time.Now()
	r.get(ctx, "a", start)
	r.get(ctx, "a", start.Add(time.Second))
	if n := lists.Load(); n != 2 {
		t.Errorf("a read twice within its time: %d lists, want its ReplicaSets and pods once", n)
	}
	r.get(ctx, "b", start.Add(notReadyPodsTTL))
	if _, kept := r.byNamespace["a"]; kept || len(r.byNamespace) != 1 {
		t.Errorf("past a's time: namespaces held %v, want b alone", len(r.byNamespace))
	}
	r.get(ctx, "b", start.Add(2*notReadyPodsTTL))
	if n := lists.Load(); n != 6 {
		t.Errorf("b read again past its time: %d lists in all, want 6", n)
	}
}

// A slow list of one namespace keeps no other namespace waiting, and a
// second caller of the slow namespace waits for the first's list and
// shares it.
func TestNotReadyReads_ASlowNamespaceKeepsNoOtherWaiting(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	var lists atomic.Int32
	r := &notReadyReads{
		list: func(_ context.Context, _ schema.GroupVersionResource, ns string) ([]runtime.Object, error) {
			lists.Add(1)
			if ns == "slow" {
				<-release
			}
			return nil, nil
		},
		byNamespace: map[string]*notReadyRead{},
	}
	ctx := context.Background()
	first := make(chan struct{})
	go func() { r.get(ctx, "slow", time.Now()); close(first) }()
	time.Sleep(50 * time.Millisecond) // the first read of slow is listing
	second := make(chan struct{})
	go func() { r.get(ctx, "slow", time.Now()); close(second) }()
	fast := make(chan struct{})
	go func() { r.get(ctx, "fast", time.Now()); close(fast) }()

	select {
	case <-fast:
	case <-time.After(time.Second):
		close(release)
		t.Fatal("the read of fast waited for slow's list")
	}
	select {
	case <-second:
		t.Error("the second read of slow didn't wait for the first's list")
	case <-time.After(100 * time.Millisecond):
	}
	close(release)
	<-first
	<-second
	if n := lists.Load(); n != 4 {
		t.Errorf("%d lists, want 4: the ReplicaSets and pods of slow and of fast, once each", n)
	}
}
