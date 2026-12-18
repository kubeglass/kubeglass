// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Handlers for listing and streaming Kubernetes events. Events are how
// Kubernetes reports state changes: a pod scheduled, an image pulled, a
// container crashed.
//
// What they do:
//   - List events for the cluster or a namespace, filtered by severity.
//   - Classify severity: Normal is info and Warning is warning, with
//     heuristics for error-level events.
//   - Merge repeats: Kubernetes creates a separate Event for each repeat, so
//     events are merged by (reason, involved object, message) with a count.
//   - Stream new events to the frontend over Server-Sent Events.
//
// Design notes:
//   - They use the core/v1 Events API rather than events.k8s.io/v1, which
//     older clusters don't serve.
//   - SSE suits a one-way stream: it is simpler than a WebSocket, works
//     through HTTP/2 proxies and reconnects by itself.

import (
	"context"
	"errors"
	"fmt"
	"hash/fnv"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
)

// EventSeverity represents the classified severity of a Kubernetes event.
// The Kubernetes API only has "Normal" and "Warning" types, but we add an
// "Error" classification based on heuristics for the frontend to color-code.
type EventSeverity string

const (
	// EventSeverityNormal represents routine operational events (pod scheduled,
	// image pulled, container started).
	EventSeverityNormal EventSeverity = "normal"

	// EventSeverityWarning represents potentially problematic events that may
	// resolve on their own (backoff, failed scheduling).
	EventSeverityWarning EventSeverity = "warning"

	// EventSeverityError represents events that indicate a definite problem
	// requiring operator attention (OOM killed, crash loop, failed mount).
	EventSeverityError EventSeverity = "error"
)

// errorReasons are the reasons of Warning events that usually need someone
// to act.
var errorReasons = map[string]bool{
	"BackOff":            true, // CrashLoopBackOff or ImagePullBackOff.
	"CrashLoopBackOff":   true, // Container is repeatedly crashing.
	"OOMKilled":          true, // Out of memory - container killed by kernel.
	"OOMKilling":         true, // Variant spelling in some K8s versions.
	"FailedMount":        true, // Volume mount failure (PVC, secret, configmap).
	"FailedAttachVolume": true, // Volume attachment failure.
	"Evicted":            true, // Node evicted the pod due to resource pressure.
	"NodeNotReady":       true, // Node health degraded.
	"FailedCreate":       true, // Controller failed to create a pod.
	"Unhealthy":          true, // Liveness/readiness probe failed.
}

// classifyEventSeverity determines the severity of a Kubernetes event. A
// Normal event is EventSeverityNormal. A Warning event is EventSeverityError
// when its reason is in errorReasons, and EventSeverityWarning otherwise.
func classifyEventSeverity(event corev1.Event) EventSeverity {
	// Events with type "Normal" are generally informational.
	if event.Type == "Normal" {
		return EventSeverityNormal
	}

	// Warning events: check if they should be upgraded to Error based on reason.
	// These reasons indicate problems that typically require human intervention.
	if errorReasons[event.Reason] {
		return EventSeverityError
	}

	// Default for Warning events that don't match error patterns.
	return EventSeverityWarning
}

// DedupedEvent is an event with deduplication information.
//
// Kubernetes may create multiple Event objects for the same underlying occurrence
// (e.g., a pod crash-looping generates a new event every backoff cycle). We
// deduplicate by hashing (reason + involved_object + message) and presenting
// a single entry with a count.
type DedupedEvent struct {
	// DeduplicationKey is the hash used to identify duplicate events.
	DeduplicationKey string `json:"deduplicationKey"`

	// Count is the total number of occurrences of this event.
	// This is the sum of the event's own Count field across all duplicates.
	Count int32 `json:"count"`

	// Severity is the classified severity (normal, warning, error).
	Severity EventSeverity `json:"severity"`

	// Reason is the short, machine-readable reason string (e.g., "Pulled", "BackOff").
	Reason string `json:"reason"`

	// Message is the human-readable description of the event.
	Message string `json:"message"`

	// Type is the Kubernetes event type ("Normal" or "Warning").
	Type string `json:"type"`

	Namespace string `json:"namespace,omitempty"`

	// InvolvedObject describes what Kubernetes resource the event pertains to.
	InvolvedObject EventObjectRef `json:"involvedObject"`

	// FirstSeen is the earliest occurrence of this event.
	FirstSeen time.Time `json:"firstSeen"`

	// LastSeen is the most recent occurrence of this event.
	LastSeen time.Time `json:"lastSeen"`

	// Source describes the component that reported the event (e.g., "kubelet", "scheduler").
	Source string `json:"source"`
}

