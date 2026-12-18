// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package drift

import (
	"context"

	"github.com/kubeglass/kubeglass/internal/inventory"
	"github.com/kubeglass/kubeglass/internal/store"
)

// DriftSeverity constants.
const (
	SeverityCritical = "critical"
	SeverityWarning  = "warning"
	SeverityInfo     = "info"
)

// Detector is the interface implemented by all drift detection strategies.
// Each detector examines inventory data from a reference cluster and one or more
// target clusters to produce drift findings.
type Detector interface {
	// Name returns the detector's identifier (e.g. "operator-version", "helm-release").
	Name() string

	// Detect compares the reference inventory against target inventories and
	// returns any drift findings discovered.
	Detect(ctx context.Context, reference *inventory.ClusterInventory, targets map[string]*inventory.ClusterInventory) ([]store.DriftFinding, error)
}

// DetectorConfig holds thresholds and options for drift detectors.
type DetectorConfig struct {
	// MaxK8sVersionSkew is the maximum tolerated minor version difference
	// before flagging K8s version drift. Default: 1.
	MaxK8sVersionSkew int

	// IgnoredOperators is a list of operator names to exclude from drift checks.
	IgnoredOperators []string

	// IgnoredCRDGroups is a list of CRD groups to exclude from drift checks.
	IgnoredCRDGroups []string
}

// DefaultDetectorConfig returns a DetectorConfig with sensible defaults.
func DefaultDetectorConfig() DetectorConfig {
	return DetectorConfig{
		MaxK8sVersionSkew: 1,
	}
}

// ScanJob represents a queued drift scan job for the worker pool.
type ScanJob struct {
	Policy store.DriftPolicy
}

// ScanResult wraps a completed drift scan result with its originating policy.
type ScanResult struct {
	PolicyID string
	Result   *store.DriftScanResult
	Error    error
}
