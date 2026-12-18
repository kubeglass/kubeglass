// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"encoding/binary"
	"fmt"
	"time"

	bolt "go.etcd.io/bbolt"
)

// Sign-in sessions (auth modes oidc and token) are stored as the login
// package seals them: encrypted, under a hash of the session ID. The store
// never sees a session ID, token or identity in the clear. Each value is
// the session's end as Unix seconds (8 bytes, big-endian), so pruning can
// skip decrypting, followed by the sealed session.

// PutLoginSession saves a sealed sign-in session under key, to be pruned
// after expires.
func (s *Store) PutLoginSession(key, sealed []byte, expires time.Time) error {
	value := make([]byte, 8+len(sealed))
	binary.BigEndian.PutUint64(value, uint64(max(expires.Unix(), 0))) //nolint:gosec // G115: not negative
	copy(value[8:], sealed)
	if err := s.db.Update(func(tx *bolt.Tx) error {
		return tx.Bucket(bucketLoginSessions).Put(key, value)
	}); err != nil {
		return fmt.Errorf("save sign-in session: %w", err)
	}
	return nil
}

// LoginSession returns the sealed sign-in session saved under key, or nil
// when there is none or it has expired.
func (s *Store) LoginSession(key []byte) ([]byte, error) {
	var sealed []byte
	err := s.db.View(func(tx *bolt.Tx) error {
		value := tx.Bucket(bucketLoginSessions).Get(key)
		if len(value) < 8 || loginSessionExpired(value, time.Now()) {
			return nil
		}
		// Get's slice is only valid inside the transaction.
		sealed = append([]byte(nil), value[8:]...)
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("read sign-in session: %w", err)
	}
	return sealed, nil
}

// DeleteLoginSession removes the sign-in session saved under key.
func (s *Store) DeleteLoginSession(key []byte) error {
	if err := s.db.Update(func(tx *bolt.Tx) error {
		return tx.Bucket(bucketLoginSessions).Delete(key)
	}); err != nil {
		return fmt.Errorf("delete sign-in session: %w", err)
	}
	return nil
}

// PruneLoginSessions deletes the sign-in sessions that ended before now and
// returns how many it deleted.
func (s *Store) PruneLoginSessions(now time.Time) (int, error) {
	var pruned int
	err := s.db.Update(func(tx *bolt.Tx) error {
		c := tx.Bucket(bucketLoginSessions).Cursor()
		for k, v := c.First(); k != nil; k, v = c.Next() {
			if len(v) < 8 || loginSessionExpired(v, now) {
				if err := c.Delete(); err != nil {
					return err
				}
				pruned++
			}
		}
		return nil
	})
	if err != nil {
		return pruned, fmt.Errorf("prune sign-in sessions: %w", err)
	}
	return pruned, nil
}

func loginSessionExpired(value []byte, now time.Time) bool {
	return int64(binary.BigEndian.Uint64(value[:8])) <= now.Unix() //nolint:gosec // G115: written from a Unix time above
}