// EventObjectRef is a simplified reference to the Kubernetes object involved in an event.
type EventObjectRef struct {
	Kind string `json:"kind"`

	// Name is the resource name.
	Name string `json:"name"`

	// Namespace is the resource namespace (empty for cluster-scoped resources).
	Namespace string `json:"namespace,omitempty"`

	// UID is the resource's unique identifier.
	UID string `json:"uid,omitempty"`
}

// deduplicateEvents merges a list of Kubernetes events by their deduplication key.
//
// The deduplication key is a FNV-1a hash of (reason + involvedObject.uid + message).
// Events with the same key are merged: counts are summed, and the first/last seen
// timestamps are updated to span the full range.
func deduplicateEvents(events []corev1.Event) []DedupedEvent {
	// Merged events in the order they first came, and the newest creation
	// stamp of each (eventCreated).
	type merged struct {
		event   DedupedEvent
		created int64
	}
	index := make(map[string]int)
	var groups []merged

	for _, event := range events {
		key := computeDeduplicationKey(event)

		if i, ok := index[key]; ok {
			// Merge into existing entry: increment count, update timestamps.
			existing := &groups[i].event
			existing.Count += eventCount(event)
			if eventFirstTime(event).Before(existing.FirstSeen) {
				existing.FirstSeen = eventFirstTime(event)
			}
			if eventLastTime(event).After(existing.LastSeen) {
				existing.LastSeen = eventLastTime(event)
			}
			groups[i].created = max(groups[i].created, eventCreated(event))
		} else {
			// New unique event - create entry.
			index[key] = len(groups)
			groups = append(groups, merged{created: eventCreated(event), event: DedupedEvent{
				DeduplicationKey: key,
				Count:            eventCount(event),
				Severity:         classifyEventSeverity(event),
				Reason:           event.Reason,
				Message:          event.Message,
				Type:             event.Type,
				Namespace:        event.Namespace,
				InvolvedObject: EventObjectRef{
					Kind:      event.InvolvedObject.Kind,
					Name:      event.InvolvedObject.Name,
					Namespace: event.InvolvedObject.Namespace,
					UID:       string(event.InvolvedObject.UID),
				},
				FirstSeen: eventFirstTime(event),
				LastSeen:  eventLastTime(event),
				Source:    eventSource(event),
			}})
		}
	}

	// Most recent first, by the second: the kubelet's times have no more,
	// and a scheduler's microsecond eventTime would put Scheduled over
	// what the kubelet did after it in that second. Within a second, the
	// one made last first, then a fixed order, so a refresh shows the
	// same order.
	sort.SliceStable(groups, func(i, j int) bool {
		a, b := groups[i], groups[j]
		if sa, sb := a.event.LastSeen.Unix(), b.event.LastSeen.Unix(); sa != sb {
			return sa > sb
		}
		if a.created != b.created {
			return a.created > b.created
		}
		if !a.event.FirstSeen.Equal(b.event.FirstSeen) {
			return a.event.FirstSeen.After(b.event.FirstSeen)
		}
		return a.event.DeduplicationKey < b.event.DeduplicationKey
	})
	result := make([]DedupedEvent, len(groups))
	for i := range groups {
		result[i] = groups[i].event
	}
	return result
}

// eventCreated is when an event was made, in Unix nanoseconds: client-go's
// recorders name events <object>.<UnixNano in hex> (tools/record and
// tools/events), which tells apart events of one second, as their
// timestamps don't. Without such a name, its creationTimestamp.
func eventCreated(event corev1.Event) int64 {
	if i := strings.LastIndexByte(event.Name, '.'); i >= 0 && len(event.Name)-i-1 == 16 {
		if n, err := strconv.ParseInt(event.Name[i+1:], 16, 64); err == nil {
			return n
		}
	}
	return event.CreationTimestamp.UnixNano()
}

// computeDeduplicationKey generates a stable hash for event deduplication.
// Events with the same reason, involved object, and message are considered duplicates.
//
// We use FNV-1a (non-cryptographic) because this is a cache key, not a security
// primitive. FNV-1a is ~10x faster than SHA-256 and produces excellent distribution.
func computeDeduplicationKey(event corev1.Event) string {
	h := fnv.New64a()
	_, _ = fmt.Fprintf(h, "%s|%s|%s|%s",
		event.Reason,
		event.InvolvedObject.UID,
		event.InvolvedObject.Name,
		event.Message,
	)
	return fmt.Sprintf("%016x", h.Sum64())
}

