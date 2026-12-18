// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"testing"
	"time"
)

// driftResult returns the saved result with id, or nil.
func driftResult(t *testing.T, s *Store, id string) *DriftScanResult {
	t.Helper()
	all, err := s.ListDriftResults(ListDriftResultsOptions{})
	if err != nil {
		t.Fatalf("ListDriftResults: %v", err)
	}
	for _, r := range all {
		if r.ID == id {
			return r
		}
	}
	return nil
}

// helper to open a fresh store for testing.
func openTestStore(t *testing.T) *Store {
	t.Helper()
	s, err := Open(t.TempDir(),
		WithRetentionTTL(DefaultRetentionTTL),
		WithPruneInterval(DefaultPruneInterval),
	)
	if err != nil {
		t.Fatalf("Open returned error: %v", err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

// TestDriftResult_SaveAndGet tests basic save and reading it back.
func TestDriftResult_SaveAndGet(t *testing.T) {
	t.Parallel()
	s := openTestStore(t)

	result := &DriftScanResult{
		ReferenceCluster: "prod-us-east",
		TargetClusters:   []string{"prod-eu-west", "prod-ap-south"},
		Findings: []DriftFinding{
			{
				Resource:      "apps/v1/deployments",
				Name:          "nginx",
				Namespace:     "default",
				Severity:      "warning",
				SourceCluster: "prod-us-east",
				TargetCluster: "prod-eu-west",
				Differences: []FieldDiff{
					{Path: "spec.replicas", Type: "changed", SourceValue: 3, TargetValue: 2},
				},
			},
		},
		Summary: DriftResultSummary{
			Warning:        1,
			TotalResources: 1,
			TotalClusters:  2,
		},
	}

	if err := s.SaveDriftResult(result); err != nil {
		t.Fatalf("SaveDriftResult: %v", err)
	}

	// ID and timestamp should have been auto-populated.
	if result.ID == "" {
		t.Fatal("ID was not populated after save")
	}
	if result.Timestamp.IsZero() {
		t.Fatal("Timestamp was not populated after save")
	}

	got := driftResult(t, s, result.ID)
	if got == nil {
		t.Fatal("the saved result isn't listed")
	}
	if got.ReferenceCluster != "prod-us-east" {
		t.Errorf("ReferenceCluster = %q, want %q", got.ReferenceCluster, "prod-us-east")
	}
	if len(got.Findings) != 1 {
		t.Errorf("len(Findings) = %d, want 1", len(got.Findings))
	}
	if got.Summary.Warning != 1 {
		t.Errorf("Summary.Warning = %d, want 1", got.Summary.Warning)
	}
}

// TestDriftResult_ListTimeRange tests listing with Since/Until filters.
func TestDriftResult_ListTimeRange(t *testing.T) {
	t.Parallel()
	s := openTestStore(t)

	now := time.Now().UTC()

	// Create 5 results with different timestamps.
	for i := 0; i < 5; i++ {
		r := &DriftScanResult{
			Timestamp:        now.Add(time.Duration(i) * time.Hour),
			ReferenceCluster: "ref",
			TargetClusters:   []string{"target"},
		}
		if err := s.SaveDriftResult(r); err != nil {
			t.Fatalf("SaveDriftResult[%d]: %v", i, err)
		}
	}

	// List all.
	all, err := s.ListDriftResults(ListDriftResultsOptions{})
	if err != nil {
		t.Fatalf("ListDriftResults (all): %v", err)
	}
	if len(all) != 5 {
		t.Fatalf("expected 5 results, got %d", len(all))
	}

	// Verify descending order (newest first).
	for i := 1; i < len(all); i++ {
		if all[i].Timestamp.After(all[i-1].Timestamp) {
			t.Fatalf("results not in descending order at index %d", i)
		}
	}

	// List with Since filter - should exclude the first 2 (oldest).
	since := now.Add(2 * time.Hour)
	filtered, err := s.ListDriftResults(ListDriftResultsOptions{Since: since})
	if err != nil {
		t.Fatalf("ListDriftResults (since): %v", err)
	}
	if len(filtered) != 3 {
		t.Fatalf("expected 3 results with Since filter, got %d", len(filtered))
	}

	// List with Limit.
	limited, err := s.ListDriftResults(ListDriftResultsOptions{Limit: 2})
	if err != nil {
		t.Fatalf("ListDriftResults (limit): %v", err)
	}
	if len(limited) != 2 {
		t.Fatalf("expected 2 results with Limit=2, got %d", len(limited))
	}
}

// TestDriftResult_ListByPolicyRef tests filtering by PolicyRef.
func TestDriftResult_ListByPolicyRef(t *testing.T) {
	t.Parallel()
	s := openTestStore(t)

	// Save results with different policy refs.
	for _, policyRef := range []string{"policy-a", "policy-b", "policy-a", ""} {
		r := &DriftScanResult{
			PolicyRef:        policyRef,
			ReferenceCluster: "ref",
			TargetClusters:   []string{"target"},
		}
		if err := s.SaveDriftResult(r); err != nil {
			t.Fatalf("SaveDriftResult: %v", err)
		}
	}

	results, err := s.ListDriftResults(ListDriftResultsOptions{PolicyRef: "policy-a"})
	if err != nil {
		t.Fatalf("ListDriftResults: %v", err)
	}
	if len(results) != 2 {
		t.Fatalf("expected 2 results for policy-a, got %d", len(results))
	}
}

// TestDriftResult_ListEmpty verifies that ListDriftResults returns an empty
// slice (not nil) when the store is empty.
func TestDriftResult_ListEmpty(t *testing.T) {
	t.Parallel()
	s := openTestStore(t)

	results, err := s.ListDriftResults(ListDriftResultsOptions{})
	if err != nil {
		t.Fatalf("ListDriftResults: %v", err)
	}
	if results == nil {
		t.Fatal("ListDriftResults returned nil, expected empty slice")
	}
	if len(results) != 0 {
		t.Fatalf("expected 0 results, got %d", len(results))
	}
}

// TestDriftResult_Pruning tests TTL-based auto-pruning.
func TestDriftResult_Pruning(t *testing.T) {
	t.Parallel()
	s := openTestStore(t)

	now := time.Now().UTC()

	// Create an old result (40 days ago) and a recent one (1 hour ago).
	old := &DriftScanResult{
		Timestamp:        now.Add(-40 * 24 * time.Hour),
		ReferenceCluster: "ref",
		TargetClusters:   []string{"target"},
	}
	recent := &DriftScanResult{
		Timestamp:        now.Add(-1 * time.Hour),
		ReferenceCluster: "ref",
		TargetClusters:   []string{"target"},
	}
	if err := s.SaveDriftResult(old); err != nil {
		t.Fatalf("SaveDriftResult (old): %v", err)
	}
	if err := s.SaveDriftResult(recent); err != nil {
		t.Fatalf("SaveDriftResult (recent): %v", err)
	}

	// Run pruning with the store's default TTL (30 days).
	cutoff := now.Add(-s.ttl)
	pruned, err := s.pruneDriftResults(cutoff)
	if err != nil {
		t.Fatalf("pruneDriftResults: %v", err)
	}
	if pruned != 1 {
		t.Fatalf("expected 1 pruned entry, got %d", pruned)
	}

	// Old result should be gone.
	if driftResult(t, s, old.ID) != nil {
		t.Fatal("old result should have been pruned")
	}

	// Recent result should still exist.
	if driftResult(t, s, recent.ID) == nil {
		t.Fatal("recent result should not have been pruned")
	}
}

// TestDriftResult_PruningWithCustomTTL verifies that per-result TTL override
// is respected during pruning.
func TestDriftResult_PruningWithCustomTTL(t *testing.T) {
	t.Parallel()
	s := openTestStore(t)

	now := time.Now().UTC()

	// Result with custom TTL of 90 days, timestamp 35 days ago.
	// Default TTL (30 days) would prune it, but custom TTL should keep it.
	customTTL := &DriftScanResult{
		Timestamp:        now.Add(-35 * 24 * time.Hour),
		ReferenceCluster: "ref",
		TargetClusters:   []string{"target"},
		TTL:              90 * 24 * time.Hour,
	}
	if err := s.SaveDriftResult(customTTL); err != nil {
		t.Fatalf("SaveDriftResult: %v", err)
	}

	cutoff := now.Add(-s.ttl) // 30-day cutoff
	pruned, err := s.pruneDriftResults(cutoff)
	if err != nil {
		t.Fatalf("pruneDriftResults: %v", err)
	}
	if pruned != 0 {
		t.Fatalf("expected 0 pruned (custom TTL should protect), got %d", pruned)
	}

	if driftResult(t, s, customTTL.ID) == nil {
		t.Fatal("result with custom TTL should not have been pruned")
	}
}

// TestDriftResultKey_Roundtrip verifies the key encoding/parsing.
func TestDriftResultKey_Roundtrip(t *testing.T) {
	t.Parallel()

	ts := time.Date(2026, 3, 5, 12, 30, 0, 123456789, time.UTC)
	id := "test-uuid-123"

	key := driftResultKey(ts, id)
	got, ok := parseDriftResultKeyTimestamp(key)
	if !ok {
		t.Fatal("parseDriftResultKeyTimestamp returned false")
	}
	if !got.Equal(ts) {
		t.Errorf("parsed timestamp = %v, want %v", got, ts)
	}
}
