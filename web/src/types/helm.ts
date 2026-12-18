// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Helm types
//
// Helm releases and release history.

/**
 * A Helm release installed in the cluster, as reported by the backend.
 * @see https://helm.sh/docs/helm/helm_list/
 */
export interface HelmRelease {
  /** Release name. */
  readonly name: string;
  /** Kubernetes namespace the release is deployed to. */
  readonly namespace: string;
  /** Current revision number. */
  readonly revision: number;
  /** Timestamp of the last update. */
  readonly updated: string;
  /** Helm release lifecycle status. */
  readonly status: 'deployed' | 'failed' | 'pending-install' | 'pending-upgrade' | 'superseded' | 'uninstalled' | 'uninstalling';
  /** Chart name and version (e.g. "nginx-1.2.3"). */
  readonly chart: string;
  /** Application version from Chart.yaml. */
  readonly appVersion: string;
}

/**
 * A past revision of a Helm release, used for rollback and audit.
 */
export interface HelmReleaseHistory {
  /** Revision number. */
  readonly revision: number;
  /** Timestamp of the revision. */
  readonly updated: string;
  /** Helm release status at this revision. */
  readonly status: string;
  /** Chart name and version. */
  readonly chart: string;
  /** Application version from Chart.yaml. */
  readonly appVersion: string;
  /** Human-readable description of the revision (e.g. "Upgrade complete"). */
  readonly description: string;
}
