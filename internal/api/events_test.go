// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"fmt"
	"slices"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
)

// classifyEventSeverity tests

func TestClassifyEventSeverity(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name  string
		event corev1.Event
		want  EventSeverity
	}{
		{"normal", corev1.Event{Type: "Normal", Reason: "Pulled"}, EventSeverityNormal},
		{"warning_generic", corev1.Event{Type: "Warning", Reason: "SomeWarning"}, EventSeverityWarning},
		{"warning_backoff", corev1.Event{Type: "Warning", Reason: "BackOff"}, EventSeverityError},
		{"warning_oomkilled", corev1.Event{Type: "Warning", Reason: "OOMKilled"}, EventSeverityError},
		{"warning_crashloop", corev1.Event{Type: "Warning", Reason: "CrashLoopBackOff"}, EventSeverityError},
		{"warning_failedmount", corev1.Event{Type: "Warning", Reason: "FailedMount"}, EventSeverityError},
		{"warning_evicted", corev1.Event{Type: "Warning", Reason: "Evicted"}, EventSeverityError},
		{"warning_nodenotready", corev1.Event{Type: "Warning", Reason: "NodeNotReady"}, EventSeverityError},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := classifyEventSeverity(tc.event)
			if got != tc.want {
				t.Errorf("classifyEventSeverity(%q/%q) = %q, want %q", tc.event.Type, tc.event.Reason, got, tc.want)
			}
		})
	}
}

// computeDeduplicationKey tests

func TestComputeDeduplicationKey(t *testing.T) {
	t.Parallel()
	e1 := corev1.Event{Reason: "Pulled", Message: "image pulled", InvolvedObject: corev1.ObjectReference{UID: "uid1", Name: "pod1"}}
	e2 := corev1.Event{Reason: "Pulled", Message: "image pulled", InvolvedObject: corev1.ObjectReference{UID: "uid1", Name: "pod1"}}
	e3 := corev1.Event{Reason: "Failed", Message: "image pull failed", InvolvedObject: corev1.ObjectReference{UID: "uid1", Name: "pod1"}}

	k1 := computeDeduplicationKey(e1)
	k2 := computeDeduplicationKey(e2)
	k3 := computeDeduplicationKey(e3)

	if k1 != k2 {
		t.Error("same events should have same key")
	}
	if k1 == k3 {
		t.Error("different events should have different keys")
	}
	if k1 == "" {
		t.Error("key should not be empty")
	}
}

// eventCount tests

func TestEventCount(t *testing.T) {
	t.Parallel()
	if eventCount(corev1.Event{Count: 5}) != 5 {
		t.Error("expected 5")
	}
	if eventCount(corev1.Event{Count: 0}) != 1 {
		t.Error("expected 1 for zero count")
	}
}

// eventFirstTime tests

func TestEventFirstTime(t *testing.T) {
	t.Parallel()
	ts := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	e := corev1.Event{FirstTimestamp: metav1.Time{Time: ts}}
	got := eventFirstTime(e)
	if !got.Equal(ts) {
		t.Errorf("eventFirstTime = %v, want %v", got, ts)
	}

	// Fallback to EventTime
	e2 := corev1.Event{EventTime: metav1.MicroTime{Time: ts.Add(time.Hour)}}
	got2 := eventFirstTime(e2)
	if !got2.Equal(ts.Add(time.Hour)) {
		t.Errorf("eventFirstTime fallback = %v, want %v", got2, ts.Add(time.Hour))
	}
}

// eventLastTime tests

func TestEventLastTime(t *testing.T) {
	t.Parallel()
	ts := time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)
	e := corev1.Event{LastTimestamp: metav1.Time{Time: ts}}
	got := eventLastTime(e)
	if !got.Equal(ts) {
		t.Errorf("eventLastTime = %v, want %v", got, ts)
	}
}

// eventSource tests

func TestEventSource(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name  string
		event corev1.Event
		want  string
	}{
		{"component_and_host", corev1.Event{Source: corev1.EventSource{Component: "kubelet", Host: "node1"}}, "kubelet/node1"},
		{"component_only", corev1.Event{Source: corev1.EventSource{Component: "scheduler"}}, "scheduler"},
		{"reporting_controller", corev1.Event{ReportingController: "my-controller"}, "my-controller"},
		{"empty", corev1.Event{}, "unknown"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := eventSource(tc.event)
			if got != tc.want {
				t.Errorf("eventSource() = %q, want %q", got, tc.want)
			}
		})
	}
}

