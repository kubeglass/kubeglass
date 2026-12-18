// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rs/zerolog"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/changes"
	"github.com/kubeglass/kubeglass/internal/k8s"
)

// listOnlyIn makes the fake refuse lists of resource except in the
// namespaces given, as a RoleBinding to view in them does, and counts the
// lists asked for in any namespace.
func listOnlyIn(cs *fake.Clientset, resource string, namespaces ...string) *atomic.Int32 {
	calls := new(atomic.Int32)
	cs.PrependReactor("list", resource, func(a k8stesting.Action) (bool, runtime.Object, error) {
		calls.Add(1)
		if slices.Contains(namespaces, a.GetNamespace()) {
			return false, nil, nil
		}
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: resource}, "", fmt.Errorf("may not list %s in %q", resource, a.GetNamespace()))
	})
	cs.PrependWatchReactor(resource, func(a k8stesting.Action) (bool, watch.Interface, error) {
		if slices.Contains(namespaces, a.GetNamespace()) {
			return false, nil, nil
		}
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: resource}, "", fmt.Errorf("may not watch %s in %q", resource, a.GetNamespace()))
	})
	return calls
}

func tlEvent(namespace, name, pod, reason string, at time.Time) *corev1.Event {
	return &corev1.Event{
		ObjectMeta:     metav1.ObjectMeta{Name: name, Namespace: namespace},
		InvolvedObject: corev1.ObjectReference{Kind: "Pod", Namespace: namespace, Name: pod},
		Reason:         reason, Type: "Warning", Count: 1,
		Source:        corev1.EventSource{Component: "kubelet"},
		LastTimestamp: metav1.NewTime(at),
	}
}

func tlStoppedPod(namespace, name string, at time.Time) *corev1.Pod {
	p := stoppedPod(name, "app", "Error", 1, 3, at)
	p.Namespace = namespace
	return p
}

// tlCluster is two teams' namespaces, each with events and a container
// that stopped; team-a has a run of six like events.
func tlCluster(now time.Time) []runtime.Object {
	objs := []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "team-a"}},
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "team-b"}},
		tlEvent("team-a", "web-1.a", "web-1", "BackOff", now.Add(-2*time.Minute)),
		tlEvent("team-b", "pay-1.a", "pay-1", "FailedScheduling", now.Add(-time.Minute)),
		tlStoppedPod("team-a", "web-1", now.Add(-3*time.Minute)),
		tlStoppedPod("team-b", "pay-1", now.Add(-4*time.Minute)),
	}
	for i := range 6 {
		objs = append(objs, tlEvent("team-a", fmt.Sprintf("db-%d.a", i), fmt.Sprintf("db-%d", i), "Killing", now.Add(-10*time.Minute+time.Duration(i)*time.Second)))
	}
	return objs
}

func getTimeline(t *testing.T, h *TimelineHandler, clients *k8s.Clients, query string) TimelineResponse {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/timeline"+query, nil)
	req = req.WithContext(k8s.WithClients(req.Context(), clients))
	rec := httptest.NewRecorder()
	h.handleTimeline(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET %s: status %d: %s", query, rec.Code, rec.Body)
	}
	var body struct{ Data TimelineResponse }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body.Data
}

// What each entry is about, "events team-a/web-1 BackOff", newest first.
func entryNames(entries []TimelineEntry) []string {
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		s := string(e.Source) + " " + e.Resource.Namespace + "/" + e.Resource.Name + " " + e.Title
		if e.Group != nil {
			s += fmt.Sprintf(" ×%d", e.Group.Count)
		}
		out = append(out, s)
	}
	return out
}

func sourceOf(resp TimelineResponse, resource string) *TimelineSource {
	for i := range resp.Sources {
		if resp.Sources[i].Resource == resource {
			return &resp.Sources[i]
		}
	}
	return nil
}

