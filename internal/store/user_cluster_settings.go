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

// When several people sign in to one KubeGlass, what each says about a
// cluster (its name, default namespace, marks and color) is kept here, one
// value per user: a JSON object of their settings by kubeconfig context.
// The bucket is made when the first user saves, so this file is all there
// is to it.
var bucketUserClusterSettings = []byte("user_cluster_settings")

// MaxUserClusters bounds how many clusters one user keeps settings for.
const MaxUserClusters = 500

// UserClusterSettings is what one user said about one cluster. Unset fields
// leave KubeGlass's own guess (production from the name, a color from it).
type UserClusterSettings struct {
	DisplayName      string `json:"displayName,omitempty"`
	DefaultNamespace string `json:"defaultNamespace,omitempty"`
	// Production is nil until the user says.
	Production        *bool    `json:"production,omitempty"`
	ReadOnly          bool     `json:"readOnly,omitempty"`
	Color             string   `json:"color,omitempty"`
	AllowedNamespaces []string `json:"allowedNamespaces,omitempty"`
}

// IsZero reports whether s says nothing.
func (s UserClusterSettings) IsZero() bool {
	return s.Production == nil && s.DisplayName == "" && s.DefaultNamespace == "" &&
		!s.ReadOnly && s.Color == "" && len(s.AllowedNamespaces) == 0
}

// UserClusterSettings returns user's settings by cluster; an empty map when
// they saved none.
func (s *Store) UserClusterSettings(user string) (map[string]UserClusterSettings, error) {
	out := map[string]UserClusterSettings{}
	err := s.db.View(func(tx *bolt.Tx) error {
		b := tx.Bucket(bucketUserClusterSettings)
		if b == nil {
			return nil
		}
		v := b.Get([]byte(user))
		if v == nil {
			return nil
		}
		if err := json.Unmarshal(v, &out); err != nil {
			return fmt.Errorf("decode cluster settings of %q: %w", user, err)
		}
		return nil
	})
	return out, err
}

// SettingsNamespaces are the namespaces the users named in their settings
// for cluster, all of them together, sorted: those they limited it to and
// their default namespaces. A user's settings that can't be read are left
// out, and the error says whose.
func (s *Store) SettingsNamespaces(cluster string) ([]string, error) {
	var out []string
	var errs []error
	err := s.db.View(func(tx *bolt.Tx) error {
		b := tx.Bucket(bucketUserClusterSettings)
		if b == nil {
			return nil
		}
		return b.ForEach(func(user, v []byte) error {
			var all map[string]UserClusterSettings
			if err := json.Unmarshal(v, &all); err != nil {
				errs = append(errs, fmt.Errorf("decode cluster settings of %q: %w", user, err))
				return nil
			}
			c := all[cluster]
			out = append(out, c.AllowedNamespaces...)
			if c.DefaultNamespace != "" {
				out = append(out, c.DefaultNamespace)
			}
			return nil
		})
	})
	slices.Sort(out)
	return slices.Compact(out), errors.Join(append(errs, err)...)
}

// SetUserClusterSettings saves user's settings for cluster; settings that
// say nothing remove the cluster's entry.
func (s *Store) SetUserClusterSettings(user, cluster string, v UserClusterSettings) error {
	return s.db.Update(func(tx *bolt.Tx) error {
		b, err := tx.CreateBucketIfNotExists(bucketUserClusterSettings)
		if err != nil {
			return fmt.Errorf("create bucket %s: %w", bucketUserClusterSettings, err)
		}
		all := map[string]UserClusterSettings{}
		if raw := b.Get([]byte(user)); raw != nil {
			if err := json.Unmarshal(raw, &all); err != nil {
				return fmt.Errorf("decode cluster settings of %q: %w", user, err)
			}
		}
		if v.IsZero() {
			delete(all, cluster)
		} else {
			if _, ok := all[cluster]; !ok && len(all) >= MaxUserClusters {
				return fmt.Errorf("settings are kept for at most %d clusters", MaxUserClusters)
			}
			all[cluster] = v
		}
		if len(all) == 0 {
			return b.Delete([]byte(user))
		}
		data, err := json.Marshal(all)
		if err != nil {
			return fmt.Errorf("encode cluster settings: %w", err)
		}
		return b.Put([]byte(user), data)
	})
}
