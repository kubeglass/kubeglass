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
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/rs/zerolog"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/changes"
	"github.com/kubeglass/kubeglass/internal/k8s"
)

func changeEntry(at time.Time, action, kind, namespace, name, manager string) TimelineEntry {
	return TimelineEntry{
		Timestamp: at, Source: TimelineSourceChange, Severity: "info", Title: action, Count: 1,
		Resource: &TimelineResource{Kind: kind, Namespace: namespace, Name: name},
		Change:   &changes.Change{Time: at, Action: action, Kind: kind, Namespace: namespace, Name: name, Manager: manager},
	}
}

func eventEntry(at time.Time, reason, kind, namespace, name, actor string) TimelineEntry {
	return TimelineEntry{
		Timestamp: at, Source: TimelineSourceEvent, Severity: "info", Title: reason, Count: 1, Actor: actor,
		Resource: &TimelineResource{Kind: kind, Namespace: namespace, Name: name},
	}
}

func TestFoldRunsFoldsABulkDeleteIntoOneEntry(t *testing.T) {
	t.Parallel()
	now := time.Now()
	var entries []TimelineEntry
	entries = append(entries, changeEntry(now, "updated", "Deployment", "shop", "api", "kubectl-edit"))
	for i := range 300 {
		at := now.Add(-time.Duration(i+1) * 10 * time.Millisecond)
		entries = append(entries, changeEntry(at, "deleted", "ConfigMap", "shop", fmt.Sprintf("cm-%03d", 299-i), ""))
		// Events in between don't break the run.
		if i%100 == 0 {
			entries = append(entries, eventEntry(at, "Killing", "Pod", "shop", fmt.Sprintf("web-%d", i), "kubelet"))
		}
	}
	entries = append(entries, changeEntry(now.Add(-time.Hour), "deleted", "ConfigMap", "shop", "older", ""))

	got := foldRuns(entries)
	if len(got) != 1+1+3+1 {
		t.Fatalf("got %d entries, want the update, one folded delete, three events and the older delete", len(got))
	}
	if got[0].Group != nil || got[0].Change.Name != "api" {
		t.Errorf("first = %+v, want the update on its own", got[0])
	}
	g := got[1].Group
	if g == nil || g.Count != 300 || len(g.Names) != 300 || g.Names[0] != "cm-299" || g.Names[299] != "cm-000" {
		t.Fatalf("folded = %+v, want 300 ConfigMaps newest first", got[1])
	}
	if got[1].Change.Name != "cm-299" || !g.Since.Equal(now.Add(-3000*time.Millisecond)) {
		t.Errorf("folded entry is %s since %s, want the newest one and the oldest's time", got[1].Change.Name, g.Since)
	}
	for _, e := range got[2:5] {
		if e.Source != TimelineSourceEvent || e.Group != nil {
			t.Errorf("entry %+v, want the three events as they were", e)
		}
	}
	if last := got[len(got)-1]; last.Group != nil || last.Change.Name != "older" {
		t.Errorf("last = %+v, want the delete an hour earlier on its own", last)
	}
}

func TestFoldRunsKeepsShortAndMixedRuns(t *testing.T) {
	t.Parallel()
	now := time.Now()
	at := func(i int) time.Time { return now.Add(-time.Duration(i) * time.Second) }
	entries := []TimelineEntry{
		// Four in a row stay as they are.
		changeEntry(at(0), "deleted", "ConfigMap", "shop", "a", ""),
		changeEntry(at(1), "deleted", "ConfigMap", "shop", "b", ""),
		changeEntry(at(2), "deleted", "ConfigMap", "shop", "c", ""),
		changeEntry(at(3), "deleted", "ConfigMap", "shop", "d", ""),
		// Another namespace, kind, action or manager is another run.
		changeEntry(at(4), "deleted", "ConfigMap", "web", "e", ""),
		changeEntry(at(5), "deleted", "Secret", "web", "f", ""),
		changeEntry(at(6), "created", "Secret", "web", "g", ""),
		changeEntry(at(7), "created", "Secret", "web", "h", "helm"),
	}
	if got := foldRuns(entries); len(got) != len(entries) || slices.ContainsFunc(got, func(e TimelineEntry) bool { return e.Group != nil }) {
		t.Errorf("got %+v, want nothing folded", got)
	}

	// Entries more than a minute apart aren't a run.
	var spread []TimelineEntry
	for i := range 6 {
		spread = append(spread, changeEntry(now.Add(-time.Duration(i)*2*time.Minute), "updated", "Deployment", "shop", "api", "argocd"))
	}
	if got := foldRuns(spread); len(got) != 6 {
		t.Errorf("got %d entries, want six changes two minutes apart kept apart", len(got))
	}
}

