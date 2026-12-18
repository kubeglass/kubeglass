// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//
// One chronological timeline of what happened in a cluster: the changes
// people and tools made (internal/changes), Kubernetes events, and the
// times containers stopped. What is broken right now is /problems.
//

import (
	"context"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	"golang.org/x/sync/errgroup"

	"github.com/kubeglass/kubeglass/internal/changes"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/util"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
)

const (
	// timelineDefaultLimit is the default max number of timeline entries.
	timelineDefaultLimit = 200

	// timelineMaxLimit caps the maximum number of entries a client can request.
	timelineMaxLimit = 1000

	// timelineDefaultWindow is the default lookback period.
	timelineDefaultWindow = 1 * time.Hour

	// timelineMaxWindow caps the lookback at a week: changes are kept that
	// long and more, events only for about an hour.
	timelineMaxWindow = 7 * 24 * time.Hour

	// timelineChangeScan is how many changes the timeline reads, as many as
	// a cluster's change log keeps, so a bulk delete is folded whole
	// (foldRuns) before the limit applies.
	timelineChangeScan = 5000

	// timelinePageSize and timelineMaxPages bound how many events and pods
	// the timeline reads from the API server when the informer cache can't
	// answer: 10,000 of each.
	timelinePageSize = 500
	timelineMaxPages = 20

	// timelineMaxNamespaces bounds the namespaces the timeline reads
	// events and pods in one at a time: the namespaces asked for, or
	// those found for a user who may not list them across the cluster.
	// The page asks every 15 seconds, and each namespace costs two lists.
	timelineMaxNamespaces = 25

	// timelineNamespaceReads is how many of a source's namespaces are
	// read at once.
	timelineNamespaceReads = 4
)

var (
	eventsGVR = schema.GroupVersionResource{Version: "v1", Resource: "events"}
	podsGVR   = schema.GroupVersionResource{Version: "v1", Resource: "pods"}
)

// TimelineEntrySource indicates where a timeline entry originated.
type TimelineEntrySource string

const (
	// TimelineSourceEvent is a Kubernetes event.
	TimelineSourceEvent TimelineEntrySource = "event"
	// TimelineSourcePodTransition is a container that stopped.
	TimelineSourcePodTransition TimelineEntrySource = "pod-transition"
	// TimelineSourceChange is a change the change recorder saw.
	TimelineSourceChange TimelineEntrySource = "change"
)

// The codes of a container that stopped (TimelineEntry.Code).
const (
	// TimelineCodeExited is a container that exited with an error code.
	TimelineCodeExited = "container-exited"
	// TimelineCodeOOMKilled is a container killed for going over its memory limit.
	TimelineCodeOOMKilled = "container-oom-killed"
	// TimelineCodeRestarted is a container that exited cleanly and was restarted.
	TimelineCodeRestarted = "container-restarted"
	// TimelineCodeFailed is a container that exited with an error and
	// hasn't been run again, as a Job's under restartPolicy Never.
	TimelineCodeFailed = "container-failed"
)

// TimelineEntry is a single item in the unified timeline.
type TimelineEntry struct {
	// Timestamp when this event occurred.
	Timestamp time.Time `json:"timestamp"`

	// Source indicates the origin: "event" or "pod-transition".
	Source TimelineEntrySource `json:"source"`

	// Severity: "info", "warning", "error".
	Severity string `json:"severity"`

	// Category groups the entry: "scheduling", "image", "crash", "scaling",
	// "health", "network", "storage", "lifecycle".
	Category string `json:"category"`

	// Title is a short human-readable summary.
	Title string `json:"title"`

	// Detail holds additional context.
	Detail string `json:"detail"`

	// Resource identifies the involved Kubernetes resource.
	Resource *TimelineResource `json:"resource,omitempty"`

	// Count aggregates duplicate events.
	Count int32 `json:"count"`

	// Actor is the component that reported an event, such as "kubelet" or
	// "default-scheduler". A change says who made it in Change.
	Actor string `json:"actor,omitempty"`

	// Container is the container an event is about, or the one that
	// stopped, when the entry names one.
	Container string `json:"container,omitempty"`

	// Code names what Title and Detail say, so the UI can say it in its own
	// language with Params; set for a container that stopped. Title and
	// Detail stay English for other clients.
	Code string `json:"code,omitempty"`

	// Params are the values Code's words take: container, exitCode, restarts.
	Params map[string]string `json:"params,omitempty"`

	// Change is the recorded change, for entries from source "change".
	Change *changes.Change `json:"change,omitempty"`

	// Group, when set, makes this entry stand for a run of like entries,
	// this one the newest of them (see foldRuns).
	Group *TimelineGroup `json:"group,omitempty"`
}

