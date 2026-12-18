// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"sync"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"

	"github.com/kubeglass/kubeglass/internal/status"
	"github.com/kubeglass/kubeglass/internal/util"
)

// timedSummaries holds the watched objects whose summary changes with time
// alone (status.ChangesAt), as a Deployment short of replicas turns
// Unavailable when its progress deadline passes, to send each again then:
// nothing in the object changes, so no event comes for it. Summing an
// object up again may list its pods from the API server, so it is done on
// a goroutine of its own (rechecks), and the sender only records what it
// found (apply). A nil *timedSummaries holds nothing.
type timedSummaries struct {
	env status.Env

	mu   sync.Mutex
	due  map[string]timedSummary // by eventKey
	seen uint64                  // counts notes, to tell an object's entries apart
}

type timedSummary struct {
	evt      WatchEvent
	at       time.Time
	seq      uint64
	checking bool // a recheck of it is under way
}

// timedRecheck is what rechecking an object found: evt carries its new
// summary and when that changes next. seq is the entry it was found for.
type timedRecheck struct {
	key string
	seq uint64
	evt WatchEvent
}

// newTimedSummaries is the timedSummaries of a watch of cfg whose
// summaries take env; nil for a type whose summaries don't change with
// time alone.
func newTimedSummaries(cfg WatchConfig, env status.Env) *timedSummaries {
	if !isDeployments(cfg.GVR) {
		return nil
	}
	return &timedSummaries{env: env, due: map[string]timedSummary{}}
}

// eventKey names the object of evt.
func eventKey(evt WatchEvent) string {
	return evt.Group + "/" + evt.Resource + "/" + evt.Namespace + "/" + evt.Name
}

// changesAt is when obj's summary in timed's env changes with time, for
// the event that carries it; the zero time with no timed.
func (ts *timedSummaries) changesAt(obj runtime.Object, now time.Time) time.Time {
	if ts == nil {
		return time.Time{}
	}
	return status.ChangesAt(obj, now, ts.env)
}

// note keeps evt's object when its summary changes at some time
// (evt.changesAt, set where its summary was), and forgets it otherwise,
// or when it is gone.
func (ts *timedSummaries) note(evt WatchEvent) {
	if ts == nil {
		return
	}
	ts.mu.Lock()
	defer ts.mu.Unlock()
	if evt.EventType == string(watch.Deleted) || evt.changesAt.IsZero() {
		delete(ts.due, eventKey(evt))
		return
	}
	ts.seen++
	ts.due[eventKey(evt)] = timedSummary{evt: evt, at: evt.changesAt, seq: ts.seen}
}

// turnedLately is, as MODIFIED events, the objects of a list the browser
// has whose summary turned with time alone within their last progress
// deadline (status.TurnedAt), to send when the watch resumes from that
// list: the list may be from before they turned, and nothing is left to
// change for them, so nothing else would tell the browser. Sending one the
// browser has right already only repeats it.
func (ts *timedSummaries) turnedLately(cfg WatchConfig, objs []runtime.Object, now time.Time) []WatchEvent {
	if ts == nil {
		return nil
	}
	var out []WatchEvent
	for _, obj := range objs {
		at := status.TurnedAt(obj, now, ts.env)
		if at.IsZero() || now.Sub(at) > status.ProgressDeadlineOf(obj) {
			continue
		}
		m, err := meta.Accessor(obj)
		if err != nil {
			continue
		}
		out = append(out, WatchEvent{
			EventType: string(watch.Modified), Resource: cfg.GVR.Resource, Group: cfg.GVR.Group, Version: cfg.GVR.Version,
			Namespace: m.GetNamespace(), Name: m.GetName(), ResourceVersion: m.GetResourceVersion(), Object: withKind(obj),
			Summary: status.OfIn(obj, now, ts.env),
		})
	}
	return out
}

// readsAtOnce is how many namespaces' pods and ReplicaSets prefetchPods
// reads at a time, as the per-namespace lists elsewhere go.
const readsAtOnce = 8