// Credentials that may list events and pods only in team-a (a RoleBinding
// to view there) get team-a's events and containers that stopped on every
// namespace, merged with the changes, folded and sorted as a read across
// the cluster gives them, and the answer says where it read them.
func TestTimelineReadsTheNamespacesTheUserMayList(t *testing.T) {
	t.Parallel()
	now := time.Now()
	want := []string{
		"event team-a/web-1 BackOff",
		"pod-transition team-a/web-1 Container restarted",
		"event team-a/db-5 Killing ×6",
	}
	for _, cached := range []bool{true, false} {
		t.Run(map[bool]string{true: "cached", false: "listed"}[cached], func(t *testing.T) {
			t.Parallel()
			cs := fake.NewClientset(tlCluster(now)...)
			listOnlyIn(cs, "events", "team-a")
			listOnlyIn(cs, "pods", "team-a")
			km := k8s.NewTestKubeManager(cs, nil)
			if !cached {
				k8s.DisableListCacheForTest(km)
			}
			h := NewTimelineHandler(km, nil)
			clients := &k8s.Clients{Context: "tlns-limited-" + fmt.Sprint(cached), User: "local-user", Clientset: cs}

			// No namespace asked for: the ones the user can see.
			got := getTimeline(t, h, clients, "")
			if names := entryNames(got.Entries); !slices.Equal(names, want) {
				t.Errorf("entries = %q, want %q", names, want)
			}
			for _, resource := range []string{"events", "pods"} {
				src := sourceOf(got, resource)
				if src == nil || !src.ClusterDenied || !slices.Equal(src.Namespaces, []string{"team-a"}) || !slices.Equal(src.Denied, []string{"team-b"}) || src.Error != "" {
					t.Errorf("%s: %+v, want read in team-a, denied in team-b, after the cluster refused", resource, src)
				}
			}

			// The allowed namespaces from settings, asked for.
			got = getTimeline(t, h, clients, "?namespaces=team-b,team-a")
			if names := entryNames(got.Entries); !slices.Equal(names, want) {
				t.Errorf("asked: entries = %q, want %q", names, want)
			}
			if src := sourceOf(got, "events"); src == nil || src.ClusterDenied || !slices.Equal(src.Namespaces, []string{"team-a"}) || !slices.Equal(src.Denied, []string{"team-b"}) {
				t.Errorf("asked: events %+v, want read in team-a and denied in team-b", src)
			}

			// One namespace the user may not list in.
			got = getTimeline(t, h, clients, "?namespace=team-b")
			if len(got.Entries) != 0 {
				t.Errorf("team-b: entries = %q, want none", entryNames(got.Entries))
			}
			for _, resource := range []string{"events", "pods"} {
				if src := sourceOf(got, resource); src == nil || len(src.Namespaces) != 0 || !slices.Equal(src.Denied, []string{"team-b"}) {
					t.Errorf("team-b: %s %+v, want denied there", resource, src)
				}
			}

			// One the user may list in says nothing.
			if got = getTimeline(t, h, clients, "?namespace=team-a"); len(got.Sources) != 0 || len(got.Entries) != 3 {
				t.Errorf("team-a: sources %+v, entries %q", got.Sources, entryNames(got.Entries))
			}
		})
	}
}

// Read one namespace at a time, the entries are the ones a read across
// the cluster gives: the same order, the same folded runs, and the limit
// and total counted over every namespace.
func TestTimelineReadNamespaceByNamespaceMatchesAClusterRead(t *testing.T) {
	t.Parallel()
	now := time.Now()
	objs := tlCluster(now)
	for i := range 40 {
		ns := []string{"team-a", "team-b"}[i%2]
		objs = append(objs, tlEvent(ns, fmt.Sprintf("x-%02d.a", i), fmt.Sprintf("x-%02d", i), fmt.Sprintf("Reason%d", i%3), now.Add(-20*time.Minute-time.Duration(i)*time.Second)))
	}
	whole := fake.NewClientset(objs...)
	limited := fake.NewClientset(objs...)
	listOnlyIn(limited, "events", "team-a", "team-b")
	listOnlyIn(limited, "pods", "team-a", "team-b")

	read := func(cs *fake.Clientset, name, query string) TimelineResponse {
		km := k8s.NewTestKubeManager(cs, nil)
		k8s.DisableListCacheForTest(km)
		return getTimeline(t, NewTimelineHandler(km, nil), &k8s.Clients{Context: name, User: "local-user", Clientset: cs}, query)
	}
	a := read(whole, "tlns-whole", "?limit=30")
	b := read(limited, "tlns-by-namespace", "?limit=30")
	if len(a.Entries) != 30 || a.Total != b.Total || a.Total <= 30 {
		t.Fatalf("entries %d of %d across the cluster, %d of %d one namespace at a time", len(a.Entries), a.Total, len(b.Entries), b.Total)
	}
	if an, bn := entryNames(a.Entries), entryNames(b.Entries); !slices.Equal(an, bn) {
		t.Errorf("one namespace at a time:\n%q\nacross the cluster:\n%q", bn, an)
	}
	if len(a.Sources) != 0 {
		t.Errorf("across the cluster: sources %+v, want none", a.Sources)
	}
	if src := sourceOf(b, "events"); src == nil || !slices.Equal(src.Namespaces, []string{"team-a", "team-b"}) || len(src.Denied) != 0 {
		t.Errorf("events %+v, want read in both namespaces", src)
	}
}

