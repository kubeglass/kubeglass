// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"
	bolt "go.etcd.io/bbolt"
)

// DriftScanResult represents the persistent record of a single drift
// detection scan. It captures which clusters were compared, what differences
// were found, and summary statistics.
//
// Results are stored with a composite key (timestamp + ID) for natural
// time-ordering and efficient range queries via bbolt cursors.
type DriftScanResult struct {
	ID string `json:"id"`

	// Timestamp is when the scan was executed.
	Timestamp time.Time `json:"timestamp"`

	// PolicyRef is the optional ID of the DriftPolicy that triggered this
	// scan. Empty for ad-hoc scans.
	PolicyRef string `json:"policyRef,omitempty"`

	// ReferenceCluster is the kubeconfig context name of the cluster used
	// as the source of truth.
	ReferenceCluster string `json:"referenceCluster"`

	// TargetClusters is the list of kubeconfig context names compared
	// against the reference cluster.
	TargetClusters []string `json:"targetClusters"`

	// Findings is the list of individual drift items discovered during
	// the scan. Each item represents a resource-level difference between
	// the reference and a target cluster.
	Findings []DriftFinding `json:"findings"`

	// Summary holds aggregate counts of the scan findings.
	Summary DriftResultSummary `json:"summary"`

	// Unscanned are the target clusters the scan couldn't scan, as when
	// the request that ran it had no time left, so their findings are
	// missing from Findings.
	Unscanned []DriftUnscanned `json:"unscanned,omitempty"`

	// TTL is an optional per-result override for the retention period.
	// Zero means use the store's global default.
	TTL time.Duration `json:"ttl,omitempty"`
}

// DriftUnscanned is a target cluster a drift scan didn't scan, and why.
type DriftUnscanned struct {
	Cluster string `json:"cluster"`
	Reason  string `json:"reason"`
}

// DriftFinding represents a single resource-level difference found during
// a drift scan. This is the persistence-layer representation, decoupled
// from the API response types in internal/api to avoid circular imports.
type DriftFinding struct {
	// Resource is the GVR string, e.g. "apps/v1/deployments".
	Resource string `json:"resource"`

	// Name is the resource name.
	Name string `json:"name"`

	// Namespace is the resource namespace (empty for cluster-scoped resources).
	Namespace string `json:"namespace,omitempty"`

	// Severity is the drift severity: "critical", "warning", or "info".
	Severity string `json:"severity"`

	// SourceCluster is the reference cluster context name.
	SourceCluster string `json:"sourceCluster"`

	// TargetCluster is the target cluster context name.
	TargetCluster string `json:"targetCluster"`

	// Differences is the list of field-level differences for this resource.
	Differences []FieldDiff `json:"differences"`
}

// FieldDiff represents a single field-level difference between two versions
// of a resource across clusters.
type FieldDiff struct {
	// Path is the JSON path to the differing field (e.g. "spec.replicas").
	Path string `json:"path"`

	// Type is the kind of difference: "added", "removed", or "changed".
	Type string `json:"type"`

	// SourceValue is the value in the reference cluster.
	SourceValue any `json:"sourceValue,omitempty"`

	// TargetValue is the value in the target cluster.
	TargetValue any `json:"targetValue,omitempty"`
}

// DriftResultSummary groups aggregate counts for a drift scan result.
type DriftResultSummary struct {
	Critical       int `json:"critical"`
	Warning        int `json:"warning"`
	Info           int `json:"info"`
	TotalResources int `json:"totalResources"`
	TotalClusters  int `json:"totalClusters"`
}

// driftResultKey builds the composite bbolt key for a drift result:
//
//	<RFC3339Nano timestamp>_<UUID>
//
// RFC3339Nano sorts lexicographically in chronological order, so
// efficient time-range queries via bbolt cursor Seek().
func driftResultKey(timestamp time.Time, id string) []byte {
	return []byte(timestamp.UTC().Format(time.RFC3339Nano) + "_" + id)
}

// parseDriftResultKeyTimestamp extracts the timestamp portion from a composite
// drift result key. Returns zero-time and false if parsing fails.
func parseDriftResultKeyTimestamp(key []byte) (time.Time, bool) {
	s := string(key)
	// Find the separator between timestamp and ID.
	for i := len(s) - 1; i >= 0; i-- {
		if s[i] == '_' {
			t, err := time.Parse(time.RFC3339Nano, s[:i])
			if err != nil {
				return time.Time{}, false
			}
			return t, true
		}
	}
	return time.Time{}, false
}

