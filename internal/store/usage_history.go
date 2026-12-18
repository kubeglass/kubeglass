// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"time"

	bolt "go.etcd.io/bbolt"
)

// The usage history keeps what internal/metrics samples from metrics-server,
// one value per cluster: the encoded history, which is never more than a
// day old. usage_history_saved notes when each was saved, so the history
// of a cluster that is no longer sampled (gone from the kubeconfig, or
// not used for a day) is deleted once none of it can be shown.

// usageHistoryRetention is how long saved usage history is kept without
// being saved again: what it holds is at most a day old
// (metrics.HistoryRetention).
const usageHistoryRetention = 24 * time.Hour

// SaveUsageHistory replaces cluster's saved usage history with data.
func (s *Store) SaveUsageHistory(cluster string, data []byte) error {
	return s.saveUsageHistory(cluster, data, time.Now())
}

func (s *Store) saveUsageHistory(cluster string, data []byte, at time.Time) error {
	return s.db.Update(func(tx *bolt.Tx) error {
		if err := tx.Bucket(bucketUsageHistory).Put([]byte(cluster), data); err != nil {
			return err
		}
		return tx.Bucket(bucketUsageHistorySaved).Put([]byte(cluster), []byte(at.UTC().Format(time.RFC3339Nano)))
	})
}

// LoadUsageHistory returns cluster's saved usage history, or nil.
func (s *Store) LoadUsageHistory(cluster string) ([]byte, error) {
	var out []byte
	err := s.db.View(func(tx *bolt.Tx) error {
		if v := tx.Bucket(bucketUsageHistory).Get([]byte(cluster)); v != nil {
			out = append([]byte(nil), v...)
		}
		return nil
	})
	return out, err
}

// pruneUsageHistory deletes the usage history of clusters last saved
// before now less usageHistoryRetention. History saved by versions that
// didn't note when counts as saved now.
func (s *Store) pruneUsageHistory(now time.Time) (int, error) {
	cutoff := now.Add(-usageHistoryRetention)
	pruned := 0
	err := s.db.Update(func(tx *bolt.Tx) error {
		history, saved := tx.Bucket(bucketUsageHistory), tx.Bucket(bucketUsageHistorySaved)
		var old, unnoted [][]byte
		_ = history.ForEach(func(k, _ []byte) error {
			v := saved.Get(k)
			at, err := time.Parse(time.RFC3339Nano, string(v))
			switch {
			case v == nil || err != nil:
				unnoted = append(unnoted, append([]byte(nil), k...))
			case at.Before(cutoff):
				old = append(old, append([]byte(nil), k...))
			}
			return nil
		})
		for _, k := range old {
			if err := history.Delete(k); err != nil {
				return err
			}
			if err := saved.Delete(k); err != nil {
				return err
			}
		}
		for _, k := range unnoted {
			if err := saved.Put(k, []byte(now.UTC().Format(time.RFC3339Nano))); err != nil {
				return err
			}
		}
		pruned = len(old)
		return nil
	})
	return pruned, err
}
