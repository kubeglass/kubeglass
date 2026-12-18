// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"testing"
	"time"
)

// TestPolicy_CRUD tests the full create/read/update/delete lifecycle.
func TestPolicy_CRUD(t *testing.T) {
	t.Parallel()
	s := openTestStore(t)

	// Create.
	policy := &DriftPolicy{
		Name:             "production-deployments",
		Description:      "Compare deployments across prod clusters",
		ReferenceCluster: "prod-us-east",
		TargetClusters:   []string{"prod-eu-west", "prod-ap-south"},
		ResourceSelectors: []ResourceSelector{
			{Group: "apps", Version: "v1", Resource: "deployments"},
		},
		SeverityOverrides: map[string]string{
			"spec.replicas": "critical",
		},
		SkipFields: []string{"metadata.annotations"},
		Schedule:   "0 */6 * * *",
		Enabled:    true,
	}

	if err := s.SaveDriftPolicy(policy); err != nil {
		t.Fatalf("SaveDriftPolicy (create): %v", err)
	}
	if policy.ID == "" {
		t.Fatal("ID was not populated after create")
	}
	if policy.CreatedAt.IsZero() {
		t.Fatal("CreatedAt was not set on create")
	}
	if policy.UpdatedAt.IsZero() {
		t.Fatal("UpdatedAt was not set on create")
	}
	originalCreatedAt := policy.CreatedAt

	// Read by ID.
	got, err := s.GetDriftPolicy(policy.ID)
	if err != nil {
		t.Fatalf("GetDriftPolicy: %v", err)
	}
	if got == nil {
		t.Fatal("GetDriftPolicy returned nil")
	}
	if got.Name != "production-deployments" {
		t.Errorf("Name = %q, want %q", got.Name, "production-deployments")
	}
	if len(got.SeverityOverrides) != 1 {
		t.Errorf("len(SeverityOverrides) = %d, want 1", len(got.SeverityOverrides))
	}

	// Update - should preserve CreatedAt.
	time.Sleep(time.Millisecond) // ensure UpdatedAt differs
	policy.Description = "Updated description"
	if err := s.SaveDriftPolicy(policy); err != nil {
		t.Fatalf("SaveDriftPolicy (update): %v", err)
	}

	updated, _ := s.GetDriftPolicy(policy.ID)
	if updated.Description != "Updated description" {
		t.Errorf("Description = %q, want %q", updated.Description, "Updated description")
	}
	if !updated.CreatedAt.Equal(originalCreatedAt) {
		t.Errorf("CreatedAt changed on update: %v -> %v", originalCreatedAt, updated.CreatedAt)
	}

	// Delete.
	if err := s.DeleteDriftPolicy(policy.ID); err != nil {
		t.Fatalf("DeleteDriftPolicy: %v", err)
	}
	deleted, _ := s.GetDriftPolicy(policy.ID)
	if deleted != nil {
		t.Fatal("policy should be nil after deletion")
	}
}

// TestPolicy_GetNotFound verifies nil return for missing policy.
func TestPolicy_GetNotFound(t *testing.T) {
	t.Parallel()
	s := openTestStore(t)

	got, err := s.GetDriftPolicy("nonexistent")
	if err != nil {
		t.Fatalf("GetDriftPolicy: %v", err)
	}
	if got != nil {
		t.Fatalf("expected nil, got %v", got)
	}
}

// TestPolicy_List verifies listing and sort order.
func TestPolicy_List(t *testing.T) {
	t.Parallel()
	s := openTestStore(t)

	names := []string{"charlie", "alpha", "bravo"}
	for _, name := range names {
		p := &DriftPolicy{Name: name, Enabled: true}
		if err := s.SaveDriftPolicy(p); err != nil {
			t.Fatalf("SaveDriftPolicy(%q): %v", name, err)
		}
	}

	all, err := s.ListDriftPolicies()
	if err != nil {
		t.Fatalf("ListDriftPolicies: %v", err)
	}
	if len(all) != 3 {
		t.Fatalf("expected 3 policies, got %d", len(all))
	}
	// Should be sorted by name.
	if all[0].Name != "alpha" || all[1].Name != "bravo" || all[2].Name != "charlie" {
		t.Errorf("unexpected order: %q, %q, %q", all[0].Name, all[1].Name, all[2].Name)
	}
}

// TestPolicy_ListEnabled verifies the enabled filter.
func TestPolicy_ListEnabled(t *testing.T) {
	t.Parallel()
	s := openTestStore(t)

	for _, tc := range []struct {
		name    string
		enabled bool
	}{
		{"enabled-1", true},
		{"disabled-1", false},
		{"enabled-2", true},
	} {
		p := &DriftPolicy{Name: tc.name, Enabled: tc.enabled}
		if err := s.SaveDriftPolicy(p); err != nil {
			t.Fatalf("SaveDriftPolicy(%q): %v", tc.name, err)
		}
	}

	enabled, err := s.ListEnabledPolicies()
	if err != nil {
		t.Fatalf("ListEnabledPolicies: %v", err)
	}
	if len(enabled) != 2 {
		t.Fatalf("expected 2 enabled policies, got %d", len(enabled))
	}
	for _, p := range enabled {
		if !p.Enabled {
			t.Errorf("policy %q should be enabled", p.Name)
		}
	}
}

// TestPolicy_ListEmpty verifies empty slice return.
func TestPolicy_ListEmpty(t *testing.T) {
	t.Parallel()
	s := openTestStore(t)

	all, err := s.ListDriftPolicies()
	if err != nil {
		t.Fatalf("ListDriftPolicies: %v", err)
	}
	if all == nil {
		t.Fatal("ListDriftPolicies returned nil, expected empty slice")
	}
	if len(all) != 0 {
		t.Fatalf("expected 0 policies, got %d", len(all))
	}
}

// TestPolicy_DeleteNonExistent is a no-op.
func TestPolicy_DeleteNonExistent(t *testing.T) {
	t.Parallel()
	s := openTestStore(t)

	if err := s.DeleteDriftPolicy("does-not-exist"); err != nil {
		t.Fatalf("DeleteDriftPolicy of non-existent ID should be no-op, got: %v", err)
	}
}
