// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"bytes"
	"fmt"
	"slices"
	"strconv"
	"time"

	bolt "go.etcd.io/bbolt"
)

// The change log keeps what internal/changes records, per cluster, so the
// history outlives a restart: the changes people and tools made in one
// bucket, the automatic ones in another, so that a controller's churn
// can't push the others out. Keys are cluster, NUL, the time as 16 hex
// digits of Unix nanoseconds (so they sort by time), NUL, ID. Each bucket
// keeps a cluster's changes for the retention time, and at most
// changeLogMaxBytes (automaticChangeLogMaxBytes) of them, the oldest going
// first; change_log_dropped notes when the newest change deleted for size
// happened, from which the log is complete.

var (
	// changeLogMaxBytes bounds one cluster's saved changes that people and
	// tools made, keys and values; automaticChangeLogMaxBytes its
	// automatic ones.
	changeLogMaxBytes          = 32 << 20
	automaticChangeLogMaxBytes = 4 << 20
)

func changeKey(cluster string, at time.Time, id string) []byte {
	return fmt.Appendf(nil, "%s\x00%016x\x00%s", cluster, uint64(at.UnixNano()), id)
}

func changePrefix(cluster string) []byte { return append([]byte(cluster), 0) }

// changeKeyTime is the time in a change's key, and its cluster.
func changeKeyTime(k []byte) (string, time.Time, bool) {
	parts := bytes.SplitN(k, []byte{0}, 3)
	if len(parts) != 3 {
		return "", time.Time{}, false
	}
	nanos, err := strconv.ParseUint(string(parts[1]), 16, 64)
	if err != nil {
		return "", time.Time{}, false
	}
	return string(parts[0]), time.Unix(0, int64(nanos)).UTC(), true //nolint:gosec // G115: written from UnixNano
}

// changeBucket is the bucket for a cluster's automatic changes, or for the others.
func changeBucket(tx *bolt.Tx, automatic bool) *bolt.Bucket {
	if automatic {
		return tx.Bucket(bucketChangeLogAuto)
	}
	return tx.Bucket(bucketChangeLog)
}

// ChangeRecord is one saved change: when, its ID and the change as JSON.
type ChangeRecord struct {
	At   time.Time
	ID   string
	Data []byte
	// Automatic keeps it with the cluster's automatic changes.
	Automatic bool
}

// SaveChange keeps one change for cluster, in place of one with the same
// time and ID.
func (s *Store) SaveChange(cluster string, r ChangeRecord) error {
	return s.db.Batch(func(tx *bolt.Tx) error { return putChange(tx, cluster, r) })
}

// SaveChanges keeps several changes for cluster in one transaction.
func (s *Store) SaveChanges(cluster string, records []ChangeRecord) error {
	if len(records) == 0 {
		return nil
	}
	return s.db.Update(func(tx *bolt.Tx) error {
		for _, r := range records {
			if err := putChange(tx, cluster, r); err != nil {
				return err
			}
		}
		return nil
	})
}

// putChange keeps r in its kind's bucket. Before automatic changes had a
// bucket of their own they were kept with the others, so an automatic one
// saved again leaves the other bucket too.
func putChange(tx *bolt.Tx, cluster string, r ChangeRecord) error {
	key := changeKey(cluster, r.At, r.ID)
	if r.Automatic {
		if err := tx.Bucket(bucketChangeLog).Delete(key); err != nil {
			return err
		}
	}
	return changeBucket(tx, r.Automatic).Put(key, r.Data)
}

// RecentChanges returns up to limit of cluster's latest changes of one
// kind, automatic or not, oldest first; and when the newest it leaves out
// happened: the change before the oldest it returns, or one deleted to keep
// the log within its size, whichever is later. That time is zero when it
// leaves none out.
func (s *Store) RecentChanges(cluster string, automatic bool, limit int) ([][]byte, time.Time, error) {
	var out [][]byte
	var left time.Time
	prefix := changePrefix(cluster)
	err := s.db.View(func(tx *bolt.Tx) error {
		left = droppedAt(tx, cluster, automatic)
		c := changeBucket(tx, automatic).Cursor()
		// The last key with the prefix is just before the first key past it.
		var k, v []byte
		if next, _ := c.Seek(incrementLastByte(prefix)); next == nil {
			k, v = c.Last()
		} else {
			k, v = c.Prev()
		}
		for ; k != nil && bytes.HasPrefix(k, prefix) && len(out) < limit; k, v = c.Prev() {
			out = append(out, append([]byte(nil), v...))
		}
		if k != nil && bytes.HasPrefix(k, prefix) {
			if _, at, ok := changeKeyTime(k); ok && at.After(left) {
				left = at
			}
		}
		return nil
	})
	slices.Reverse(out)
	return out, left, err
}

// droppedKey names when the newest of cluster's changes of a kind deleted
// for size happened.
func droppedKey(cluster string, automatic bool) []byte {
	if automatic {
		return []byte(cluster + "\x00automatic")
	}
	return []byte(cluster + "\x00people")
}

func droppedAt(tx *bolt.Tx, cluster string, automatic bool) time.Time {
	if v := tx.Bucket(bucketChangeLogDropped).Get(droppedKey(cluster, automatic)); v != nil {
		if t, err := time.Parse(time.RFC3339Nano, string(v)); err == nil {
			return t
		}
	}
	return time.Time{}
}

