// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// seriesEvent is an event as the events.k8s.io API writes it, the
// scheduler's FailedScheduling among them: the first occurrence in
// eventTime, the latest and the count in series, and the deprecated core
// fields empty.
func seriesEvent(now time.Time) *corev1.Event {
	return &corev1.Event{
		ObjectMeta:          metav1.ObjectMeta{Name: "pending-big.1", Namespace: "shop", CreationTimestamp: metav1.NewTime(now.Add(-3 * time.Hour))},
		InvolvedObject:      corev1.ObjectReference{Kind: "Pod", Namespace: "shop", Name: "pending-big"},
		Reason:              "FailedScheduling",
		Message:             "0/1 nodes are available: 1 Insufficient cpu.",
		Type:                corev1.EventTypeWarning,
		EventTime:           metav1.NewMicroTime(now.Add(-3 * time.Hour)),
		Series:              &corev1.EventSeries{Count: 41, LastObservedTime: metav1.NewMicroTime(now.Add(-5 * time.Minute))},
		ReportingController: "default-scheduler",
		Action:              "Scheduling",
	}
}

// An event that keeps happening is dated from its latest occurrence and
// counted in full, as kubectl events shows it, in the timeline, the Events
// tab and Diagnose alike.
func TestEventsSeriesReadsTheLatestTimeAndCount(t *testing.T) {
	t.Parallel()
	now := time.Now()
	ev := seriesEvent(now)

	cs := fake.NewClientset(ev)
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.DisableListCacheForTest(km)
	got := getTimeline(t, NewTimelineHandler(km, nil), &k8s.Clients{Context: "series", User: "local-user", Clientset: cs}, "?window=1h")
	if len(got.Entries) != 1 || got.Entries[0].Count != 41 || got.Entries[0].Timestamp.Before(now.Add(-6*time.Minute)) {
		t.Errorf("timeline = %+v, want FailedScheduling 5 minutes ago, 41 times", got.Entries)
	}

	deduped := deduplicateEvents([]corev1.Event{*ev})
	if len(deduped) != 1 || deduped[0].Count != 41 || deduped[0].LastSeen.Before(now.Add(-6*time.Minute)) {
		t.Errorf("events = %+v, want last seen 5 minutes ago, 41 times", deduped)
	}

	report := &DiagnoseReport{}
	collectEvents(context.Background(), cs, report, "shop", "Pod", "pending-big")
	if len(report.Timeline) != 1 || report.Timeline[0].Time.Before(now.Add(-6*time.Minute)) || report.Timeline[0].Source != "default-scheduler" {
		t.Errorf("diagnose = %+v, want 5 minutes ago from default-scheduler", report.Timeline)
	}
}
