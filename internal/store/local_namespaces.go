// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"

	bolt "go.etcd.io/bbolt"
)

// In local mode one person uses KubeGlass and their browser keeps their
// cluster settings. It tells the server the namespaces they work in, by
// cluster, so the change recorder can record there when KubeGlass's
// credentials may not list namespaces. They are kept here, so a restart
// keeps them: one value per cluster, a JSON list of namespaces in the
// order the browser gave. The bucket is made by the first save.
var bucketLocalNamespaces = []byte("local_cluster_namespaces")

// MaxLocalNamespaces bounds the namespaces kept for one cluster.
const MaxLocalNamespaces = 128

// LocalNamespaces returns the namespaces kept for each cluster; an empty
// map when there are none. A cluster whose value can't be read is left
// out, and the error says which.
func (s *Store) LocalNamespaces() (map[string][]string, error) {
	out := map[string][]string{}
	var errs []error
	err := s.db.View(func(tx *bolt.Tx) error {
		b := tx.Bucket(bucketLocalNamespaces)
		if b == nil {
			return nil
		}
		return b.ForEach(func(cluster, v []byte) error {
			var list []string
			if err := json.Unmarshal(v, &list); err != nil {
				errs = append(errs, fmt.Errorf("decode the namespaces kept for %q: %w", cluster, err))
				return nil
			}
			out[string(cluster)] = list
			return nil
		})
	})
	return out, errors.Join(append(errs, err)...)
}

// ClusterLocalNamespaces returns the namespaces kept for cluster, nil
// when there are none.
func (s *Store) ClusterLocalNamespaces(cluster string) ([]string, error) {
	var out []string
	err := s.db.View(func(tx *bolt.Tx) error {
		b := tx.Bucket(bucketLocalNamespaces)
		if b == nil {
			return nil
		}
		v := b.Get([]byte(cluster))
		if v == nil {
			return nil
		}
		if err := json.Unmarshal(v, &out); err != nil {
			return fmt.Errorf("decode the namespaces kept for %q: %w", cluster, err)
		}
		return nil
	})
	return out, err
}

// SetLocalNamespaces keeps namespaces for cluster, in their order; none
// removes the cluster's. It reports whether that changed what was kept.
// At most MaxLocalNamespaces are kept for a cluster, and namespaces for at
// most MaxUserClusters clusters.
func (s *Store) SetLocalNamespaces(cluster string, namespaces []string) (bool, error) {
	if len(namespaces) > MaxLocalNamespaces {
		return false, fmt.Errorf("at most %d namespaces are kept for a cluster", MaxLocalNamespaces)
	}
	changed := false
	err := s.db.Update(func(tx *bolt.Tx) error {
		b, err := tx.CreateBucketIfNotExists(bucketLocalNamespaces)
		if err != nil {
			return fmt.Errorf("create bucket %s: %w", bucketLocalNamespaces, err)
		}
		key := []byte(cluster)
		old := b.Get(key)
		var had []string
		if old != nil {
			// A value that can't be read is replaced.
			_ = json.Unmarshal(old, &had)
		}
		if len(namespaces) == 0 {
			changed = old != nil
			if !changed {
				return nil
			}
			return b.Delete(key)
		}
		if old != nil && slices.Equal(had, namespaces) {
			return nil
		}
		if old == nil && keys(b) >= MaxUserClusters {
			return fmt.Errorf("namespaces are kept for at most %d clusters", MaxUserClusters)
		}
		data, err := json.Marshal(namespaces)
		if err != nil {
			return fmt.Errorf("encode namespaces: %w", err)
		}
		changed = true
		return b.Put(key, data)
	})
	return changed, err
}

// keys counts b's keys.
func keys(b *bolt.Bucket) int {
	n := 0
	c := b.Cursor()
	for k, _ := c.First(); k != nil; k, _ = c.Next() {
		n++
	}
	return n
}