// eventCount returns how many times the event happened: its series'
// count for one written through events.k8s.io (the scheduler's
// FailedScheduling among them), else its count, at least 1, as kubectl
// events reads it.
func eventCount(event corev1.Event) int32 {
	if event.Series != nil && event.Series.Count > 0 {
		return event.Series.Count
	}
	if event.Count > 0 {
		return event.Count
	}
	return 1
}

// eventFirstTime returns the earliest timestamp for the event.
func eventFirstTime(event corev1.Event) time.Time {
	if !event.FirstTimestamp.IsZero() {
		return event.FirstTimestamp.Time
	}
	if event.EventTime.Time.IsZero() {
		return event.CreationTimestamp.Time
	}
	return event.EventTime.Time
}

// eventLastTime returns the most recent timestamp for the event: its
// series' last observed time for one written through events.k8s.io, whose
// eventTime is its first occurrence and whose deprecated timestamps are
// empty, as kubectl events reads it.
func eventLastTime(event corev1.Event) time.Time {
	if event.Series != nil && !event.Series.LastObservedTime.IsZero() {
		return event.Series.LastObservedTime.Time
	}
	if !event.LastTimestamp.IsZero() {
		return event.LastTimestamp.Time
	}
	if event.EventTime.Time.IsZero() {
		return event.CreationTimestamp.Time
	}
	return event.EventTime.Time
}

// eventSource returns a human-readable source string for the event.
func eventSource(event corev1.Event) string {
	if event.Source.Component != "" {
		if event.Source.Host != "" {
			return fmt.Sprintf("%s/%s", event.Source.Component, event.Source.Host)
		}
		return event.Source.Component
	}
	if event.ReportingController != "" {
		return event.ReportingController
	}
	return "unknown"
}

// eventListResult holds the result of a paginated event list query.
type eventListResult struct {
	Events             []DedupedEvent
	ContinueToken      string
	RemainingItemCount *int64
}

// handleListEvents returns events with filtering and deduplication.
//
// GET /api/v1/events?namespace=<ns>&involvedKind=Pod&involvedName=<name>&severity=warning&reason=BackOff&type=Warning
//
// Without namespace, events from every namespace are returned. involvedKind
// and involvedName select the events of one resource; with includeOwned=true
// (and a namespace) also those of what it owns, such as a Deployment's
// ReplicaSets and Pods.
//
// Response: list of deduplicated events sorted by last seen time (newest first).
func (h *Handler) handleListEvents(w http.ResponseWriter, r *http.Request) {
	userID, _ := getUserFromContext(r)
	namespace := queryParam(r, "namespace", "")
	if namespace != "" {
		if err := validateK8sNamespace(namespace); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
			return
		}
	}
	h.logger.Debug().Str("user", userID).Str("namespace", namespace).Msg("Listing events")

	result, err := h.fetchAndFilterEvents(r, namespace)
	if err != nil {
		ve := &ValidationError{}
		if errors.As(err, &ve) {
			writeError(w, r, http.StatusBadRequest, "invalid_parameter", ve.Message)
			return
		}
		formatResourceError(w, r, err, "events", "")
		return
	}

	writeJSON(w, http.StatusOK, Response{
		Data: result.Events,
		Meta: &ResponseMeta{
			Total:              len(result.Events),
			Continue:           result.ContinueToken,
			RemainingItemCount: result.RemainingItemCount,
		},
	})
}

// handleListNamespacedEvents returns events for a specific namespace.
//
// GET /api/v1/namespaces/{namespace}/events?severity=warning&reason=BackOff
//
// Same query parameters as the global endpoint. The namespace is taken from
// the URL path.
func (h *Handler) handleListNamespacedEvents(w http.ResponseWriter, r *http.Request) {
	namespace := r.PathValue("namespace")
	userID, _ := getUserFromContext(r)

	if err := validateK8sNamespace(namespace); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_namespace", err.Error())
		return
	}

	h.logger.Debug().Str("user", userID).Str("namespace", namespace).Msg("Listing namespace events")

	result, err := h.fetchAndFilterEvents(r, namespace)
	if err != nil {
		ve := &ValidationError{}
		if errors.As(err, &ve) {
			writeError(w, r, http.StatusBadRequest, "invalid_parameter", ve.Message)
			return
		}
		formatResourceError(w, r, err, "events", "")
		return
	}

	writeJSON(w, http.StatusOK, Response{
		Data: result.Events,
		Meta: &ResponseMeta{
			Total:              len(result.Events),
			Continue:           result.ContinueToken,
			RemainingItemCount: result.RemainingItemCount,
		},
	})
}