// TimelineResource identifies a Kubernetes resource in a timeline entry.
type TimelineResource struct {
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	Namespace string `json:"namespace"`
}

// TimelineResponse is the API response envelope for GET /api/v1/timeline.
type TimelineResponse struct {
	// Entries is the chronological list (newest first).
	Entries []TimelineEntry `json:"entries"`

	// Total is how many entries there are before the limit, a folded run
	// counting once.
	Total int `json:"total"`

	// Window is the actual time range covered.
	Window TimelineWindow `json:"window"`

	// ChangesSince is when the change record starts being complete; zero
	// when nothing records this cluster's changes.
	ChangesSince time.Time `json:"changesSince,omitzero"`

	// ChangesAutomaticSince is when the record of automatic changes starts
	// being complete, when that is later than ChangesSince
	// (ChangesResponse.AutomaticSince).
	ChangesAutomaticSince time.Time `json:"changesAutomaticSince,omitzero"`

	// ChangesHistory says whether the cluster's own records were read yet,
	// and which couldn't be in the namespace asked for or anywhere
	// (ChangesResponse.History).
	ChangesHistory *changes.HistoryState `json:"changesHistory,omitempty"`

	// Sources say, for events and for the pods whose containers stopped,
	// what the timeline couldn't read of them, or that it read them one
	// namespace at a time. A source read in the namespace asked for, or
	// across the cluster, isn't there.
	Sources []TimelineSource `json:"sources,omitempty"`
}

// TimelineSource is what the timeline read of one source of entries, when
// that is less than the namespace asked for or the whole cluster, or was
// read one namespace at a time.
type TimelineSource struct {
	// Resource is "events", or "pods" for the containers that stopped.
	Resource string `json:"resource"`

	// Namespaces are the ones it was read in one at a time, sorted. With
	// none, nothing of it was read.
	Namespaces []string `json:"namespaces,omitempty"`

	// Denied are the namespaces it wasn't read in because the user may not
	// list it there, sorted.
	Denied []string `json:"denied,omitempty"`

	// ClusterDenied is set when the user may not list it across the
	// cluster, so Namespaces and Denied are the namespaces found to read
	// it in instead: those the user can see, or the kubeconfig context's.
	// With neither, none was found.
	ClusterDenied bool `json:"clusterDenied,omitempty"`

	// LeftOut counts the namespaces it wasn't read in because the timeline
	// reads at most timelineMaxNamespaces one at a time.
	LeftOut int `json:"leftOut,omitempty"`

	// Error is why a read failed other than for permission (the API server
	// failed or didn't answer), the first that did: its entries from there
	// are missing, and the next request reads them again.
	Error string `json:"error,omitempty"`
}

// TimelineWindow records the actual lookback range.
type TimelineWindow struct {
	Start time.Time `json:"start"`
	End   time.Time `json:"end"`
}

// TimelineHandler serves the timeline.
type TimelineHandler struct {
	kubeManager *k8s.KubeManager
	changes     *changes.Manager
	logger      zerolog.Logger
}