// SaveDriftResult persists a drift scan result, keyed by timestamp and ID.
// If the result has no ID, a new UUID is generated. The timestamp is set
// to now if zero.
func (s *Store) SaveDriftResult(result *DriftScanResult) error {
	if result.ID == "" {
		result.ID = uuid.New().String()
	}
	if result.Timestamp.IsZero() {
		result.Timestamp = time.Now().UTC()
	}

	data, err := json.Marshal(result)
	if err != nil {
		return fmt.Errorf("marshal drift result %s: %w", result.ID, err)
	}

	compositeKey := driftResultKey(result.Timestamp, result.ID)

	return s.db.Update(func(tx *bolt.Tx) error {
		if err := tx.Bucket(bucketDriftResults).Put(compositeKey, data); err != nil {
			return fmt.Errorf("put drift result %s: %w", result.ID, err)
		}
		return nil
	})
}

// ListDriftResultsOptions controls filtering and pagination for
// [Store.ListDriftResults].
type ListDriftResultsOptions struct {
	// Since limits results to those with Timestamp >= Since.
	Since time.Time

	// Until limits results to those with Timestamp <= Until.
	Until time.Time

	// PolicyRef filters by the originating policy ID. Empty means no filter.
	PolicyRef string

	// Limit is the maximum number of results to return. Zero means no limit.
	Limit int

	// Offset is the number of matching results to skip before collecting.
	Offset int
}

// ListDriftResults returns drift scan results matching the given options,
// ordered by timestamp descending (newest first). Uses bbolt cursor Seek()
// for efficient time-range queries.
func (s *Store) ListDriftResults(opts ListDriftResultsOptions) ([]*DriftScanResult, error) {
	var results []*DriftScanResult

	err := s.db.View(func(tx *bolt.Tx) error {
		b := tx.Bucket(bucketDriftResults)
		c := b.Cursor()

		// Determine the starting seek position.
		var k, v []byte
		if !opts.Until.IsZero() {
			// Seek to the key just past Until and work backward.
			seekKey := []byte(opts.Until.UTC().Format(time.RFC3339Nano) + "_\xff")
			k, _ = c.Seek(seekKey)
			if k == nil {
				// Past end of bucket - start from last entry.
				k, v = c.Last()
			} else {
				// Seek may land on a key > seekKey; move back one.
				k, v = c.Prev()
			}
		} else {
			// No upper bound - start from the most recent entry.
			k, v = c.Last()
		}

		skipped := 0
		for ; k != nil; k, v = c.Prev() {
			// Parse timestamp from key for range checking.
			ts, ok := parseDriftResultKeyTimestamp(k)
			if !ok {
				continue // skip malformed keys
			}

			// Lower bound check.
			if !opts.Since.IsZero() && ts.Before(opts.Since) {
				break // all remaining entries are older
			}

			var result DriftScanResult
			if err := json.Unmarshal(v, &result); err != nil {
				continue // skip corrupt entries
			}

			// Policy ref filter.
			if opts.PolicyRef != "" && result.PolicyRef != opts.PolicyRef {
				continue
			}

			// Offset handling.
			if skipped < opts.Offset {
				skipped++
				continue
			}

			results = append(results, &result)

			// Limit handling.
			if opts.Limit > 0 && len(results) >= opts.Limit {
				break
			}
		}

		return nil
	})
	if err != nil {
		return nil, err
	}

	// Never return nil - return empty slice for consistent JSON serialization.
	if results == nil {
		results = []*DriftScanResult{}
	}

	return results, nil
}

// pruneDriftResults removes drift scan results older than the cutoff time.
// It iterates the bucket, which is sorted by timestamp. Entries with a
// per-result TTL override that is still valid are skipped.
//
// Returns the number of entries deleted.
func (s *Store) pruneDriftResults(cutoff time.Time) (int, error) {
	cutoffKey := []byte(cutoff.UTC().Format(time.RFC3339Nano))
	pruned := 0

	err := s.db.Update(func(tx *bolt.Tx) error {
		primary := tx.Bucket(bucketDriftResults)
		c := primary.Cursor()

		// Delete in batches of 1000 to avoid unbounded memory growth when
		// there are hundreds of thousands of expired results. The cursor
		// is safe to iterate after deleting the current key.
		const pruneBatchSize = 1000
		for {
			var batch [][]byte

			for k, v := c.First(); k != nil; k, v = c.Next() {
				if string(k) >= string(cutoffKey) {
					break
				}

				var result DriftScanResult
				if err := json.Unmarshal(v, &result); err == nil && result.TTL > 0 {
					resultCutoff := time.Now().Add(-result.TTL)
					if result.Timestamp.After(resultCutoff) {
						continue
					}
				}

				batch = append(batch, append([]byte{}, k...))

				if len(batch) >= pruneBatchSize {
					break
				}
			}

			if len(batch) == 0 {
				break
			}

			for _, key := range batch {
				if err := primary.Delete(key); err != nil {
					return fmt.Errorf("prune drift result: %w", err)
				}
				pruned++
			}
		}

		return nil
	})

	return pruned, err
}
