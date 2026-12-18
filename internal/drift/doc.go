// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package drift implements automated configuration drift detection across
// Kubernetes clusters.
//
// The drift engine uses a detector pattern: each Detector implementation
// checks for a specific type of drift (operator versions, Helm configs, CRD
// schemas, K8s version skew, GitOps sync, add-on presence, resource config).
//
// The Engine coordinates scanning via a scheduler that evaluates
// DriftPolicy records from the store on a cron-like schedule.
package drift