// ChangeLogStarted returns when KubeGlass first recorded cluster's changes,
// noting now as that time if it never has.
func (s *Store) ChangeLogStarted(cluster string, now time.Time) (time.Time, error) {
	started := now
	err := s.db.Update(func(tx *bolt.Tx) error {
		b := tx.Bucket(bucketChangeLogStarted)
		if v := b.Get([]byte(cluster)); v != nil {
			if t, err := time.Parse(time.RFC3339Nano, string(v)); err == nil {
				started = t
				return nil
			}
		}
		return b.Put([]byte(cluster), []byte(now.UTC().Format(time.RFC3339Nano)))
	})
	return started, err
}

// Retention is how long the store keeps time-based records, changes among them.
func (s *Store) Retention() time.Duration { return s.ttl }

// pruneBatch bounds how many changes one transaction of pruneChangeLog
// deletes. The first prune after an upgrade may delete millions, which in
// one transaction would hold the store's write lock, and every page they
// dirty in memory, until the last of them is gone.
var pruneBatch = 10_000

// pruneChangeLog deletes changes recorded before cutoff, and each
// cluster's oldest past the size its log may have, noting when the newest
// of those happened, pruneBatch at a time. It returns how many it deleted.
func (s *Store) pruneChangeLog(cutoff time.Time) (int, error) {
	pruned := 0
	for _, automatic := range []bool{false, true} {
		limit := changeLogMaxBytes
		if automatic {
			limit = automaticChangeLogMaxBytes
		}
		excess, err := s.changeLogExcess(automatic, cutoff, limit)
		if err != nil {
			return pruned, err
		}
		var from []byte
		for {
			n, next, err := s.pruneChanges(automatic, cutoff, excess, from)
			pruned += n
			if err != nil {
				return pruned, err
			}
			if next == nil {
				break
			}
			from = next
		}
	}
	// A mark before the cutoff says nothing the retention doesn't.
	err := s.db.Update(func(tx *bolt.Tx) error {
		marks := tx.Bucket(bucketChangeLogDropped)
		var old [][]byte
		err := marks.ForEach(func(k, v []byte) error {
			if t, err := time.Parse(time.RFC3339Nano, string(v)); err != nil || t.Before(cutoff) {
				old = append(old, append([]byte(nil), k...))
			}
			return nil
		})
		if err != nil {
			return err
		}
		for _, k := range old {
			if err := marks.Delete(k); err != nil {
				return err
			}
		}
		return nil
	})
	return pruned, err
}

// changeLogExcess returns, for each cluster whose changes of one kind
// recorded at or after cutoff take more than limit bytes, keys and values,
// how many more.
func (s *Store) changeLogExcess(automatic bool, cutoff time.Time, limit int) (map[string]int, error) {
	size := map[string]int{}
	err := s.db.View(func(tx *bolt.Tx) error {
		return changeBucket(tx, automatic).ForEach(func(k, v []byte) error {
			if cluster, at, ok := changeKeyTime(k); ok && !at.Before(cutoff) {
				size[cluster] += len(k) + len(v)
			}
			return nil
		})
	})
	for cluster, n := range size {
		if n <= limit {
			delete(size, cluster)
		} else {
			size[cluster] = n - limit
		}
	}
	return size, err
}

// pruneChanges deletes, in one transaction, at most pruneBatch changes of
// one kind, from the key from on (nil: the first): those recorded before
// cutoff, and then each cluster's oldest until it is excess bytes
// smaller, counting excess down. It notes when the newest it deleted for
// size happened, and returns how many it deleted and the key to go on
// from, nil when it got to the end.
func (s *Store) pruneChanges(automatic bool, cutoff time.Time, excess map[string]int, from []byte) (int, []byte, error) {
	var keys [][]byte
	var next []byte
	err := s.db.Update(func(tx *bolt.Tx) error {
		b := changeBucket(tx, automatic)
		newest := map[string]time.Time{}
		c := b.Cursor()
		k, v := c.First()
		if from != nil {
			k, v = c.Seek(from)
		}
		for k != nil {
			if len(keys) == pruneBatch {
				next = append([]byte(nil), k...)
				break
			}
			cluster, at, ok := changeKeyTime(k)
			switch {
			case !ok:
				k, v = c.Next()
				continue
			case at.Before(cutoff):
			case excess[cluster] > 0:
				excess[cluster] -= len(k) + len(v)
				newest[cluster] = at
			default:
				// The cluster's later changes are newer still: they stay.
				k, v = c.Seek(incrementLastByte(changePrefix(cluster)))
				continue
			}
			keys = append(keys, append([]byte(nil), k...))
			k, v = c.Next()
		}
		for cluster, at := range newest {
			if err := tx.Bucket(bucketChangeLogDropped).Put(droppedKey(cluster, automatic), []byte(at.Format(time.RFC3339Nano))); err != nil {
				return err
			}
		}
		for _, k := range keys {
			if err := b.Delete(k); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return 0, nil, err
	}
	return len(keys), next, nil
}

// incrementLastByte returns a copy of b with the last byte incremented by 1.
// Used to compute the exclusive upper bound for prefix scans. Returns nil if
// all bytes are 0xFF (overflow).
func incrementLastByte(b []byte) []byte {
	if len(b) == 0 {
		return nil
	}
	result := make([]byte, len(b))
	copy(result, b)
	for i := len(result) - 1; i >= 0; i-- {
		if result[i] < 0xFF {
			result[i]++
			return result
		}
		result[i] = 0
	}
	return nil // all 0xFF - overflow
}
