// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package drift

import (
	"context"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/store"
)

// NewEngine - constructor

func TestNewDriftEngine(t *testing.T) {
	t.Parallel()

	cfg := DefaultDetectorConfig()
	e := NewEngine(nil, nil, nil, nil, cfg)
	if e == nil {
		t.Fatal("expected non-nil engine")
	}
	if len(e.detectors) != 6 {
		t.Errorf("default detectors = %d, want 6", len(e.detectors))
	}
	if e.running {
		t.Error("engine should not be running after construction")
	}
}

func TestNewDriftEngine_DetectorNames(t *testing.T) {
	t.Parallel()

	cfg := DefaultDetectorConfig()
	e := NewEngine(nil, nil, nil, nil, cfg)

	expected := []string{
		"operator-version",
		"helm-release",
		"crd-schema",
		"k8s-version-skew",
		"gitops-sync",
		"addon-presence",
	}
	for i, det := range e.detectors {
		if det.Name() != expected[i] {
			t.Errorf("detector[%d].Name() = %q, want %q", i, det.Name(), expected[i])
		}
	}
}

// AddDetector - appends custom detector

func TestAddDetector(t *testing.T) {
	t.Parallel()

	cfg := DefaultDetectorConfig()
	e := NewEngine(nil, nil, nil, nil, cfg)
	initial := len(e.detectors)

	e.AddDetector(&HelmReleaseDrift{})
	if len(e.detectors) != initial+1 {
		t.Errorf("after AddDetector: len = %d, want %d", len(e.detectors), initial+1)
	}
}

// selectDetectors - returns a copy of detectors

func TestSelectDetectors_ReturnsCopy(t *testing.T) {
	t.Parallel()

	cfg := DefaultDetectorConfig()
	e := NewEngine(nil, nil, nil, nil, cfg)
	policy := &store.DriftPolicy{Name: "test"}

	dets := e.selectDetectors(policy)
	if len(dets) != len(e.detectors) {
		t.Errorf("selectDetectors returned %d, want %d", len(dets), len(e.detectors))
	}

	// Modifying the copy should not affect the original.
	dets[0] = &HelmReleaseDrift{}
	if e.detectors[0].Name() != "operator-version" {
		t.Errorf("original detector[0] was mutated: %q", e.detectors[0].Name())
	}
}

// Stop - no-op when not running

func TestStop_NotRunning(t *testing.T) {
	t.Parallel()

	cfg := DefaultDetectorConfig()
	e := NewEngine(nil, nil, nil, nil, cfg)
	// Should not panic on stop when not started.
	e.Stop()
	if e.running {
		t.Error("engine should not be running after Stop")
	}
}

// sendAlerts - with mock notifier

type mockNotifier struct {
	alerts []store.AlertRecord
}

func (m *mockNotifier) Notify(_ context.Context, alert store.AlertRecord) error {
	m.alerts = append(m.alerts, alert)
	return nil
}

func TestSendAlerts_SkipsInfo(t *testing.T) {
	t.Parallel()

	notifier := &mockNotifier{}
	cfg := DefaultDetectorConfig()
	e := NewEngine(nil, nil, nil, notifier, cfg)

	policy := &store.DriftPolicy{ID: "p1", Name: "test-policy"}
	result := &store.DriftScanResult{
		ID: "r1",
		Findings: []store.DriftFinding{
			{Severity: SeverityInfo, Resource: "ConfigMap", Name: "cm1"},
			{Severity: SeverityWarning, Resource: "Deployment", Name: "dep1", SourceCluster: "ref", TargetCluster: "tgt1"},
			{Severity: SeverityCritical, Resource: "Secret", Name: "sec1", SourceCluster: "ref", TargetCluster: "tgt2"},
		},
	}

	e.sendAlerts(context.Background(), policy, result)

	// Only warning and critical should generate alerts; info is skipped.
	if len(notifier.alerts) != 2 {
		t.Fatalf("expected 2 alerts, got %d", len(notifier.alerts))
	}
	if notifier.alerts[0].Severity != SeverityWarning {
		t.Errorf("alert[0] severity = %q, want %q", notifier.alerts[0].Severity, SeverityWarning)
	}
	if notifier.alerts[1].Severity != SeverityCritical {
		t.Errorf("alert[1] severity = %q, want %q", notifier.alerts[1].Severity, SeverityCritical)
	}
	if notifier.alerts[0].PolicyRef != "p1" {
		t.Errorf("alert[0].PolicyRef = %q, want %q", notifier.alerts[0].PolicyRef, "p1")
	}
}