// NewTimelineHandler returns a timeline handler; changes may be nil.
func NewTimelineHandler(km *k8s.KubeManager, mgr *changes.Manager) *TimelineHandler {
	return &TimelineHandler{
		kubeManager: km,
		changes:     mgr,
		logger:      log.With().Str("component", "api-timeline").Logger(),
	}
}

// RegisterRoutes mounts timeline routes on the API router.
func (h *TimelineHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/timeline", h.handleTimeline)
}

func (h *TimelineHandler) handleTimeline(w http.ResponseWriter, r *http.Request) {
	// One namespace, several (the allowed ones from settings), or with
	// neither every namespace.
	asked, ok := namespacesParam(w, r)
	if !ok {
		return
	}
	slices.Sort(asked)
	asked = slices.Compact(asked)
	// What the cluster's own records say is about the namespace picked;
	// for the allowed ones, as for every namespace, about the cluster.
	historyIn := ""
	if ns := r.URL.Query().Get("namespace"); ns != "all" {
		historyIn = ns
	}
	kindFilter := r.URL.Query().Get("kind")
	windowStr := r.URL.Query().Get("window")
	limitStr := r.URL.Query().Get("limit")
	show := r.URL.Query().Get("show")
	if !slices.Contains([]string{"", "all", "changes", "events", "warnings"}, show) {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, "show must be all, changes, events or warnings")
		return
	}

	// Parse window.
	window := timelineDefaultWindow
	if windowStr != "" {
		parsed, err := time.ParseDuration(windowStr)
		if err != nil {
			writeError(w, r, http.StatusBadRequest, "invalid_window",
				"window must be a valid Go duration (e.g., 1h, 30m, 6h)")
			return
		}
		if parsed > timelineMaxWindow {
			parsed = timelineMaxWindow
		}
		if parsed > 0 {
			window = parsed
		}
	}

	// Parse limit.
	limit := timelineDefaultLimit
	if limitStr != "" {
		parsed, err := strconv.Atoi(limitStr)
		if err != nil || parsed < 1 {
			writeError(w, r, http.StatusBadRequest, "invalid_limit",
				"limit must be a positive integer")
			return
		}
		if parsed > timelineMaxLimit {
			parsed = timelineMaxLimit
		}
		limit = parsed
	}

	now := time.Now()
	windowStart := now.Add(-window)

	ctx := r.Context()
	clients := h.kubeManager.Request(ctx)

	// Where to read a source one namespace at a time when the user may not
	// list it across the cluster, worked out once for both.
	found := sync.OnceValue(func() []string {
		return timelineNamespaces(ctx, clients.Clientset, h.kubeManager.ContextNamespace(clients.Context))
	})

	// Events and containers that stopped, read concurrently.
	var events, stops []TimelineEntry
	var eventsRead, stopsRead *TimelineSource
	var wg sync.WaitGroup
	wg.Add(2)
	util.SafeGoNamed("timeline-events", func() {
		defer wg.Done()
		events, eventsRead = h.readSource(ctx, "events", asked, found, func(ctx context.Context, ns string) ([]TimelineEntry, error) {
			return h.gatherEventEntries(ctx, clients, ns, kindFilter, windowStart)
		})
	})
	util.SafeGoNamed("timeline-pod-transitions", func() {
		defer wg.Done()
		// Containers that stopped are entries about Pods.
		if kindFilter != "" && !strings.EqualFold(kindFilter, "Pod") {
			return
		}
		stops, stopsRead = h.readSource(ctx, "pods", asked, found, func(ctx context.Context, ns string) ([]TimelineEntry, error) {
			return h.gatherPodTransitions(ctx, clients, ns, windowStart)
		})
	})

	// Recorded changes, read here while the others list.
	changeEntries, changesSince, automaticSince := h.changeEntries(r, clients, asked, kindFilter, windowStart)
	wg.Wait()

	allEntries := slices.Concat(changeEntries, events, stops)
	var sources []TimelineSource
	for _, src := range []*TimelineSource{eventsRead, stopsRead} {
		if src != nil {
			sources = append(sources, *src)
		}
	}

	// Sort newest first, and fold the runs a bulk change leaves.
	sort.SliceStable(allEntries, func(i, j int) bool {
		return allEntries[i].Timestamp.After(allEntries[j].Timestamp)
	})
	allEntries = foldRuns(allEntries)
	// What show picks, before the cut, so older warnings aren't lost
	// behind newer events and total counts what was picked.
	allEntries = slices.DeleteFunc(allEntries, func(e TimelineEntry) bool {
		switch show {
		case "changes":
			return e.Source != TimelineSourceChange
		case "events":
			return e.Source != TimelineSourceEvent
		case "warnings":
			return e.Severity == "info"
		}
		return false
	})

	total := len(allEntries)
	if len(allEntries) > limit {
		allEntries = allEntries[:limit]
	}

	resp := TimelineResponse{
		Entries:               allEntries,
		Total:                 total,
		ChangesSince:          changesSince,
		ChangesAutomaticSince: automaticSince,
		ChangesHistory:        h.history(ctx, clients, historyIn),
		Sources:               sources,
		Window: TimelineWindow{
			Start: windowStart,
			End:   now,
		},
	}

	writeJSON(w, http.StatusOK, Response{Data: resp})
}

