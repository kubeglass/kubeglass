// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	bolt "go.etcd.io/bbolt"
	bolterrors "go.etcd.io/bbolt/errors"

	"github.com/kubeglass/kubeglass/internal/util"
)

// Bucket names - allocated once as byte slices for bbolt API calls.
var (
	bucketDriftResults      = []byte("drift_results")
	bucketDriftPolicies     = []byte("drift_policies")
	bucketChangeLog         = []byte("change_log")
	bucketChangeLogAuto     = []byte("change_log_automatic")
	bucketChangeLogDropped  = []byte("change_log_dropped")
	bucketChangeLogStarted  = []byte("change_log_started")
	bucketUsageHistory      = []byte("usage_history")
	bucketUsageHistorySaved = []byte("usage_history_saved")
	bucketLoginSessions     = []byte("login_sessions")
)

// allBuckets is the list of all buckets that must exist in the database.
// Used during Open() to create any missing buckets in a single transaction.
var allBuckets = [][]byte{
	bucketDriftResults,
	bucketDriftPolicies,
	bucketChangeLog,
	bucketChangeLogAuto,
	bucketChangeLogDropped,
	bucketChangeLogStarted,
	bucketUsageHistory,
	bucketUsageHistorySaved,
	bucketLoginSessions,
}

// retiredBuckets are buckets KubeGlass neither reads nor writes. Open
// deletes them from a database that has them; github_accounts can hold
// GitHub tokens.
var retiredBuckets = [][]byte{
	[]byte("alert_history"),
	[]byte("cloud_events"),
	[]byte("cloud_providers"),
	[]byte("cloud_resources"),
	[]byte("drift_results_by_id"),
	[]byte("github_accounts"),
	[]byte("inventory_by_id"),
	[]byte("inventory_snapshots"),
	[]byte("registries"),
	[]byte("resource_snapshots"),
	[]byte("scan_schedules"),
	[]byte("session_revocations"),
	[]byte("user_preferences"),
}

// Default configuration values.
const (
	// DefaultRetentionTTL is the default time-to-live for drift scan results
	// and change log entries. Records older than this are pruned by the
	// background goroutine.
	DefaultRetentionTTL = 30 * 24 * time.Hour // 30 days

	// DefaultPruneInterval is the default interval between background pruning
	// sweeps.
	DefaultPruneInterval = 1 * time.Hour

	// dbFileName is the bbolt database file name within the data directory.
	dbFileName = "kubeglass.db"

	// dbFileMode is the filesystem permission for the bbolt database file.
	// Owner read/write only - no group or world access.
	dbFileMode = 0o600

	// dataDirMode is the filesystem permission for the data directory.
	// Owner read/write/execute, group read/execute - consistent with
	// standard XDG and /var/lib conventions.
	dataDirMode = 0o750

	// dbOpenTimeout is the maximum time to wait for the bbolt database
	// file lock. Prevents indefinite blocking if another process holds
	// the lock.
	dbOpenTimeout = 5 * time.Second
)

// ErrInUse is what Open returns, wrapped, when another process holds the
// database for as long as Open waits for it (WithLockTimeout).
var ErrInUse = errors.New("the database is in use by another process")

// Store - the main persistence entry point.

// Store wraps a bbolt database providing typed CRUD operations for drift
// results, drift policies and the change log.
//
// Create a Store via [Open]. Call [Store.Close] during shutdown to stop
// the background pruning goroutine and release the database file.
type Store struct {
	db          *bolt.DB
	dataDir     string
	logger      zerolog.Logger
	stopCh      chan struct{}
	wg          sync.WaitGroup
	ttl         time.Duration
	pruneInt    time.Duration
	lockTimeout time.Duration
	closeOnce   sync.Once
}

// Option is a functional option for configuring a [Store] during [Open].
type Option func(*Store)

// WithRetentionTTL sets the TTL for auto-pruning of drift results and the
// change log. Records older than this duration are deleted by the background
// pruning goroutine. Must be >= 1 hour; values below 1 hour are clamped.
func WithRetentionTTL(d time.Duration) Option {
	return func(s *Store) {
		if d >= time.Hour {
			s.ttl = d
		}
	}
}

// WithPruneInterval sets the interval between background pruning sweeps.
// Must be >= 1 minute; values below 1 minute are clamped.
func WithPruneInterval(d time.Duration) Option {
	return func(s *Store) {
		if d >= time.Minute {
			s.pruneInt = d
		}
	}
}

// WithLockTimeout sets how long Open waits for another process to let go
// of the database (5 seconds by default).
func WithLockTimeout(d time.Duration) Option {
	return func(s *Store) {
		if d > 0 {
			s.lockTimeout = d
		}
	}
}

// WithLogger sets the zerolog logger used by the Store. By default, the
// Store creates a child logger from the global zerolog logger.
func WithLogger(l zerolog.Logger) Option {
	return func(s *Store) {
		s.logger = l
	}
}

