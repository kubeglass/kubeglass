// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package api contains the HTTP handlers for the KubeGlass REST API.
//
// Handlers translate HTTP requests into Kubernetes API calls through
// client-go, enforce RBAC, and return structured JSON responses. All
// endpoints live under /api/v1/ and are grouped by resource concern.
package api
