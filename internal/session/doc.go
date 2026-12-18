// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package session manages per-user cluster context isolation using
// cookie-based session IDs. Each session tracks the active kubeconfig
// context and namespace independently.
package session