// history is whether the cluster's own records were read into clients'
// cluster's change log, and which couldn't be in namespace, for the user
// in ctx, or nil when nothing reads them.
func (h *TimelineHandler) history(ctx context.Context, clients *k8s.Clients, namespace string) *changes.HistoryState {
	if h.changes == nil || clients == nil {
		return nil
	}
	return historyOf(ctx, h.changes.Log(clients.Context), namespace)
}

// changeEntries are the changes recorded in clients' cluster since since,
// in the namespaces asked for (every namespace for none), that the user
// may see (those to kinds they may list in that namespace), with automatic
// ones (an autoscaler setting replicas) only when asked for; and from when
// the record of changes, and of automatic ones, is complete.
func (h *TimelineHandler) changeEntries(r *http.Request, clients *k8s.Clients, asked []string, kind string, since time.Time) ([]TimelineEntry, time.Time, time.Time) {
	if h.changes == nil || clients == nil || clients.Context == "" {
		return nil, time.Time{}, time.Time{}
	}
	log := h.changes.Use(clients.Context)
	if log == nil {
		return nil, time.Time{}, time.Time{}
	}
	ctx := r.Context()
	namespace := ""
	if len(asked) == 1 {
		namespace = asked[0]
	}
	list, _ := log.Query(changes.Filter{
		Namespace: namespace,
		After:     since,
		Automatic: r.URL.Query().Get("automatic") == "true",
		Allow: func(c changes.Change) bool {
			if kind != "" && !strings.EqualFold(c.Kind, kind) {
				return false
			}
			if len(asked) > 1 && !slices.Contains(asked, c.Namespace) {
				return false
			}
			return mayListChange(ctx, c)
		},
	}, timelineChangeScan)
	h.changes.Attribute(clients.Context, list)
	out := make([]TimelineEntry, 0, len(list))
	for i := range list {
		c := list[i]
		severity := "info"
		if c.Action == "deleted" {
			severity = "warning"
		}
		// One that stands for several updates is where the last of them is.
		out = append(out, TimelineEntry{
			Timestamp: c.End(),
			Source:    TimelineSourceChange,
			Severity:  severity,
			Category:  "change",
			Title:     c.Action,
			Count:     int32(max(c.Count, 1)), //nolint:gosec // G115: at most one per update in a coalesce window
			Resource:  &TimelineResource{Kind: c.Kind, Name: c.Name, Namespace: c.Namespace},
			Change:    &c,
		})
	}
	return out, h.changes.Since(clients.Context), h.changes.AutomaticSince(clients.Context)
}