// Open initializes a Store backed by a bbolt database in the given
// data directory. The directory is created if it does not exist. All required
// buckets are initialized in a single transaction.
//
// A background goroutine is started for TTL-based pruning; it runs until
// [Store.Close] is called.
func Open(dataDir string, opts ...Option) (*Store, error) {
	s := &Store{
		dataDir:     dataDir,
		logger:      log.With().Str("component", "store").Logger(),
		stopCh:      make(chan struct{}),
		ttl:         DefaultRetentionTTL,
		pruneInt:    DefaultPruneInterval,
		lockTimeout: dbOpenTimeout,
	}

	// Apply functional options.
	for _, opt := range opts {
		opt(s)
	}

	// Ensure the data directory exists.
	if err := os.MkdirAll(dataDir, dataDirMode); err != nil {
		return nil, fmt.Errorf("create data directory %s: %w", dataDir, err)
	}

	// Open the bbolt database.
	dbPath := filepath.Join(dataDir, dbFileName)
	db, err := bolt.Open(dbPath, dbFileMode, &bolt.Options{Timeout: s.lockTimeout})
	if errors.Is(err, bolterrors.ErrTimeout) {
		return nil, fmt.Errorf("open bbolt database %s: %w", dbPath, ErrInUse)
	}
	if err != nil {
		return nil, fmt.Errorf("open bbolt database %s: %w", dbPath, err)
	}
	s.db = db

	// Create all required buckets and drop retired ones in a single write
	// transaction.
	if err := db.Update(func(tx *bolt.Tx) error {
		for _, bucket := range allBuckets {
			if _, err := tx.CreateBucketIfNotExists(bucket); err != nil {
				return fmt.Errorf("create bucket %s: %w", bucket, err)
			}
		}
		for _, bucket := range retiredBuckets {
			if err := tx.DeleteBucket(bucket); err != nil && !errors.Is(err, bolterrors.ErrBucketNotFound) {
				return fmt.Errorf("delete retired bucket %s: %w", bucket, err)
			}
		}
		return nil
	}); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("initialize buckets: %w", err)
	}

	s.logger.Info().
		Str("path", dbPath).
		Dur("retention_ttl", s.ttl).
		Dur("prune_interval", s.pruneInt).
		Msg("persistence store opened")

	// Start the background pruning goroutine.
	s.wg.Add(1)
	util.SafeGoNamed("store-prune", func() {
		s.pruneLoop()
	})

	return s, nil
}

// Close stops the background pruning goroutine and closes the underlying
// bbolt database. It is safe to call Close multiple times - the stop channel
// is closed exactly once via [sync.Once] and bbolt's Close is re-entrant.
func (s *Store) Close() error {
	s.closeOnce.Do(func() {
		close(s.stopCh)
	})
	s.wg.Wait()
	s.logger.Info().Msg("persistence store closed")
	return s.db.Close()
}

// Backup writes a consistent snapshot of the entire database to the given
// writer. The backup is taken under a read transaction, so it does not block
// concurrent writes. Returns the number of bytes written.
//
// This can be used for online backups - e.g., writing to a file or an HTTP
// response body.
func (s *Store) Backup(w io.Writer) (int64, error) {
	var n int64
	err := s.db.View(func(tx *bolt.Tx) error {
		var writeErr error
		n, writeErr = tx.WriteTo(w)
		return writeErr
	})
	if err != nil {
		return n, fmt.Errorf("backup database: %w", err)
	}
	return n, nil
}

// Path returns the database file path.
func (s *Store) Path() string {
	return filepath.Join(s.dataDir, dbFileName)
}

// pruneLoop runs the TTL-based pruning sweep on a timer. It is started as
// a goroutine by Open() and exits when stopCh is closed.
func (s *Store) pruneLoop() {
	defer s.wg.Done()

	ticker := time.NewTicker(s.pruneInt)
	defer ticker.Stop()

	for {
		select {
		case <-s.stopCh:
			return
		case <-ticker.C:
			s.runPrune()
		}
	}
}

// runPrune performs a single pruning sweep across all TTL-governed buckets.
func (s *Store) runPrune() {
	cutoff := time.Now().Add(-s.ttl)

	pruned, err := s.pruneDriftResults(cutoff)
	if err != nil {
		s.logger.Error().Err(err).Msg("error pruning drift results")
	} else if pruned > 0 {
		s.logger.Info().Int("pruned", pruned).Str("bucket", "drift_results").Msg("pruned expired entries")
	}

	changesPruned, err := s.pruneChangeLog(cutoff)
	if err != nil {
		s.logger.Error().Err(err).Msg("error pruning the change log")
	} else if changesPruned > 0 {
		s.logger.Info().Int("pruned", changesPruned).Str("bucket", "change_log").Msg("pruned expired entries")
	}

	usagePruned, err := s.pruneUsageHistory(time.Now())
	if err != nil {
		s.logger.Error().Err(err).Msg("error pruning the usage history")
	} else if usagePruned > 0 {
		s.logger.Info().Int("pruned", usagePruned).Str("bucket", "usage_history").Msg("pruned expired entries")
	}

	loginsPruned, err := s.PruneLoginSessions(time.Now())
	if err != nil {
		s.logger.Error().Err(err).Msg("error pruning sign-in sessions")
	} else if loginsPruned > 0 {
		s.logger.Info().Int("pruned", loginsPruned).Str("bucket", "login_sessions").Msg("pruned expired entries")
	}
}