// deduplicateEvents tests

func TestDeduplicateEvents(t *testing.T) {
	t.Parallel()
	now := time.Now()
	events := []corev1.Event{
		{
			ObjectMeta:     metav1.ObjectMeta{Name: "e1", Namespace: "default"},
			Type:           "Normal",
			Reason:         "Pulled",
			Message:        "image pulled",
			Count:          3,
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "p1", UID: types.UID("uid1")},
			FirstTimestamp: metav1.Time{Time: now.Add(-time.Hour)},
			LastTimestamp:  metav1.Time{Time: now},
			Source:         corev1.EventSource{Component: "kubelet"},
		},
		{
			ObjectMeta:     metav1.ObjectMeta{Name: "e2", Namespace: "default"},
			Type:           "Normal",
			Reason:         "Pulled",
			Message:        "image pulled",
			Count:          2,
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "p1", UID: types.UID("uid1")},
			FirstTimestamp: metav1.Time{Time: now.Add(-2 * time.Hour)},
			LastTimestamp:  metav1.Time{Time: now.Add(-30 * time.Minute)},
			Source:         corev1.EventSource{Component: "kubelet"},
		},
		{
			ObjectMeta:     metav1.ObjectMeta{Name: "e3", Namespace: "kube-system"},
			Type:           "Warning",
			Reason:         "BackOff",
			Message:        "back-off restarting",
			Count:          1,
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "p2", UID: types.UID("uid2")},
			FirstTimestamp: metav1.Time{Time: now.Add(-10 * time.Minute)},
			LastTimestamp:  metav1.Time{Time: now.Add(-5 * time.Minute)},
			Source:         corev1.EventSource{Component: "kubelet"},
		},
	}
	deduped := deduplicateEvents(events)

	// Events e1 and e2 should be merged (same reason, UID, message).
	if len(deduped) != 2 {
		t.Fatalf("expected 2 deduped events, got %d", len(deduped))
	}

	// Find the merged "Pulled" event.
	var pulled *DedupedEvent
	for i := range deduped {
		if deduped[i].Reason == "Pulled" {
			pulled = &deduped[i]
			break
		}
	}
	if pulled == nil {
		t.Fatal("missing Pulled event")
	}
	if pulled.Count != 5 {
		t.Errorf("merged count = %d, want 5", pulled.Count)
	}
	if pulled.Severity != EventSeverityNormal {
		t.Errorf("severity = %q, want normal", pulled.Severity)
	}
}

func TestDeduplicateEvents_Empty(t *testing.T) {
	t.Parallel()
	deduped := deduplicateEvents(nil)
	if len(deduped) != 0 {
		t.Errorf("expected empty slice, got %d", len(deduped))
	}
}

// Events of one second come in the order they were made, newest first,
// the same on every refresh: client-go names an event <object>.<hex
// UnixNano>, and the scheduler's Scheduled carries a microsecond time the
// kubelet's second-precision ones would sort under. They came out in map
// order, a different one on each call.
func TestDeduplicateEventsOrdersTiesByCreation(t *testing.T) {
	t.Parallel()
	second := time.Date(2026, 10, 15, 7, 12, 32, 0, time.UTC)
	base := second.UnixNano()
	ev := func(reason string, n int64) corev1.Event {
		e := corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: fmt.Sprintf("web-1.%x", base+n), Namespace: "shop"},
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "web-1", UID: "u1"},
			Reason:         reason, Type: corev1.EventTypeNormal, Message: reason,
		}
		if reason == "Scheduled" {
			// events.k8s.io: no lastTimestamp, an eventTime in microseconds.
			e.EventTime = metav1.NewMicroTime(second.Add(422273 * time.Microsecond))
		} else {
			e.LastTimestamp = metav1.NewTime(second)
			e.FirstTimestamp = metav1.NewTime(second)
		}
		return e
	}
	events := []corev1.Event{ev("Pulled", 30), ev("Scheduled", 10), ev("Started", 50), ev("Pulling", 20), ev("Created", 40)}
	want := []string{"Started", "Created", "Pulled", "Pulling", "Scheduled"}
	for range 20 {
		var got []string
		for _, e := range deduplicateEvents(events) {
			got = append(got, e.Reason)
		}
		if !slices.Equal(got, want) {
			t.Fatalf("order %v, want %v", got, want)
		}
	}
}