// validKindName matches a Kubernetes kind such as "Pod" or "HorizontalPodAutoscaler".
var validKindName = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9]{0,62}$`)

// validEventUID is what an involvedUID may hold: a UID, or a node's name,
// which the kubelet's events about its node carry as the UID.
var validEventUID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$`)

// sameIncarnation reports whether an event is about the object with uid,
// rather than an earlier one of its name, as kubectl describe tells them
// apart (it asks for involvedObject.uid): a pod deleted and made again
// under its name, as every StatefulSet pod is, keeps the old one's events
// for an hour. Events without a UID are kept, and a node's kubelet events,
// whose UID is the node's name. An empty uid keeps every event.
func sameIncarnation(o corev1.ObjectReference, uid string) bool {
	return uid == "" || string(o.UID) == uid || o.UID == "" || (o.Kind == "Node" && string(o.UID) == o.Name)
}

// fetchAndFilterEvents retrieves events from the Kubernetes API as the
// request's user, applies query parameter filters, deduplicates, and returns
// the result. Both the global and namespaced event handlers use it.
func (h *Handler) fetchAndFilterEvents(r *http.Request, namespace string) (*eventListResult, error) {
	// Parse filter parameters.
	severityFilter := queryParam(r, "severity", "")
	reasonFilter := queryParam(r, "reason", "")
	involvedKindFilter := queryParam(r, "involvedKind", "")
	typeFilter := queryParam(r, "type", "")

	// Parse pagination using the shared helper (respects AppConfig defaults).
	pagination := h.parsePagination(r)

	// Build list options with pagination.
	listOpts := metav1.ListOptions{
		Limit:    pagination.Limit,
		Continue: pagination.Continue,
	}

	// includeOwned adds the events of what the involved object owns: a
	// Deployment's ReplicaSets and their Pods, a CronJob's Jobs and Pods.
	includeOwned := queryParam(r, "includeOwned", "") == "true"
	involvedName := queryParam(r, "involvedName", "")
	// involvedUID keeps the events of this object, not of an earlier one of
	// the same name (filtered here, below).
	involvedUID := queryParam(r, "involvedUID", "")
	if involvedUID != "" && !validEventUID.MatchString(involvedUID) {
		return nil, &ValidationError{Field: "involvedUID", Message: fmt.Sprintf("invalid UID %q", involvedUID)}
	}
	if includeOwned && (namespace == "" || involvedKindFilter == "" || involvedName == "") {
		return nil, &ValidationError{Field: "includeOwned", Message: "includeOwned needs namespace, involvedKind and involvedName"}
	}

	// Filter by type and involved object in the API server. Values are
	// validated so they can't add terms to the selector.
	var selector []string
	validEventTypes := map[string]bool{"Normal": true, "Warning": true}
	if typeFilter != "" {
		if !validEventTypes[typeFilter] {
			return nil, &ValidationError{
				Field:   "type",
				Message: fmt.Sprintf("invalid event type filter %q: must be 'Normal' or 'Warning'", typeFilter),
			}
		}
		selector = append(selector, "type="+typeFilter)
	}
	if involvedName != "" {
		// Any object's name: RBAC objects' have colons.
		if err := validateObjectName(involvedName); err != nil {
			return nil, &ValidationError{Field: "involvedName", Message: err.Error()}
		}
		if !includeOwned {
			selector = append(selector, "involvedObject.name="+fields.EscapeValue(involvedName))
		}
	}
	if involvedKindFilter != "" {
		if !validKindName.MatchString(involvedKindFilter) {
			return nil, &ValidationError{Field: "involvedKind", Message: fmt.Sprintf("invalid kind %q", involvedKindFilter)}
		}
		if !includeOwned {
			selector = append(selector, "involvedObject.kind="+involvedKindFilter)
		}
	}
	listOpts.FieldSelector = strings.Join(selector, ",")

	var owned map[types.UID]bool
	if includeOwned {
		// The namespace's events are filtered here, so they aren't paged.
		listOpts.Limit, listOpts.Continue = 0, ""
		var err error
		if owned, err = h.ownedObjects(r.Context(), namespace, involvedKindFilter, involvedName); err != nil {
			return nil, err
		}
	}
	items, eventList, err := h.listEvents(r, namespace, listOpts)
	if err != nil {
		return nil, err
	}
	if includeOwned {
		mine := items[:0]
		for _, e := range items {
			o := e.InvolvedObject
			if (o.Kind == involvedKindFilter && o.Name == involvedName && sameIncarnation(o, involvedUID)) || owned[o.UID] {
				mine = append(mine, e)
			}
		}
		items = mine
	} else if involvedUID != "" {
		mine := items[:0]
		for _, e := range items {
			if sameIncarnation(e.InvolvedObject, involvedUID) {
				mine = append(mine, e)
			}
		}
		items = mine
	}

	// Apply client-side filters for fields that don't support server-side filtering.
	filtered := make([]corev1.Event, 0, len(items))
	for _, event := range items {
		// Filter by reason (exact match, case-insensitive).
		if reasonFilter != "" && !strings.EqualFold(event.Reason, reasonFilter) {
			continue
		}

		filtered = append(filtered, event)
	}

	// Deduplicate the filtered events.
	deduplicated := deduplicateEvents(filtered)

	// Apply severity filter after deduplication (severity is a computed field).
	if severityFilter != "" {
		target := EventSeverity(strings.ToLower(severityFilter))
		severityFiltered := make([]DedupedEvent, 0)
		for _, event := range deduplicated {
			if event.Severity == target {
				severityFiltered = append(severityFiltered, event)
			}
		}
		deduplicated = severityFiltered
	}

	return &eventListResult{
		Events:             deduplicated,
		ContinueToken:      eventList.Continue,
		RemainingItemCount: eventList.RemainingItemCount,
	}, nil
}