// prefetchPods has env read the pods and ReplicaSets of each namespace
// with a Deployment short of replicas among objs, readsAtOnce namespaces at
// a time, before a snapshot sums them up: one namespace after another, a
// slow API server held the snapshot back by its lists' time for each.
// NotReadyPods keeps what it reads as it would (once per notReadyPodsTTL,
// its lock not held during a list), so the summaries find it read.
func prefetchPods(env status.Env, objs []runtime.Object) {
	if env.NotReadyPods == nil {
		return
	}
	byNamespace := map[string]*appsv1.Deployment{}
	for _, obj := range objs {
		if !status.ShortOfReplicas(obj) {
			continue
		}
		if d := status.AsDeployment(obj); d != nil && byNamespace[d.Namespace] == nil {
			byNamespace[d.Namespace] = d
		}
	}
	if len(byNamespace) < 2 {
		return
	}
	slots := make(chan struct{}, readsAtOnce)
	var wg sync.WaitGroup
	for _, d := range byNamespace {
		slots <- struct{}{}
		wg.Add(1)
		util.SafeGoNamed("watch-prefetch-pods", func() {
			defer wg.Done()
			defer func() { <-slots }()
			env.NotReadyPods(d)
		})
	}
	wg.Wait()
}

// clear forgets every object, for a snapshot to take their place.
func (ts *timedSummaries) clear() {
	if ts == nil {
		return
	}
	ts.mu.Lock()
	defer ts.mu.Unlock()
	clear(ts.due)
}

// recheck sums up again the objects whose time has come, outside the lock.
func (ts *timedSummaries) recheck(now time.Time) []timedRecheck {
	ts.mu.Lock()
	var out []timedRecheck
	for key, t := range ts.due {
		if t.checking || now.Before(t.at) {
			continue
		}
		t.checking = true
		ts.due[key] = t
		out = append(out, timedRecheck{key: key, seq: t.seq, evt: t.evt})
	}
	ts.mu.Unlock()
	for i := range out {
		obj, _ := out[i].evt.Object.(runtime.Object)
		out[i].evt.Summary = status.OfIn(obj, now, ts.env)
		out[i].evt.changesAt = status.ChangesAt(obj, now, ts.env)
		if !out[i].evt.changesAt.After(now) {
			out[i].evt.changesAt = time.Time{}
		}
	}
	return out
}

// apply records what a recheck found, unless an event has replaced the
// object since, and returns the MODIFIED event to send when its summary
// changed.
func (ts *timedSummaries) apply(r timedRecheck) (WatchEvent, bool) {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	cur, ok := ts.due[r.key]
	if !ok || cur.seq != r.seq {
		return WatchEvent{}, false
	}
	changed := r.evt.Summary != cur.evt.Summary
	if r.evt.changesAt.IsZero() {
		delete(ts.due, r.key)
	} else {
		ts.due[r.key] = timedSummary{evt: r.evt, at: r.evt.changesAt, seq: cur.seq}
	}
	if !changed {
		return WatchEvent{}, false
	}
	r.evt.EventType = string(watch.Modified)
	return r.evt, true
}

// unmark lets the objects of rs be rechecked again, when what was found
// for them went nowhere.
func (ts *timedSummaries) unmark(rs []timedRecheck) {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	for _, r := range rs {
		if cur, ok := ts.due[r.key]; ok && cur.seq == r.seq {
			cur.checking = false
			ts.due[r.key] = cur
		}
	}
}

// rechecks rechecks the objects whose time has come, every every, until
// ctx ends, and hands what it finds to the sender, which applies it: the
// lists a recheck may make don't hold back the sender's other batches. A
// nil channel with no timed.
func (ts *timedSummaries) rechecks(ctx context.Context, every time.Duration) <-chan []timedRecheck {
	if ts == nil {
		return nil
	}
	out := make(chan []timedRecheck)
	util.SafeGoNamed("watch-rechecks", func() {
		tick := time.NewTicker(every)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-tick.C:
				rs := ts.recheck(now)
				if len(rs) == 0 {
					continue
				}
				select {
				case out <- rs:
				case <-ctx.Done():
					ts.unmark(rs)
					return
				}
			}
		}
	})
	return out
}
