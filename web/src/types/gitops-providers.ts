// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// GitOps Provider types - auto-discovered controllers (ArgoCD, Flux)
//
// These types mirror the Go structs in internal/gitops/provider.go and power
// the unified GitOps dashboard that transparently shows whatever GitOps controller
// the cluster has installed.
//
// Multi-instance / multi-cluster support:
//   - Each provider instance gets a unique instanceId.
//   - Applications carry destination cluster info and hierarchy metadata.
//   - New types: ManagedCluster, TopologyNode for cluster and hierarchy views.

/** Identifies the GitOps controller type. */
export type GitOpsProviderKind = "argocd" | "flux";

/** Discovery result for an installed GitOps controller. */
export interface GitOpsProviderInfo {
  readonly kind: GitOpsProviderKind;
  readonly instanceId: string; // unique per installation: "argocd/argocd"
  readonly name: string;
  readonly version?: string;
  readonly healthy: boolean;
  readonly namespace?: string;
  readonly appCount: number;
}

/** Maps a cluster resource back to its owning GitOps application. */
export interface GitOpsResourceOwnerRef {
  readonly group: string;
  readonly kind: string;
  readonly namespace: string;
  readonly name: string;
  readonly appName: string;
  readonly appNamespace: string;
  /** The application's rawKind: Application, Kustomization or HelmRelease. */
  readonly appKind?: string;
  readonly provider: GitOpsProviderKind;
  readonly instanceId?: string;
  readonly syncStatus: GitOpsSyncStatus;
  readonly healthStatus: GitOpsHealthStatus;
  readonly lastSyncedAt?: string;
  readonly lastSyncCommit?: string;
}

/** Sync status of a GitOps application. */
export type GitOpsSyncStatus = "Synced" | "OutOfSync" | "Unknown";

/** Health status of a GitOps application. */
export type GitOpsHealthStatus =
  | "Healthy"
  | "Degraded"
  | "Progressing"
  | "Suspended"
  | "Missing"
  | "Unknown";

/** A condition on a GitOps application. */
export interface GitOpsAppCondition {
  readonly type: string;
  readonly status: string;
  readonly reason?: string;
  readonly message?: string;
  readonly lastAt: string;
}

/** One source of a multi-source Argo CD application (spec.sources). */
export interface GitOpsAppSource {
  readonly repoURL: string;
  readonly path?: string;
  readonly chart?: string;
  readonly targetRef?: string;
  readonly sourceType: "git" | "helm" | "oci";
  /** The name other sources take files from it by ($values/...). */
  readonly ref?: string;
  /** The revision Argo CD last synced it to. */
  readonly revision?: string;
}

/** Normalized GitOps application from any provider. */
export interface GitOpsApplication {
  // Identity
  readonly name: string;
  readonly namespace: string;
  readonly provider: GitOpsProviderKind;
  readonly instanceId: string;

  // Source
  readonly repoURL: string;
  readonly path?: string;
  readonly targetRef: string;
  readonly chart?: string;
  readonly sourceType: "git" | "helm" | "oci";
  readonly repoOrg?: string;
  /** A multi-source Argo CD application's sources; the fields above are its first's. */
  readonly sources?: readonly GitOpsAppSource[];

  // Destination / multi-cluster
  readonly destServer?: string;
  readonly destCluster?: string;
  readonly destNamespace: string;

  // Hierarchy - app-of-apps / ApplicationSet
  readonly managedBy?: string;  // parent app "namespace/name"
  readonly childCount?: number; // number of child apps

  // Status
  readonly syncStatus: GitOpsSyncStatus;
  readonly healthStatus: GitOpsHealthStatus;
  readonly message?: string;

  // Sync details
  readonly lastSyncedAt?: string;
  readonly lastSyncCommit?: string;
  readonly revision?: string;
  /** Argo CD syncs it by itself (spec.syncPolicy.automated), which rules out a rollback. */
  readonly autoSync?: boolean;
  /** Argo CD's current or last operation: Running, Terminating, Succeeded, Failed or Error. */
  readonly operationPhase?: string;

  // Metadata
  readonly project?: string;
  readonly labels?: Record<string, string>;
  readonly annotations?: Record<string, string>;
  readonly createdAt: string;

