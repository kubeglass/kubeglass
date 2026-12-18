// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package store handles embedded key-value persistence using bbolt,
// with namespaced buckets and optional TTL-based pruning for transient
// data like session state and cached scan results.
package store