// timelineNamespaces are the namespaces to read a source in one at a time
// for a user who may not list it across the cluster: those they can see,
// the kubeconfig context's (contextNamespace) first, or that one alone
// when they may not list namespaces.
func timelineNamespaces(ctx context.Context, cs kubernetes.Interface, contextNamespace string) []string {
	names := visibleNamespaces(ctx, cs, contextNamespace)
	if i := slices.Index(names, contextNamespace); i > 0 {
		names = slices.Insert(slices.Delete(names, i, i+1), 0, contextNamespace)
	}
	return names
}

// readSource reads a source of entries with read: in the namespace asked
// for, or with none across the cluster, or else one namespace at a time,
// at most timelineMaxNamespaces of them: the namespaces asked for, or,
// when the user may not list it across the cluster, those found. Entries
// come in the order a read across the cluster gives, by namespace. It
// returns what it read and what it couldn't, nil when it read it all at
// once.
func (h *TimelineHandler) readSource(
	ctx context.Context,
	resource string,
	asked []string,
	found func() []string,
	read func(ctx context.Context, namespace string) ([]TimelineEntry, error),
) ([]TimelineEntry, *TimelineSource) {
	src := &TimelineSource{Resource: resource}
	namespaces := asked
	if len(asked) <= 1 {
		namespace := ""
		if len(asked) == 1 {
			namespace = asked[0]
		}
		entries, err := read(ctx, namespace)
		switch {
		case err == nil:
			return entries, nil
		case !accessDenied(err):
			h.logger.Warn().Err(err).Str("resource", resource).Str("namespace", namespace).Msg("timeline couldn't read a source")
			src.Error = err.Error()
			return nil, src
		case namespace != "":
			src.Denied = asked
			return nil, src
		}
		src.ClusterDenied = true
		namespaces = found()
	}
	if len(namespaces) > timelineMaxNamespaces {
		src.LeftOut = len(namespaces) - timelineMaxNamespaces
		namespaces = namespaces[:timelineMaxNamespaces]
	}
	namespaces = slices.Sorted(slices.Values(namespaces))

	type result struct {
		entries []TimelineEntry
		err     error
	}
	results := make([]result, len(namespaces))
	var g errgroup.Group
	g.SetLimit(timelineNamespaceReads)
	for i, ns := range namespaces {
		g.Go(func() error {
			results[i].entries, results[i].err = read(ctx, ns)
			return nil
		})
	}
	_ = g.Wait()

	var entries []TimelineEntry
	for i, ns := range namespaces {
		switch err := results[i].err; {
		case err == nil:
			src.Namespaces = append(src.Namespaces, ns)
			entries = append(entries, results[i].entries...)
		case accessDenied(err):
			src.Denied = append(src.Denied, ns)
		default:
			h.logger.Warn().Err(err).Str("resource", resource).Str("namespace", ns).Msg("timeline couldn't read a source")
			if src.Error == "" {
				src.Error = err.Error()
			}
		}
	}
	return entries, src
}

// listAll lists every object of gvr in namespace ("" for all): from the
// informer cache when it can answer, else from the API server a page at a
// time, up to timelineMaxPages. The API server returns objects in name
// order, not by time, so its first page alone misses the newest events on
// a busy cluster. Cached objects are shared: callers only read them.
func listAll[T, L any](
	ctx context.Context,
	h *TimelineHandler,
	clients *k8s.Clients,
	gvr schema.GroupVersionResource,
	namespace string,
	list func(ctx context.Context, opts metav1.ListOptions) (*L, error),
	items func(*L) ([]T, string),
) ([]*T, error) {
	if h.kubeManager != nil {
		if objs, ok := h.kubeManager.ListCache().List(ctx, clients, gvr, namespace, nil, nil); ok {
			out := make([]*T, 0, len(objs))
			for _, obj := range objs {
				if o, ok := any(obj).(*T); ok {
					out = append(out, o)
				}
			}
			return out, nil
		}
	}
	var out []*T
	opts := metav1.ListOptions{Limit: timelinePageSize}
	for range timelineMaxPages {
		page, err := list(ctx, opts)
		if err != nil {
			return nil, err
		}
		got, next := items(page)
		for i := range got {
			out = append(out, &got[i])
		}
		if opts.Continue = next; next == "" {
			break
		}
	}
	return out, nil
}