// The page asks every 15 seconds, so of many namespaces, asked for or
// found, the timeline reads the first 25 and counts the rest; of those
// found, the kubeconfig context's comes first.
func TestTimelineBoundsTheNamespacesItReads(t *testing.T) {
	t.Parallel()
	now := time.Now()
	var objs []runtime.Object
	var all []string
	for i := range 40 {
		ns := fmt.Sprintf("ns-%02d", i)
		all = append(all, ns)
		objs = append(objs, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: ns}}, tlEvent(ns, "e", "p", "BackOff", now.Add(-time.Minute)))
	}
	cs := fake.NewClientset(objs...)
	eventLists := listOnlyIn(cs, "events", all...)
	podLists := listOnlyIn(cs, "pods", all...)
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.DisableListCacheForTest(km)
	h := NewTimelineHandler(km, nil)
	clients := &k8s.Clients{Context: "tlns-many", User: "local-user", Clientset: cs}

	for _, query := range []string{"?namespaces=" + strings.Join(all, ","), ""} {
		eventLists.Store(0)
		podLists.Store(0)
		got := getTimeline(t, h, clients, query)
		src := sourceOf(got, "events")
		if src == nil || len(src.Namespaces) != timelineMaxNamespaces || src.LeftOut != 40-timelineMaxNamespaces || src.Namespaces[0] != "ns-00" || src.ClusterDenied != (query == "") {
			t.Fatalf("%q: events %+v, want the first %d of 40 read", query, src, timelineMaxNamespaces)
		}
		// Without namespaces asked for, the list across the cluster is tried first.
		lists := int32(timelineMaxNamespaces)
		if query == "" {
			lists++
		}
		if n := eventLists.Load(); n != lists {
			t.Errorf("%q: listed events %d times, want %d", query, n, lists)
		}
		if n := podLists.Load(); n != lists {
			t.Errorf("%q: listed pods %d times, want %d", query, n, lists)
		}
		if len(got.Entries) != timelineMaxNamespaces {
			t.Errorf("%q: %d entries, want one from each namespace read", query, len(got.Entries))
		}
	}

	names := timelineNamespaces(t.Context(), cs, "ns-39")
	if len(names) != 40 || names[0] != "ns-39" || names[1] != "ns-00" {
		t.Errorf("namespaces found = %v, want ns-39 first, then by name", names)
	}
	forbidNamespaces(cs)
	if names := timelineNamespaces(t.Context(), cs, "ns-39"); !slices.Equal(names, []string{"ns-39"}) {
		t.Errorf("without listing namespaces: %v, want the context's", names)
	}
}

// Without the right to list across the cluster or to list namespaces, and
// no context namespace, there is nowhere to read: the answer says so, and
// the changes still come.
func TestTimelineSaysWhenItFindsNoNamespaceToRead(t *testing.T) {
	t.Parallel()
	now := time.Now()
	cs := fake.NewClientset(tlCluster(now)...)
	listOnlyIn(cs, "events")
	listOnlyIn(cs, "pods")
	forbidNamespaces(cs)
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.DisableListCacheForTest(km)

	const cluster = "tlns-nowhere"
	noClient := func(string) (dynamic.Interface, error) { return nil, context.Canceled }
	mgr := changes.NewManager(t.Context(), noClient, nil, zerolog.Nop())
	mgr.Use(cluster).Add(changes.Change{Time: now.Add(-time.Minute), Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "team-a", Name: "web"})

	got := getTimeline(t, NewTimelineHandler(km, mgr), &k8s.Clients{Context: cluster, User: "local-user", Clientset: cs}, "")
	if names := entryNames(got.Entries); !slices.Equal(names, []string{"change team-a/web updated"}) {
		t.Errorf("entries = %q, want the change", names)
	}
	for _, resource := range []string{"events", "pods"} {
		if src := sourceOf(got, resource); src == nil || !src.ClusterDenied || len(src.Namespaces)+len(src.Denied) != 0 {
			t.Errorf("%s: %+v, want refused across the cluster with no namespace found", resource, src)
		}
	}
}

