// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"testing"
	"time"

	bolt "go.etcd.io/bbolt"
)

// The usage history of a cluster that hasn't been saved for a day, such as
// one removed from the kubeconfig, is deleted; history saved before the
// store noted when is kept for a day from the first sweep.
func TestUsageHistoryOfClustersNoLongerSampledIsDeleted(t *testing.T) {
	t.Parallel()
	s := openTestStore(t)
	now := time.Date(2026, 10, 6, 12, 0, 0, 0, time.UTC)
	if err := s.saveUsageHistory("removed", []byte("old"), now.Add(-25*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := s.saveUsageHistory("live", []byte("new"), now.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := s.db.Update(func(tx *bolt.Tx) error {
		return tx.Bucket(bucketUsageHistory).Put([]byte("legacy"), []byte("unnoted"))
	}); err != nil {
		t.Fatal(err)
	}

	if n, err := s.pruneUsageHistory(now); err != nil || n != 1 {
		t.Fatalf("pruned %d, %v; want 1", n, err)
	}
	for cluster, want := range map[string]string{"removed": "", "live": "new", "legacy": "unnoted"} {
		if got, err := s.LoadUsageHistory(cluster); err != nil || string(got) != want {
			t.Errorf("%s: %q, %v; want %q", cluster, got, err, want)
		}
	}
	if n, _ := s.pruneUsageHistory(now.Add(25 * time.Hour)); n != 2 {
		t.Errorf("a day later pruned %d, want live and legacy", n)
	}
}