func (h *TimelineHandler) gatherEventEntries(
	ctx context.Context,
	clients *k8s.Clients,
	namespace string,
	kindFilter string,
	since time.Time,
) ([]TimelineEntry, error) {
	events, err := listAll(ctx, h, clients, eventsGVR, namespace,
		func(ctx context.Context, opts metav1.ListOptions) (*corev1.EventList, error) {
			return clients.Clientset.CoreV1().Events(namespace).List(ctx, opts)
		},
		func(l *corev1.EventList) ([]corev1.Event, string) { return l.Items, l.Continue })
	if err != nil {
		return nil, err
	}

	var entries []TimelineEntry
	for _, ev := range events {
		ts := eventTimestamp(ev)
		if ts.Before(since) {
			continue
		}

		// Apply kind filter.
		if kindFilter != "" && !strings.EqualFold(ev.InvolvedObject.Kind, kindFilter) {
			continue
		}

		severity := "info"
		if ev.Type == "Warning" {
			severity = "warning"
		}

		entry := TimelineEntry{
			Timestamp: ts,
			Source:    TimelineSourceEvent,
			Severity:  severity,
			Category:  categorizeEventReason(ev.Reason),
			Title:     ev.Reason,
			Detail:    ev.Message,
			Count:     eventCount(*ev),
			Actor:     eventActor(ev),
			Container: fieldPathContainer(ev.InvolvedObject.FieldPath),
			Resource: &TimelineResource{
				Kind:      ev.InvolvedObject.Kind,
				Name:      ev.InvolvedObject.Name,
				Namespace: ev.InvolvedObject.Namespace,
			},
		}
		entries = append(entries, entry)
	}

	return entries, nil
}

func (h *TimelineHandler) gatherPodTransitions(
	ctx context.Context,
	clients *k8s.Clients,
	namespace string,
	since time.Time,
) ([]TimelineEntry, error) {
	pods, err := listAll(ctx, h, clients, podsGVR, namespace,
		func(ctx context.Context, opts metav1.ListOptions) (*corev1.PodList, error) {
			return clients.Clientset.CoreV1().Pods(namespace).List(ctx, opts)
		},
		func(l *corev1.PodList) ([]corev1.Pod, string) { return l.Items, l.Continue })
	if err != nil {
		return nil, err
	}

	var entries []TimelineEntry
	for _, pod := range pods {
		sidecars := map[string]bool{}
		for i := range pod.Spec.InitContainers {
			if c := &pod.Spec.InitContainers[i]; c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways {
				sidecars[c.Name] = true
			}
		}
		finished := pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed
		for _, cs := range slices.Concat(pod.Status.InitContainerStatuses, pod.Status.ContainerStatuses) {
			seen := map[time.Time]bool{}
			add := func(term *corev1.ContainerStateTerminated, restarted bool) {
				if term == nil || term.FinishedAt.Time.Before(since) || seen[term.FinishedAt.Time] {
					return
				}
				seen[term.FinishedAt.Time] = true
				entries = append(entries, stopEntry(pod, cs, term, restarted))
			}
			// The run before the current one: the container restarted.
			if cs.RestartCount > 0 {
				add(cs.LastTerminationState.Terminated, true)
			}
			// Stopped now: only a failure tells something. A clean exit is
			// work done (every Job's pod has one); a pod being deleted
			// stops its containers (143 in every rollout); and a sidecar
			// stops when its pod has finished. A container under
			// restartPolicy Never, as a Job's, never gets a last state,
			// and the kubelet records no event for an OOM kill of one.
			term := cs.State.Terminated
			if term == nil || (term.ExitCode == 0 && term.Reason != "OOMKilled") || pod.DeletionTimestamp != nil || (sidecars[cs.Name] && finished) {
				continue
			}
			add(term, false)
		}
	}

	return entries, nil
}