func TestFoldRunsFoldsRepeatsAndEvents(t *testing.T) {
	t.Parallel()
	now := time.Now()
	var entries []TimelineEntry
	// A controller that keeps changing one Deployment.
	for i := range 8 {
		entries = append(entries, changeEntry(now.Add(-time.Duration(i)*20*time.Second), "updated", "Deployment", "shop", "api", "fighting-controller"))
	}
	// The kubelet stopping the pods of a deleted namespace.
	for i := range 6 {
		entries = append(entries, eventEntry(now.Add(-time.Duration(i)*time.Second), "Killing", "Pod", "old", fmt.Sprintf("web-%d", i), "kubelet"))
	}
	slices.SortStableFunc(entries, func(a, b TimelineEntry) int { return b.Timestamp.Compare(a.Timestamp) })

	got := foldRuns(entries)
	if len(got) != 2 {
		t.Fatalf("got %d entries, want the repeats and the events folded: %+v", len(got), got)
	}
	for _, e := range got {
		switch e.Source {
		case TimelineSourceChange:
			if e.Group.Count != 8 || !slices.Equal(e.Group.Names, []string{"api"}) {
				t.Errorf("repeats = %+v, want eight changes to one object", e.Group)
			}
		case TimelineSourceEvent:
			if e.Group.Count != 6 || len(e.Group.Names) != 6 || e.Group.Names[0] != "web-0" {
				t.Errorf("events = %+v, want six pods", e.Group)
			}
		}
	}
}

// A bulk delete folds into one row before the limit, so the rest of what
// happened still shows.
func TestTimelineFoldsABulkDeleteBeforeTheLimit(t *testing.T) {
	t.Parallel()
	const cluster = "timeline-runs-cluster"
	noClient := func(string) (dynamic.Interface, error) { return nil, context.Canceled }
	mgr := changes.NewManager(t.Context(), noClient, nil, zerolog.Nop())
	log := mgr.Use(cluster)
	now := time.Now()
	log.Add(changes.Change{Time: now.Add(-10 * time.Minute), Action: "updated", Group: "apps", Resource: "deployments", Kind: "Deployment", Namespace: "shop", Name: "api", Manager: "kubectl-set"})
	for i := range 3000 {
		log.Add(changes.Change{Time: now.Add(-5*time.Minute + time.Duration(i)*time.Millisecond), Action: "deleted", Resource: "configmaps", Kind: "ConfigMap", Namespace: "shop", Name: fmt.Sprintf("cm-%04d", i)})
	}
	cs := fake.NewClientset(&corev1.Event{
		ObjectMeta:     metav1.ObjectMeta{Name: "web.1", Namespace: "shop"},
		InvolvedObject: corev1.ObjectReference{Kind: "Pod", Namespace: "shop", Name: "web-1", FieldPath: "spec.containers{web}"},
		Reason:         "BackOff", Message: "Back-off restarting failed container", Type: "Warning", Count: 235,
		Source:        corev1.EventSource{Component: "kubelet"},
		LastTimestamp: metav1.NewTime(now.Add(-time.Minute)),
	})
	h := NewTimelineHandler(k8s.NewTestKubeManager(cs, nil), mgr)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/timeline?limit=1000", nil)
	req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: cluster, Clientset: cs}))
	rec := httptest.NewRecorder()
	h.handleTimeline(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	var body struct{ Data TimelineResponse }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	got := body.Data.Entries
	if len(got) != 3 || body.Data.Total != 3 {
		t.Fatalf("got %d entries (total %d), want the event, the folded delete and the update", len(got), body.Data.Total)
	}
	if e := got[0]; e.Source != TimelineSourceEvent || e.Actor != "kubelet" || e.Container != "web" || e.Count != 235 {
		t.Errorf("event = %+v, want BackOff from the kubelet about container web", e)
	}
	if g := got[1].Group; g == nil || g.Count != 3000 || len(g.Names) != 3000 || g.Names[0] != "cm-2999" {
		t.Errorf("folded = %+v, want all 3,000 ConfigMaps", got[1].Group)
	}
	if got[2].Change == nil || got[2].Change.Name != "api" {
		t.Errorf("last = %+v, want the update before the delete", got[2])
	}
}

func TestEventActorAndContainer(t *testing.T) {
	t.Parallel()
	if got := eventActor(&corev1.Event{Source: corev1.EventSource{Component: "default-scheduler"}, ReportingController: "x"}); got != "default-scheduler" {
		t.Errorf("actor = %q", got)
	}
	if got := eventActor(&corev1.Event{ReportingController: "karpenter"}); got != "karpenter" {
		t.Errorf("actor from the reporting controller = %q", got)
	}
	for path, want := range map[string]string{
		"spec.containers{web}":        "web",
		"spec.initContainers{init}":   "init",
		"spec.ephemeralContainers{d}": "d",
		"spec.containers{web":         "",
		"":                            "",
		"metadata.name":               "",
	} {
		if got := fieldPathContainer(path); got != want {
			t.Errorf("fieldPathContainer(%q) = %q, want %q", path, got, want)
		}
	}
}

