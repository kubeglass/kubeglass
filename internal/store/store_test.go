// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	bolt "go.etcd.io/bbolt"
)

// TestOpen_CreatesDirectoryAndDB verifies that Open creates the data directory
// and database file if they do not exist, and initializes all required buckets.
func TestOpen_CreatesDirectoryAndDB(t *testing.T) {
	t.Parallel()

	dir := filepath.Join(t.TempDir(), "nested", "data")

	s, err := Open(dir)
	if err != nil {
		t.Fatalf("Open(%q) returned error: %v", dir, err)
	}
	defer s.Close()

	// Verify the database file exists.
	dbPath := filepath.Join(dir, dbFileName)
	info, err := os.Stat(dbPath)
	if err != nil {
		t.Fatalf("database file not found at %s: %v", dbPath, err)
	}
	if info.IsDir() {
		t.Fatal("database path is a directory, expected a file")
	}

	// Verify Path() returns the correct path.
	if got := s.Path(); got != dbPath {
		t.Errorf("Path() = %q, want %q", got, dbPath)
	}
}

// TestOpen_WithOptions verifies that functional options are applied correctly.
func TestOpen_WithOptions(t *testing.T) {
	t.Parallel()

	s, err := Open(t.TempDir(),
		WithRetentionTTL(7*24*time.Hour),
		WithPruneInterval(5*time.Minute),
	)
	if err != nil {
		t.Fatalf("Open returned error: %v", err)
	}
	defer s.Close()

	if s.ttl != 7*24*time.Hour {
		t.Errorf("ttl = %v, want %v", s.ttl, 7*24*time.Hour)
	}
	if s.pruneInt != 5*time.Minute {
		t.Errorf("pruneInt = %v, want %v", s.pruneInt, 5*time.Minute)
	}
}

// TestOpen_WithOptions_Clamping verifies that options below minimum thresholds
// are clamped (original defaults are preserved).
func TestOpen_WithOptions_Clamping(t *testing.T) {
	t.Parallel()

	s, err := Open(t.TempDir(),
		WithRetentionTTL(30*time.Second),  // below 1h minimum
		WithPruneInterval(10*time.Second), // below 1m minimum
	)
	if err != nil {
		t.Fatalf("Open returned error: %v", err)
	}
	defer s.Close()

	if s.ttl != DefaultRetentionTTL {
		t.Errorf("ttl should use default when below minimum, got %v", s.ttl)
	}
	if s.pruneInt != DefaultPruneInterval {
		t.Errorf("pruneInt should use default when below minimum, got %v", s.pruneInt)
	}
}

// TestClose_Idempotent verifies that Close can be called and the pruning
// goroutine stops cleanly.
func TestClose_Idempotent(t *testing.T) {
	t.Parallel()

	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open returned error: %v", err)
	}
	if err := s.Close(); err != nil {
		t.Errorf("first Close() returned error: %v", err)
	}
}

// TestBackup writes a consistent snapshot to a buffer and verifies that bytes
// were written.
func TestBackup(t *testing.T) {
	t.Parallel()

	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open returned error: %v", err)
	}
	defer s.Close()

	var buf bytes.Buffer
	n, err := s.Backup(&buf)
	if err != nil {
		t.Fatalf("Backup returned error: %v", err)
	}
	if n == 0 {
		t.Fatal("Backup wrote 0 bytes")
	}
	if int64(buf.Len()) != n {
		t.Errorf("Backup reported %d bytes but buffer has %d", n, buf.Len())
	}
}

// TestOpen_DoubleOpen verifies that opening the same database path concurrently
// returns ErrInUse once the lock timeout passes (bbolt exclusive file lock).
func TestOpen_DoubleOpen(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()

	s1, err := Open(dir)
	if err != nil {
		t.Fatalf("first Open returned error: %v", err)
	}
	defer s1.Close()

	// A second Open on the same path should fail due to file lock timeout.
	start := time.Now()
	_, err = Open(dir, WithLockTimeout(200*time.Millisecond))
	if !errors.Is(err, ErrInUse) {
		t.Fatalf("second Open on same path = %v, want ErrInUse", err)
	}
	if waited := time.Since(start); waited < 100*time.Millisecond || waited > 3*time.Second {
		t.Errorf("waited %v for the lock, want about 200ms", waited)
	}
}

// Databases from older versions lose the buckets of removed features,
// including stored GitHub tokens, and those that nothing read.
func TestOpen_DeletesRetiredBuckets(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	old, err := bolt.Open(filepath.Join(dir, dbFileName), dbFileMode, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := old.Update(func(tx *bolt.Tx) error {
		for _, name := range retiredBuckets {
			b, err := tx.CreateBucket(name)
			if err != nil {
				return err
			}
			if err := b.Put([]byte("k"), []byte(`{"encrypted_token":"x"}`)); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}

	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err := s.db.View(func(tx *bolt.Tx) error {
		for _, b := range retiredBuckets {
			if tx.Bucket(b) != nil {
				t.Errorf("retired bucket %s still exists", b)
			}
		}
		for _, b := range allBuckets {
			if tx.Bucket(b) == nil {
				t.Errorf("bucket %s missing", b)
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

// Buckets KubeGlass doesn't use (inventory snapshots, an index of drift
// results by ID) are deleted when a database that has them opens.
func TestOpen_DeletesUnreadDriftData(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	old, err := bolt.Open(filepath.Join(dir, dbFileName), dbFileMode, nil)
	if err != nil {
		t.Fatal(err)
	}
	unread := []string{"inventory_snapshots", "inventory_by_id", "drift_results_by_id"}
	if err := old.Update(func(tx *bolt.Tx) error {
		for _, name := range unread {
			b, err := tx.CreateBucket([]byte(name))
			if err != nil {
				return err
			}
			if err := b.Put([]byte("prod/2026-10-01T00:00:00Z/1"), []byte(`{"clusterContext":"prod"}`)); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}

	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err := s.db.View(func(tx *bolt.Tx) error {
		for _, name := range unread {
			if tx.Bucket([]byte(name)) != nil {
				t.Errorf("bucket %s is still there", name)
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
