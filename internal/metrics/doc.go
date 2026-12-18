// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package metrics exposes Prometheus-backed cluster metrics, alerting,
// and resource usage data for the dashboard. Includes a circuit breaker
// for Prometheus connectivity and a tiered cache to reduce query load.
package metrics