// ownableKinds are the kinds whose owners an object's events may be shown
// with: what Deployments, StatefulSets, DaemonSets, CronJobs and Jobs make.
var ownableKinds = []struct {
	gvr  schema.GroupVersionResource
	kind string
}{
	{schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "replicasets"}, "ReplicaSet"},
	{schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "jobs"}, "Job"},
	{schema.GroupVersionResource{Version: "v1", Resource: "pods"}, "Pod"},
}

// ownedObjects returns the UIDs of what kind/name in namespace owns, at
// any depth of owner references, listed as the request's user. Kinds the
// user may not list are left out.
func (h *Handler) ownedObjects(ctx context.Context, namespace, kind, name string) (map[types.UID]bool, error) {
	type ref struct{ kind, name string }
	children := map[ref][]ref{}
	uids := map[ref]types.UID{}
	list := h.objectLister(h.kubeManager.Request(ctx))
	for _, k := range ownableKinds {
		objs, err := list(ctx, k.gvr, namespace)
		if apierrors.IsForbidden(err) || apierrors.IsNotFound(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		for _, obj := range objs {
			m, err := meta.Accessor(obj)
			if err != nil {
				continue
			}
			me := ref{k.kind, m.GetName()}
			uids[me] = m.GetUID()
			for _, o := range m.GetOwnerReferences() {
				owner := ref{o.Kind, o.Name}
				children[owner] = append(children[owner], me)
			}
		}
	}
	owned := map[types.UID]bool{}
	root := ref{kind, name}
	seen := map[ref]bool{root: true}
	for queue := []ref{root}; len(queue) > 0; queue = queue[1:] {
		for _, c := range children[queue[0]] {
			if !seen[c] {
				seen[c] = true
				owned[uids[c]] = true
				queue = append(queue, c)
			}
		}
	}
	return owned, nil
}

// listEvents lists events from the cache when the request isn't paged,
// else from the API server. The list metadata is empty for the cache.
func (h *Handler) listEvents(r *http.Request, namespace string, opts metav1.ListOptions) ([]corev1.Event, metav1.ListMeta, error) {
	if opts.Limit == 0 && opts.Continue == "" {
		if sel, err := fields.ParseSelector(opts.FieldSelector); err == nil {
			gvr := schema.GroupVersionResource{Version: "v1", Resource: "events"}
			if objs, ok := h.kubeManager.ListCache().List(r.Context(), h.kubeManager.Request(r.Context()), gvr, namespace, nil, sel); ok {
				items := make([]corev1.Event, 0, len(objs))
				for _, obj := range objs {
					if e, ok := obj.(*corev1.Event); ok {
						items = append(items, *e)
					}
				}
				return items, metav1.ListMeta{}, nil
			}
		}
	}
	list, err := h.kubeManager.Request(r.Context()).Clientset.CoreV1().Events(namespace).List(r.Context(), opts)
	if err != nil {
		return nil, metav1.ListMeta{}, err
	}
	return list.Items, list.ListMeta, nil
}