// stopEntry is the timeline entry of a container of pod that stopped as
// term says; restarted says the kubelet has run it again since.
func stopEntry(pod *corev1.Pod, cs corev1.ContainerStatus, term *corev1.ContainerStateTerminated, restarted bool) TimelineEntry {
	severity := "warning"
	title := "Container restarted"
	category := "crash"
	exitCode := strconv.Itoa(int(term.ExitCode))
	params := map[string]string{"container": cs.Name, "exitCode": exitCode}
	var code, detail string

	switch {
	case term.Reason == "OOMKilled":
		severity = "error"
		title = "OOMKilled"
		category = "resources"
		code = TimelineCodeOOMKilled
		detail = "Container " + cs.Name + " went over its memory limit and was killed (exit code " + exitCode + ")"
	case !restarted:
		title = "Container failed"
		code = TimelineCodeFailed
		detail = "Container " + cs.Name + " exited with code " + exitCode
	case term.ExitCode != 0:
		code = TimelineCodeExited
		detail = "Container " + cs.Name + " exited with code " + exitCode
	default:
		code = TimelineCodeRestarted
		params["restarts"] = strconv.Itoa(int(cs.RestartCount))
		detail = "Container " + cs.Name + " restarted (restart count: " + params["restarts"] + ")"
	}

	return TimelineEntry{
		Timestamp: term.FinishedAt.Time,
		Source:    TimelineSourcePodTransition,
		Severity:  severity,
		Category:  category,
		Title:     title,
		Detail:    detail,
		Code:      code,
		Params:    params,
		Count:     1,
		Container: cs.Name,
		Resource: &TimelineResource{
			Kind:      "Pod",
			Name:      pod.Name,
			Namespace: pod.Namespace,
		},
	}
}

// eventTimestamp returns the most recent timestamp from a K8s event.
func eventTimestamp(ev *corev1.Event) time.Time {
	return eventLastTime(*ev)
}

// eventActor is the component that reported ev: the source of a core
// event, or the reporting controller of one made through events.k8s.io.
func eventActor(ev *corev1.Event) string {
	if ev.Source.Component != "" {
		return ev.Source.Component
	}
	return ev.ReportingController
}

// fieldPathContainer is the container an involved object's field path
// names, "web" for "spec.containers{web}", or "".
func fieldPathContainer(path string) string {
	for _, prefix := range []string{"spec.containers{", "spec.initContainers{", "spec.ephemeralContainers{"} {
		if name, ok := strings.CutPrefix(path, prefix); ok {
			if name, ok = strings.CutSuffix(name, "}"); ok {
				return name
			}
		}
	}
	return ""
}

// categorizeEventReason maps a K8s event reason to a timeline category.
func categorizeEventReason(reason string) string {
	r := strings.ToLower(reason)
	switch {
	case strings.Contains(r, "pull") || strings.Contains(r, "image"):
		return "image"
	case strings.Contains(r, "schedule") || strings.Contains(r, "preempt"):
		return "scheduling"
	case strings.Contains(r, "oom") || strings.Contains(r, "evict"):
		return "resources"
	case strings.Contains(r, "crash") || strings.Contains(r, "backoff"):
		return "crash"
	case strings.Contains(r, "scale") || strings.Contains(r, "replica"):
		return "scaling"
	case strings.Contains(r, "mount") || strings.Contains(r, "volume") || strings.Contains(r, "attach"):
		return "storage"
	case strings.Contains(r, "network") || strings.Contains(r, "dns"):
		return "network"
	case strings.Contains(r, "probe") || strings.Contains(r, "unhealthy") || strings.Contains(r, "health"):
		return "health"
	case strings.Contains(r, "kill") || strings.Contains(r, "start") || strings.Contains(r, "creat"):
		return "lifecycle"
	default:
		return "lifecycle"
	}
}