// NewScheduler - constructor

func TestNewScheduler(t *testing.T) {
	t.Parallel()

	cfg := DefaultDetectorConfig()
	e := NewEngine(nil, nil, nil, nil, cfg)
	s := NewScheduler(nil, e, e.logger)

	if s == nil {
		t.Fatal("expected non-nil scheduler")
	}
	if s.engine != e {
		t.Error("scheduler.engine should point to the engine")
	}
	if s.lastFired == nil {
		t.Error("lastFired map should be initialized")
	}
	if s.jobCh == nil {
		t.Error("jobCh should be initialized")
	}
}

// Engine Start/Stop lifecycle

func TestEngine_StartStop(t *testing.T) {
	t.Parallel()

	// Use a real store so scheduler.evaluate doesn't panic on nil.
	st, err := store.Open(t.TempDir(), store.WithRetentionTTL(store.DefaultRetentionTTL), store.WithPruneInterval(store.DefaultPruneInterval))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { st.Close() })

	cfg := DefaultDetectorConfig()
	e := NewEngine(nil, st, nil, nil, cfg)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Start should set running = true.
	e.Start(ctx)
	if !e.running {
		t.Error("engine should be running after Start")
	}
	if e.scheduler == nil {
		t.Error("scheduler should be non-nil after Start")
	}

	// Second Start should be a no-op.
	e.Start(ctx)

	// Stop should set running = false.
	cancel()
	e.Stop()
	if e.running {
		t.Error("engine should not be running after Stop")
	}
}

func TestEngine_Stop_WhenRunning(t *testing.T) {
	t.Parallel()

	st, err := store.Open(t.TempDir(), store.WithRetentionTTL(store.DefaultRetentionTTL), store.WithPruneInterval(store.DefaultPruneInterval))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { st.Close() })

	cfg := DefaultDetectorConfig()
	e := NewEngine(nil, st, nil, nil, cfg)

	ctx, cancel := context.WithCancel(context.Background())
	e.Start(ctx)
	cancel()
	e.Stop()

	// Verify double-stop is safe.
	e.Stop()
	if e.running {
		t.Error("engine should not be running after double Stop")
	}
}

// Scheduler Start/Stop lifecycle

func TestScheduler_StartStop(t *testing.T) {
	t.Parallel()

	st, err := store.Open(t.TempDir(), store.WithRetentionTTL(store.DefaultRetentionTTL), store.WithPruneInterval(store.DefaultPruneInterval))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { st.Close() })

	cfg := DefaultDetectorConfig()
	e := NewEngine(nil, st, nil, nil, cfg)
	s := NewScheduler(st, e, e.logger)

	ctx, cancel := context.WithCancel(context.Background())
	s.Start(ctx)

	// Cancel and stop should drain cleanly.
	cancel()
	s.Stop()
}

// Scheduler evaluate - with real store (empty policies)

func TestScheduler_Evaluate_Empty(t *testing.T) {
	t.Parallel()

	st, err := store.Open(t.TempDir(), store.WithRetentionTTL(store.DefaultRetentionTTL), store.WithPruneInterval(store.DefaultPruneInterval))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { st.Close() })

	cfg := DefaultDetectorConfig()
	e := NewEngine(nil, st, nil, nil, cfg)
	s := NewScheduler(st, e, e.logger)

	// evaluate with no policies should be a no-op.
	s.evaluate(context.Background(), time.Now())
}

