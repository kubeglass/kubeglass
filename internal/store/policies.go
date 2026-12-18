// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"encoding/json"
	"fmt"
	"sort"
	"time"

	"github.com/google/uuid"
	bolt "go.etcd.io/bbolt"
)

// DriftPolicy defines a user-created rule for automated drift detection.
// It specifies which resources to compare, the reference and target clusters,
// severity overrides, skip fields, a cron schedule, and an enabled flag.
//
// Policies are stored in the drift_policies bucket keyed by ID. The
// number of policies is expected to be small (typically <100), so full
// bucket scans for listing and name lookups are acceptable.
type DriftPolicy struct {
	ID string `json:"id"`

	// Name is a human-readable, unique name for the policy.
	Name string `json:"name"`

	// Description is an optional longer description of the policy's purpose.
	Description string `json:"description,omitempty"`

	// ResourceSelectors defines which Kubernetes resources this policy
	// applies to. Each selector specifies a GVR, optional namespaces,
	// and an optional label selector.
	ResourceSelectors []ResourceSelector `json:"resourceSelectors"`

	// ReferenceCluster is the kubeconfig context name of the cluster used
	// as the source of truth.
	ReferenceCluster string `json:"referenceCluster"`

	// TargetClusters is the list of kubeconfig context names to compare
	// against the reference cluster.
	TargetClusters []string `json:"targetClusters"`

	// SeverityOverrides maps field paths to severity levels. When a diff
	// is found at a matching field path, the default severity is overridden
	// with the specified value. Keys are dot-notation paths (e.g.
	// "spec.replicas"), values are "critical", "warning", or "info".
	SeverityOverrides map[string]string `json:"severityOverrides,omitempty"`

	// SkipFields is a list of field paths to ignore during comparison.
	// These extend the default skip fields (metadata.resourceVersion, etc.)
	// defined in the cross-cluster diff handlers.
	SkipFields []string `json:"skipFields,omitempty"`

	// Schedule is a cron expression defining when this policy should run.
	// Uses standard 5-field cron syntax (minute, hour, day-of-month, month,
	// day-of-week). Empty means the policy is only triggered manually.
	Schedule string `json:"schedule,omitempty"`

	// Enabled controls whether the policy is active. Disabled policies are
	// not executed by the scheduler but are retained in the database.
	Enabled bool `json:"enabled"`

	// CreatedAt is when the policy was first created. Immutable after creation.
	CreatedAt time.Time `json:"createdAt"`

	// UpdatedAt is when the policy was last modified.
	UpdatedAt time.Time `json:"updatedAt"`
}

// ResourceSelector identifies a set of Kubernetes resources by GVR,
// namespace, and label selector.
type ResourceSelector struct {
	// Group is the API group (e.g. "apps", "" for core).
	Group string `json:"group"`

	Version string `json:"version"`

	// Resource is the resource type (e.g. "deployments").
	Resource string `json:"resource"`

	// Namespaces limits the selector to specific namespaces. Empty means
	// all namespaces.
	Namespaces []string `json:"namespaces,omitempty"`

	// LabelSelector is an optional Kubernetes label selector string
	// (e.g. "app=nginx,env=prod").
	LabelSelector string `json:"labelSelector,omitempty"`
}

// SaveDriftPolicy creates or updates a drift policy. On creation (ID is empty),
// a new UUID and CreatedAt timestamp are assigned. UpdatedAt is always set to
// the current time on every save.
func (s *Store) SaveDriftPolicy(policy *DriftPolicy) error {
	now := time.Now().UTC()

	if policy.ID == "" {
		policy.ID = uuid.New().String()
		policy.CreatedAt = now
	}
	policy.UpdatedAt = now

	data, err := json.Marshal(policy)
	if err != nil {
		return fmt.Errorf("marshal drift policy %s: %w", policy.ID, err)
	}

	return s.db.Update(func(tx *bolt.Tx) error {
		b := tx.Bucket(bucketDriftPolicies)

		// On update, preserve the original CreatedAt.
		existing := b.Get([]byte(policy.ID))
		if existing != nil {
			var old DriftPolicy
			if err := json.Unmarshal(existing, &old); err == nil {
				policy.CreatedAt = old.CreatedAt
				// Re-marshal with the preserved CreatedAt.
				data, err = json.Marshal(policy)
				if err != nil {
					return fmt.Errorf("re-marshal drift policy %s: %w", policy.ID, err)
				}
			}
		}

		return b.Put([]byte(policy.ID), data)
	})
}

// GetDriftPolicy retrieves a drift policy by its ID.
// Returns (nil, nil) if not found.
func (s *Store) GetDriftPolicy(id string) (*DriftPolicy, error) {
	var policy *DriftPolicy

	err := s.db.View(func(tx *bolt.Tx) error {
		b := tx.Bucket(bucketDriftPolicies)
		data := b.Get([]byte(id))
		if data == nil {
			return nil // not found
		}
		policy = &DriftPolicy{}
		return json.Unmarshal(data, policy)
	})

	return policy, err
}

// ListDriftPolicies returns all drift policies, sorted by name ascending.
func (s *Store) ListDriftPolicies() ([]*DriftPolicy, error) {
	var results []*DriftPolicy

	err := s.db.View(func(tx *bolt.Tx) error {
		b := tx.Bucket(bucketDriftPolicies)
		return b.ForEach(func(k, v []byte) error {
			var p DriftPolicy
			if err := json.Unmarshal(v, &p); err != nil {
				return nil //nolint:nilerr // skip corrupt entries
			}
			results = append(results, &p)
			return nil
		})
	})
	if err != nil {
		return nil, err
	}

	// Sort by name for deterministic output.
	sort.Slice(results, func(i, j int) bool {
		return results[i].Name < results[j].Name
	})

	// Never return nil - return empty slice for consistent JSON serialization.
	if results == nil {
		results = []*DriftPolicy{}
	}

	return results, nil
}

// ListEnabledPolicies returns all drift policies with Enabled == true,
// sorted by name ascending. This is used by the scheduler to determine
// which policies should be executed.
func (s *Store) ListEnabledPolicies() ([]*DriftPolicy, error) {
	all, err := s.ListDriftPolicies()
	if err != nil {
		return nil, err
	}

	var enabled []*DriftPolicy
	for _, p := range all {
		if p.Enabled {
			enabled = append(enabled, p)
		}
	}

	if enabled == nil {
		enabled = []*DriftPolicy{}
	}

	return enabled, nil
}

// DeleteDriftPolicy removes a drift policy by ID.
// No-op if the policy does not exist.
func (s *Store) DeleteDriftPolicy(id string) error {
	return s.db.Update(func(tx *bolt.Tx) error {
		b := tx.Bucket(bucketDriftPolicies)
		return b.Delete([]byte(id))
	})
}
