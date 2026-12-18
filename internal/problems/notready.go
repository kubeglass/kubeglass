// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package problems

import (
	"context"
	"sync"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/kubeglass/kubeglass/internal/status"
)

// notReadyPodsTTL is how long NotReadyPods keeps a namespace's pods and
// ReplicaSets: a request reads them once, and a watch, which keeps its env
// for as long as it runs, at most this often.
const notReadyPodsTTL = 5 * time.Second

var (
	podsGVR        = schema.GroupVersionResource{Version: "v1", Resource: "pods"}
	replicaSetsGVR = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "replicasets"}
)

// notReadyReads holds NotReadyPods' lists of each namespace's ReplicaSets
// and pods, each for notReadyPodsTTL.
type notReadyReads struct {
	list Lister

	mu          sync.Mutex
	byNamespace map[string]*notReadyRead
}

type notReadyRead struct {
	at         time.Time
	done       chan struct{} // closed once the lists are in
	sets, pods []runtime.Object
	failed     bool
}

// get is namespace's lists as of now, listed again once they are older
// than notReadyPodsTTL. The lists of other namespaces past that are
// dropped, so a watch, which keeps its env for as long as it runs, doesn't
// hold every namespace it read. The lock isn't held while it lists: a slow
// list of one namespace keeps no other waiting.
func (r *notReadyReads) get(ctx context.Context, namespace string, now time.Time) *notReadyRead {
	r.mu.Lock()
	for ns, read := range r.byNamespace {
		if now.Sub(read.at) >= notReadyPodsTTL {
			delete(r.byNamespace, ns)
		}
	}
	if read, ok := r.byNamespace[namespace]; ok {
		r.mu.Unlock()
		<-read.done
		return read
	}
	read := &notReadyRead{at: now, done: make(chan struct{})}
	r.byNamespace[namespace] = read
	r.mu.Unlock()
	defer close(read.done)
	var err error
	if read.sets, err = r.list(ctx, replicaSetsGVR, namespace); err == nil {
		read.pods, err = r.list(ctx, podsGVR, namespace)
	}
	read.failed = err != nil
	return read
}

// NotReadyPods is status.Env's NotReadyPods from list: when the first and
// the last of a Deployment's pods that aren't ready stopped being ready
// (status.NotReadySince). Its pods are those of its ReplicaSets, as Collect
// takes them, so the lists and Problems time a shortfall alike. ok is false
// when none isn't ready, or list can't read them. With the Lister Collect
// uses, a user who may list pods only in some namespaces gets them there.
func NotReadyPods(ctx context.Context, list Lister) func(d *appsv1.Deployment) (oldest, newest time.Time, ok bool) {
	reads := &notReadyReads{list: list, byNamespace: map[string]*notReadyRead{}}
	return func(d *appsv1.Deployment) (time.Time, time.Time, bool) {
		var oldest, newest time.Time
		if d == nil || d.UID == "" {
			return oldest, newest, false
		}
		r := reads.get(ctx, d.Namespace, time.Now())
		if r.failed {
			return oldest, newest, false
		}
		owned := map[string]bool{}
		for _, obj := range r.sets {
			if m, err := meta.Accessor(obj); err == nil {
				if ref := controllerOf(m.GetOwnerReferences()); ref != nil && ref.UID == d.UID {
					owned[string(m.GetUID())] = true
				}
			}
		}
		for _, obj := range r.pods {
			m, err := meta.Accessor(obj)
			if err != nil {
				continue
			}
			if ref := controllerOf(m.GetOwnerReferences()); ref == nil || !owned[string(ref.UID)] {
				continue
			}
			at, notReady := status.NotReadySinceOf(obj)
			if !notReady {
				continue
			}
			if oldest.IsZero() || at.Before(oldest) {
				oldest = at
			}
			if newest.IsZero() || at.After(newest) {
				newest = at
			}
		}
		return oldest, newest, !oldest.IsZero()
	}
}