// pageByName makes the fake answer lists as the API server does: in name
// order, limit at a time, with a continue token for the rest.
func pageByName(cs *fake.Clientset, resource, kind string) *int {
	calls := new(int)
	cs.PrependReactor("list", resource, func(a k8stesting.Action) (bool, runtime.Object, error) {
		opts := a.(k8stesting.ListActionImpl).GetListOptions()
		*calls++
		obj, err := cs.Tracker().List(a.GetResource(), a.GetResource().GroupVersion().WithKind(kind), a.GetNamespace())
		if err != nil {
			return true, nil, err
		}
		start, _ := strconv.Atoi(opts.Continue)
		page := func(n int) (int, string) {
			end := n
			if opts.Limit > 0 && int64(end-start) > opts.Limit {
				end = start + int(opts.Limit)
			}
			next := ""
			if end < n {
				next = strconv.Itoa(end)
			}
			return end, next
		}
		switch l := obj.(type) {
		case *corev1.EventList:
			slices.SortFunc(l.Items, func(a, b corev1.Event) int { return strings.Compare(a.Name, b.Name) })
			end, next := page(len(l.Items))
			l.Items, l.Continue = l.Items[start:end], next
		case *corev1.PodList:
			slices.SortFunc(l.Items, func(a, b corev1.Pod) int { return strings.Compare(a.Name, b.Name) })
			end, next := page(len(l.Items))
			l.Items, l.Continue = l.Items[start:end], next
		}
		return true, obj, nil
	})
	return calls
}

// On a busy cluster the newest event or stopped container is often past
// the API server's first page, which is in name order: the timeline reads
// them all, from the cache or page by page.
func TestTimelineHasTheNewestEventsOfABusyCluster(t *testing.T) {
	t.Parallel()
	for _, cached := range []bool{true, false} {
		t.Run(map[bool]string{true: "cached", false: "paged"}[cached], func(t *testing.T) {
			t.Parallel()
			now := time.Now()
			var objs []runtime.Object
			for i := range 1200 {
				objs = append(objs, &corev1.Event{
					ObjectMeta:     metav1.ObjectMeta{Name: fmt.Sprintf("a-%04d", i), Namespace: "shop"},
					InvolvedObject: corev1.ObjectReference{Kind: "Pod", Namespace: "shop", Name: fmt.Sprintf("old-%d", i)},
					Reason:         "Pulled", Type: "Normal", Count: 1,
					LastTimestamp: metav1.NewTime(now.Add(-30*time.Minute - time.Duration(i)*time.Second)),
				})
			}
			objs = append(objs, &corev1.Event{
				ObjectMeta:     metav1.ObjectMeta{Name: "zz-newest", Namespace: "shop"},
				InvolvedObject: corev1.ObjectReference{Kind: "Pod", Namespace: "shop", Name: "web-1"},
				Reason:         "BackOff", Type: "Warning", Count: 3,
				LastTimestamp: metav1.NewTime(now.Add(-time.Minute)),
			})
			for i := range 700 {
				objs = append(objs, &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("p-%04d", i), Namespace: "shop"}})
			}
			objs = append(objs, &corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{Name: "zz-stopped", Namespace: "shop"},
				Status: corev1.PodStatus{ContainerStatuses: []corev1.ContainerStatus{{
					Name: "app", RestartCount: 2,
					LastTerminationState: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: 137, Reason: "OOMKilled", FinishedAt: metav1.NewTime(now.Add(-2 * time.Minute))}},
				}}},
			})
			cs := fake.NewClientset(objs...)
			eventLists := pageByName(cs, "events", "Event")
			podLists := pageByName(cs, "pods", "Pod")
			km := k8s.NewTestKubeManager(cs, nil)
			if !cached {
				k8s.DisableListCacheForTest(km)
			}
			h := NewTimelineHandler(km, nil)
			req := httptest.NewRequest(http.MethodGet, "/api/v1/timeline?limit=10", nil)
			req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: "busy-" + strconv.FormatBool(cached), User: "local-user", Clientset: cs}))
			rec := httptest.NewRecorder()
			h.handleTimeline(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("status %d: %s", rec.Code, rec.Body)
			}
			var body struct{ Data TimelineResponse }
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			got := body.Data.Entries
			if len(got) < 2 || got[0].Title != "BackOff" || got[1].Title != "OOMKilled" || got[1].Resource.Name != "zz-stopped" {
				t.Fatalf("first entries = %+v, want the newest event and then the container that stopped", got[:min(2, len(got))])
			}
			if !cached && (*eventLists < 3 || *podLists < 2) {
				t.Errorf("listed events %d times and pods %d times, want every page", *eventLists, *podLists)
			}
		})
	}
}