// A source the API server fails for says why, in every mode, rather than
// leaving the timeline to read as if nothing happened.
func TestTimelineSaysWhichSourceFailed(t *testing.T) {
	t.Parallel()
	now := time.Now()
	cs := fake.NewClientset(tlCluster(now)...)
	cs.PrependReactor("list", "events", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewInternalError(fmt.Errorf("etcdserver: request timed out"))
	})
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.DisableListCacheForTest(km)
	h := NewTimelineHandler(km, nil)
	clients := &k8s.Clients{Context: "tlns-failing", User: "local-user", Clientset: cs}

	for _, query := range []string{"", "?namespace=team-a", "?namespaces=team-a,team-b"} {
		got := getTimeline(t, h, clients, query)
		src := sourceOf(got, "events")
		if src == nil || src.Error == "" || len(src.Namespaces) != 0 || len(src.Denied) != 0 {
			t.Errorf("%q: events %+v, want the error", query, src)
		}
		if pods := sourceOf(got, "pods"); query != "?namespaces=team-a,team-b" && pods != nil {
			t.Errorf("%q: pods %+v, want nothing to say", query, pods)
		}
		if len(got.Entries) == 0 || got.Entries[0].Source != TimelineSourcePodTransition {
			t.Errorf("%q: entries = %q, want the containers that stopped", query, entryNames(got.Entries))
		}
	}
}

// Asked for the allowed namespaces, the changes are theirs too.
func TestTimelineChangesInTheNamespacesAskedFor(t *testing.T) {
	t.Parallel()
	const cluster = "tlns-changes"
	noClient := func(string) (dynamic.Interface, error) { return nil, context.Canceled }
	mgr := changes.NewManager(t.Context(), noClient, nil, zerolog.Nop())
	log := mgr.Use(cluster)
	now := time.Now()
	for i, ns := range []string{"team-a", "team-b", "team-c"} {
		log.Add(changes.Change{Time: now.Add(-time.Duration(i+1) * time.Minute), Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: ns, Name: "web"})
	}
	cs := fake.NewClientset()
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.DisableListCacheForTest(km)
	h := NewTimelineHandler(km, mgr)
	clients := &k8s.Clients{Context: cluster, User: "local-user", Clientset: cs}

	if names := entryNames(getTimeline(t, h, clients, "?namespaces=team-c,team-a").Entries); !slices.Equal(names, []string{"change team-a/web updated", "change team-c/web updated"}) {
		t.Errorf("entries = %q, want team-a's and team-c's", names)
	}
	if got := getTimeline(t, h, clients, ""); len(got.Entries) != 3 {
		t.Errorf("every namespace: entries = %q", entryNames(got.Entries))
	}

	// What the cluster's records say is about the namespace picked, and
	// for the allowed namespaces, as on every namespace, about the cluster.
	log.SetHistory(changes.HistoryDone, nil, []changes.Partly{{Resource: "replicasets", Namespaces: []string{"team-a"}}})
	if hist := getTimeline(t, h, clients, "?namespace=team-c").ChangesHistory; hist == nil || !slices.Equal(hist.Unread, []string{"replicasets"}) {
		t.Errorf("history in team-c: %+v", hist)
	}
	for _, query := range []string{"?namespaces=team-c", "?namespaces=team-a,team-c", "?namespace=all&namespaces=team-c"} {
		if hist := getTimeline(t, h, clients, query).ChangesHistory; hist == nil || len(hist.Unread) != 0 || len(hist.PartlyRead) != 1 {
			t.Errorf("%s: history %+v, want the cluster's", query, hist)
		}
	}
}
