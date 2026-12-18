// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Types for drift policies and alerts, matching the Go types in internal/store. */

// Drift policy & result types

export interface DriftPolicy {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly resourceSelectors: ResourceSelector[];
  readonly referenceCluster: string;
  readonly targetClusters: string[];
  readonly severityOverrides?: Record<string, string>;
  readonly skipFields?: string[];
  readonly schedule?: string;
  /** Why the server can't run schedule, which a KubeGlass that took more schedules may have saved. */
  readonly scheduleError?: string;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Mutable version of DriftPolicy for create/update forms. */
export interface DriftPolicyInput {
  name: string;
  description?: string;
  resourceSelectors: ResourceSelector[];
  referenceCluster: string;
  targetClusters: string[];
  severityOverrides?: Record<string, string>;
  skipFields?: string[];
  schedule?: string;
  enabled: boolean;
}

export interface ResourceSelector {
  readonly group: string;
  readonly version: string;
  readonly resource: string;
  readonly namespaces?: string[];
  readonly labelSelector?: string;
}

export interface DriftScanResult {
  readonly id: string;
  readonly timestamp: string;
  readonly policyRef?: string;
  readonly referenceCluster: string;
  readonly targetClusters: string[];
  readonly findings: DriftFinding[];
  readonly summary: DriftResultSummary;
  /** Target clusters the scan couldn't scan, so their findings are missing. */
  readonly unscanned?: { readonly cluster: string; readonly reason: string }[];
}

export interface DriftFinding {
  readonly resource: string;
  readonly name: string;
  readonly namespace?: string;
  readonly severity: 'critical' | 'warning' | 'info';
  readonly sourceCluster: string;
  readonly targetCluster: string;
  readonly differences: FieldDiff[];
}

export interface FieldDiff {
  readonly path: string;
  readonly type: 'added' | 'removed' | 'changed';
  readonly sourceValue?: unknown;
  readonly targetValue?: unknown;
}

export interface DriftResultSummary {
  readonly critical: number;
  readonly warning: number;
  readonly info: number;
  readonly totalResources: number;
  readonly totalClusters: number;
}

// Alert types