func TestScheduler_Evaluate_SkipsManualOnly(t *testing.T) {
	t.Parallel()

	st, err := store.Open(t.TempDir(), store.WithRetentionTTL(store.DefaultRetentionTTL), store.WithPruneInterval(store.DefaultPruneInterval))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { st.Close() })

	// Create a policy with no schedule (manual-only).
	policy := &store.DriftPolicy{
		ID:               "p-manual",
		Name:             "Manual Only",
		ReferenceCluster: "ref",
		TargetClusters:   []string{"tgt"},
		Enabled:          true,
		Schedule:         "", // no cron schedule
	}
	if err := st.SaveDriftPolicy(policy); err != nil {
		t.Fatalf("SaveDriftPolicy: %v", err)
	}

	cfg := DefaultDetectorConfig()
	e := NewEngine(nil, st, nil, nil, cfg)
	s := NewScheduler(st, e, e.logger)

	// evaluate should skip the manual-only policy.
	s.evaluate(context.Background(), time.Now())
	// No job should be enqueued - channel should be empty.
	select {
	case <-s.jobCh:
		t.Error("no job should be enqueued for manual-only policy")
	default:
		// expected
	}
}

func TestScheduler_Evaluate_DeduplicatesSameMinute(t *testing.T) {
	t.Parallel()

	st, err := store.Open(t.TempDir(), store.WithRetentionTTL(store.DefaultRetentionTTL), store.WithPruneInterval(store.DefaultPruneInterval))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { st.Close() })

	// Create a policy with a "* * * * *" schedule (every minute).
	policy := &store.DriftPolicy{
		ID:               "p-every",
		Name:             "Every Minute",
		ReferenceCluster: "ref",
		TargetClusters:   []string{"tgt"},
		Enabled:          true,
		Schedule:         "* * * * *",
	}
	if err := st.SaveDriftPolicy(policy); err != nil {
		t.Fatalf("SaveDriftPolicy: %v", err)
	}

	cfg := DefaultDetectorConfig()
	e := NewEngine(nil, st, nil, nil, cfg)
	s := NewScheduler(st, e, e.logger)

	now := time.Date(2026, 6, 15, 12, 30, 0, 0, time.UTC)

	// First evaluate - should enqueue.
	s.evaluate(context.Background(), now)
	select {
	case job := <-s.jobCh:
		if job.Policy.ID != "p-every" {
			t.Errorf("job policy ID = %q, want %q", job.Policy.ID, "p-every")
		}
	default:
		t.Fatal("expected job to be enqueued on first evaluate")
	}

	// Second evaluate at same minute - should be deduplicated.
	s.evaluate(context.Background(), now.Add(30*time.Second))
	select {
	case <-s.jobCh:
		t.Error("should not enqueue duplicate in same minute")
	default:
		// expected
	}
}

// Ranges and ranges with steps

func TestCronFieldParse_RangeWithStep(t *testing.T) {
	t.Parallel()
	tests := []struct {
		part  string
		value int
		want  bool
	}{
		{"1-5", 3, true},
		{"1-5", 1, true},
		{"1-5", 5, true},
		{"1-5", 0, false},
		{"1-5", 6, false},
		{"10-20/3", 10, true},  // (10-10)%3 == 0
		{"10-20/3", 13, true},  // (13-10)%3 == 0
		{"10-20/3", 11, false}, // (11-10)%3 == 1
		{"10-20/3", 9, false},  // out of range
		{"10-20/3", 21, false}, // out of range
	}
	for _, tc := range tests {
		if got := fieldHas(t, tc.part, tc.value); got != tc.want {
			t.Errorf("minute %q has %d = %v, want %v", tc.part, tc.value, got, tc.want)
		}
	}
}
