// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// timeline_handlers.go

func TestCategorizeEventReason(t *testing.T) {
	t.Parallel()
	tests := []struct {
		reason string
		want   string
	}{
		{"ImagePullBackOff", "image"},
		{"ErrImagePull", "image"},
		{"FailedScheduling", "lifecycle"}, // "scheduling" doesn't contain "schedule" as substring
		{"Scheduled", "scheduling"},       // "scheduled" contains "schedule"
		{"Preempted", "scheduling"},
		{"OOMKilled", "resources"},
		{"Evicted", "resources"},
		{"CrashLoopBackOff", "crash"},
		{"BackOff", "crash"},
		{"ScaledUp", "scaling"},
		{"SuccessfulRescale", "scaling"},
		{"FailedMount", "storage"},
		{"FailedAttachVolume", "storage"},
		{"NetworkNotReady", "network"},
		{"DNSConfigForming", "network"},
		{"UnhealthyPod", "health"},
		{"ProbeWarning", "health"},
		{"Killing", "lifecycle"},
		{"Started", "lifecycle"},
		{"Created", "lifecycle"},
		{"SomethingUnknown", "lifecycle"}, // default
	}
	for _, tc := range tests {
		t.Run(tc.reason, func(t *testing.T) {
			if got := categorizeEventReason(tc.reason); got != tc.want {
				t.Errorf("categorizeEventReason(%q) = %q, want %q", tc.reason, got, tc.want)
			}
		})
	}
}

func TestEventTimestamp(t *testing.T) {
	t.Parallel()

	now := time.Now()
	earlier := now.Add(-1 * time.Hour)
	earliest := now.Add(-2 * time.Hour)

	tests := []struct {
		name string
		ev   *corev1.Event
		want time.Time
	}{
		{
			name: "prefers LastTimestamp",
			ev: &corev1.Event{
				LastTimestamp: metav1.NewTime(now),
				EventTime:     metav1.NewMicroTime(earlier),
				ObjectMeta:    metav1.ObjectMeta{CreationTimestamp: metav1.NewTime(earliest)},
			},
			want: now,
		},
		{
			name: "falls back to EventTime",
			ev: &corev1.Event{
				EventTime:  metav1.NewMicroTime(earlier),
				ObjectMeta: metav1.ObjectMeta{CreationTimestamp: metav1.NewTime(earliest)},
			},
			want: earlier,
		},
		{
			name: "falls back to CreationTimestamp",
			ev: &corev1.Event{
				ObjectMeta: metav1.ObjectMeta{CreationTimestamp: metav1.NewTime(earliest)},
			},
			want: earliest,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := eventTimestamp(tc.ev)
			if !got.Equal(tc.want) {
				t.Errorf("eventTimestamp() = %v, want %v", got, tc.want)
			}
		})
	}
}