  // Resource summary
  readonly resourceCount: number;
  readonly syncedCount: number;
  readonly outOfSyncCount: number;

  // Conditions
  readonly conditions?: readonly GitOpsAppCondition[];

  // Raw kind for provider-specific UI hints
  readonly rawKind: string;
}

/** A configured source repository. */
export interface GitOpsSource {
  readonly name: string;
  readonly namespace: string;
  readonly provider: GitOpsProviderKind;
  readonly instanceId?: string;
  readonly kind: string;
  readonly url: string;
  readonly ref?: string;
  readonly repoOrg?: string;
  readonly ready: boolean;
  readonly message?: string;
  readonly lastFetch?: string;
}

/** A resource in an application's live tree. */
export interface GitOpsResourceNode {
  readonly group: string;
  readonly kind: string;
  readonly namespace: string;
  readonly name: string;
  readonly version: string;
  readonly status: string;
  readonly health?: string;
  readonly message?: string;
  readonly parentRef?: string;
  readonly createdAt?: string;
}

/** An event in an application's history. */
export interface GitOpsAppEvent {
  readonly type: string;
  readonly reason: string;
  readonly message: string;
  readonly timestamp: string;
  readonly component?: string;
}

// Multi-cluster / topology types

/** A destination cluster discovered from application specs. */
export interface GitOpsManagedCluster {
  readonly name: string;
  readonly server?: string;
  readonly provider: GitOpsProviderKind;
  readonly instanceId: string;
  readonly appCount: number;
  readonly healthy: number;
  readonly degraded: number;
  readonly outOfSync: number;
  readonly isLocal: boolean;
}

/** A node in the management hierarchy graph. */
export interface GitOpsTopologyNode {
  readonly id: string;
  readonly kind: "controller" | "app" | "cluster";
  readonly label: string;
  readonly provider?: GitOpsProviderKind;
  readonly instanceId?: string;
  readonly namespace?: string;
  readonly parentId?: string;
  readonly health?: string;
  readonly appCount?: number;
}

/**
 * An installation whose list failed: the API server's status (403 when it
 * refused, 504 when it didn't answer in time, 502 when it couldn't be
 * reached) and its words.
 */
export interface GitOpsListFailure {
  readonly instanceId: string;
  readonly provider: GitOpsProviderKind;
  readonly status: number;
  readonly message: string;
  /** It listed some of its kinds (Flux's Kustomizations, with its HelmReleases refused). */
  readonly partial?: boolean;
}

/** A list's answer: what the installations that answered listed, and those that didn't. */
export interface GitOpsList<T> {
  readonly items: T[];
  readonly failed: readonly GitOpsListFailure[];
}

// --- Write operation types ---

/** Options for triggering a sync operation. */
export interface GitOpsSyncOptions {
  readonly prune?: boolean;
  readonly force?: boolean;
  readonly dryRun?: boolean;
  readonly revision?: string;
  readonly strategy?: "apply" | "hook";
  readonly resources?: readonly GitOpsSyncResource[];
}

/** Identifies a single resource for selective sync. */
export interface GitOpsSyncResource {
  readonly group: string;
  readonly kind: string;
  readonly name: string;
  readonly namespace?: string;
}

/** Result of a sync or rollback operation. */
export interface GitOpsSyncResult {
  readonly status: "Syncing" | "Succeeded" | "Failed";
  readonly message?: string;
  readonly revision?: string;
  readonly resources?: readonly GitOpsSyncResourceResult[];
}

/** Per-resource sync outcome. */
export interface GitOpsSyncResourceResult {
  readonly group: string;
  readonly kind: string;
  readonly namespace: string;
  readonly name: string;
  readonly status: string;
  readonly message: string;
}

/** A single entry in the sync history. */
export interface GitOpsSyncHistoryEntry {
  readonly revision: string;
  /** A multi-source application's revisions, one per source; revision is empty then. */
  readonly revisions?: readonly string[];
  readonly deployedAt: string;
  readonly id: number;
  readonly source?: string;
  readonly message?: string;
  readonly initiatedBy?: string;
}

