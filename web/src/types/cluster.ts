// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Cluster resource types
//
// Nodes, Namespaces, Events, cluster info, metrics, quotas,
// webhooks, CRDs, runtime classes, leases, cross-cluster
// comparison, drift detection, diagnostics, troubleshooting,
// dependency graphs, fleet management, and saved views.

import type { DynamicResource, ObjectMeta } from './core';

// Namespace

/**
 * Kubernetes Namespace resource - provides scope for cluster resources.
 * @see https://kubernetes.io/docs/reference/kubernetes-api/cluster-resources/namespace-v1/
 */
export interface Namespace {
  readonly metadata: ObjectMeta;
  readonly status: {
    readonly phase: "Active" | "Terminating";
  };
}

// Node

export interface KubeNode {
  readonly metadata: ObjectMeta;
  readonly status: {
    readonly conditions: { readonly type: 'Ready' | 'MemoryPressure' | 'DiskPressure' | 'PIDPressure' | 'NetworkUnavailable'; readonly status: 'True' | 'False' | 'Unknown'; readonly reason?: string }[];
    readonly capacity: Record<string, string>;
    readonly allocatable: Record<string, string>;
    readonly nodeInfo: {
      readonly kubeletVersion: string;
      readonly kubeProxyVersion?: string;
      readonly osImage: string;
      readonly operatingSystem?: string;
      readonly containerRuntimeVersion: string;
      readonly architecture: string;
      readonly kernelVersion?: string;
    };
    readonly addresses: { readonly type: string; readonly address: string }[];
  };
  readonly spec: {
    readonly taints?: { readonly key: string; readonly value?: string; readonly effect: string }[];
    readonly unschedulable?: boolean;
  };
}

// Event

/**
 * An event from GET /api/v1/events (api.DedupedEvent). Repeats of the same
 * event for the same object are merged, so count and firstSeen span them all.
 */
export interface KubeEvent {
  readonly deduplicationKey: string;
  readonly type: "Normal" | "Warning";
  /** "normal", "warning", or "error" for warnings that usually need someone to act. */
  readonly severity: "normal" | "warning" | "error";
  readonly reason: string;
  readonly message: string;
  readonly namespace?: string;
  readonly involvedObject: {
    readonly kind: string;
    readonly name: string;
    readonly namespace?: string;
    readonly uid?: string;
  };
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly count: number;
  /** The component that reported it, e.g. "kubelet" or "default-scheduler". */
  readonly source: string;
}

// Metrics

/**
 * Cluster-wide usage from GET /api/v1/metrics/cluster (api.ClusterMetricsSummary).
 * Percentages are usage over node allocatable. The server sends only
 * percentages; callers work out absolute numbers from node allocatable.
 */
export interface ClusterMetrics {
  readonly cpu: { readonly cpuUsagePercent?: number; readonly timestamp?: string } | null;
  readonly memory: { readonly memoryUsagePercent?: number; readonly timestamp?: string } | null;
  /** Identifies the metrics backend: "prometheus" or "metrics-server". */
  readonly source?: string;
}

/** Resource usage metrics for a single Pod, sourced from the Metrics API. */
export interface PodMetrics {
  readonly podName: string;
  readonly namespace: string;
  readonly cpuUsagePercent: number;
  readonly memoryUsagePercent: number;
  readonly cpuCores: number;
  readonly memoryBytes: number;
  /** Each container's usage; only the single-pod endpoint sends it. */
  readonly containers?: ReadonlyArray<{ readonly name: string; readonly cpuCores: number; readonly memoryBytes: number }>;
}

// Cluster Info (multi-distribution support)

/** Known Kubernetes distribution identifiers detected by the backend. */
export type ClusterProvider =
  | "openshift"
  | "okd"
  | "eks"
  | "aks"
  | "gke"
  | "k3s"
  | "k0s"
  | "microk8s"
  | "minikube"
  | "kind"
  | "docker-desktop"
  | "rancher"
  | "tanzu"
  | "codeready"
  | "aro"
  | "rosa"
  | "oke"
  | "doks"
  | "lke"
  | "civo"
  | "vke"
  | "scaleway"
  | "k3d"
  | "orbstack"
  | "rancher-desktop"
  | "podman-desktop"
  | "colima"
  | "talos"
  | "kubernetes"
  | "generic";

/** Detected cluster metadata including provider, version, and available add-ons. */
export interface ClusterInfo {
  readonly provider: ClusterProvider;
  readonly providerDisplayName: string;
  readonly kubernetesVersion: string;
  readonly version?: string;
  readonly platform: string;
  readonly gitVersion: string;
  readonly isOpenShift: boolean;
  readonly hasMetricsServer: boolean;
  readonly hasPrometheus: boolean;
  readonly hasIstio: boolean;
  readonly hasCertManager: boolean;
  readonly hasArgoCD: boolean;
  /** Argo Rollouts' Rollout CRD is installed (it shares argoproj.io with Argo CD). */
  readonly hasArgoRollouts?: boolean;
  readonly hasKnative: boolean;
  readonly hasFluxCD: boolean;
  readonly hasCrossplane: boolean;
  readonly hasVelero: boolean;
  readonly hasGatewayAPI: boolean;
  readonly hasOPA: boolean;
  readonly hasKyverno: boolean;
  readonly hasVPA: boolean;
  readonly hasLeases: boolean;
  readonly supportsProjects: boolean;
  readonly supportsRoutes: boolean;
  readonly supportsDeploymentConfigs: boolean;
  readonly supportsBuildConfigs: boolean;
  readonly supportsImageStreams: boolean;
  readonly openShiftVersion?: string;
  readonly availableApiGroups: string[];
  readonly nodeCount: number;
  readonly namespaceCount: number;
  readonly detectedAt: string;
  readonly currentContext?: string;
  readonly isInCluster?: boolean;
  /** Whether the local shell feature is available on the backend. */
  readonly localShellEnabled?: boolean;
  /** Why --local-shell didn't turn the local shell on, when it didn't. */
  readonly localShellOff?: LocalShellOff;
  /** Whether this KubeGlass serves MCP over HTTP at /mcp (local auth mode, on this computer only). */
  readonly mcpHttp?: boolean;
  /** Why it doesn't, when it doesn't. */
  readonly mcpHttpOff?: "auth_mode" | "exposed";
}

/** Why the server kept the shell on this computer off although KubeGlass was started with --local-shell. */
export type LocalShellOff = "exposed" | "read_only" | "auth_mode" | "in_cluster" | "windows";

// Context

/** A kubeconfig context (cluster + user + namespace combination). */
export interface KubeContext {
  readonly name: string;
  readonly cluster: string;
  readonly namespace?: string;
  readonly isCurrent: boolean;
  /** Set for the kubeconfig's current-context, the one kubectl uses. */
  readonly kubeconfigCurrent?: boolean;
  /** Why KubeGlass can't use the kubeconfig's current context, when it started on another one. */
  readonly problem?: string;
  readonly authInfoType?: string;
  readonly serverUrl?: string;
  /** The name Headlamp gave the context in the kubeconfig (headlamp_info customName). */
  readonly displayName?: string;
}

// ResourceQuota

export interface ResourceQuota {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly hard: Record<string, string>;
    readonly scopes?: string[];
  };
  readonly status: {
    readonly hard: Record<string, string>;
    readonly used: Record<string, string>;
  };
}

// Lease

export interface Lease {
  readonly metadata: ObjectMeta;
  readonly spec?: {
    readonly holderIdentity?: string;
    readonly leaseDurationSeconds?: number;
    readonly acquireTime?: string;
    readonly renewTime?: string;
    readonly leaseTransitions?: number;
  };
}

// Cross-Cluster Comparison Types
//
// View types for the cross-cluster page. useCrossCluster.ts builds them from
// the server responses in internal/api/crosscluster_handlers.go.

/**
 * Describes a single difference found between a resource field across two clusters.
 * Used as a building block inside {@link CrossClusterDiff} and {@link DriftItem}.
 */
export interface ResourceFieldDifference {
  readonly jsonPath: string;
  readonly sourceValue: unknown;
  readonly targetValue: unknown;
  readonly type: "added" | "removed" | "changed";
}

/**
 * CrossClusterDiff - full diff result when comparing a single resource between two
 * kubeconfig contexts, including raw YAML representations and a semantic breakdown.
 */
export interface CrossClusterDiff {
  readonly sourceContext: string;
  readonly targetContext: string;
  readonly resourceKind: string;
  readonly resourceName: string;
  readonly namespace?: string;
  readonly differences: ResourceFieldDifference[];
  readonly sourceYAML: string;
  readonly targetYAML: string;
  readonly diffSummary: {
    readonly added: number;
    readonly removed: number;
    readonly changed: number;
  };
}

/**
 * CrossClusterCompareResult - aggregated comparison of resources of a given kind
 * across multiple cluster contexts, providing a matrix view.
 */
export interface CrossClusterCompareResult {
  readonly contexts: string[];
  readonly resourceKind: string;
  readonly namespace?: string;
  /** Each cluster's objects, or why it gave none: reason is forbidden, not_installed, no_answer and so on, error the cluster's words. */
  readonly matrix: Record<string, { readonly items: DynamicResource[]; readonly error?: string; readonly reason?: string; readonly count: number }>;
}

// Drift Detection Types

/**
 * DriftItem - an individual drift detection result for a single resource
 * that differs between a reference cluster and a target cluster.
 */
export interface DriftItem {
  readonly resource: {
    readonly group: string;
    readonly version: string;
    readonly kind: string;
    readonly name: string;
    readonly namespace?: string;
  };
  readonly severity: "critical" | "warning" | "info";
  readonly sourceCluster: string;
  readonly targetCluster: string;
  readonly differences: ResourceFieldDifference[];
  readonly presentInSource: boolean;
  readonly presentInTarget: boolean;
}

/** A list the comparison with a reference couldn't make, so what it holds wasn't compared. */
export interface DriftListError {
  readonly cluster: string;
  /** The cluster is the reference. */
  readonly reference: boolean;
  /** The kind whose list failed, when it wasn't the whole cluster. */
  readonly kind?: string;
  /** Its GVR key, as DriftReport.resources names it ("v1/configmaps"). */
  readonly resource?: string;
  readonly namespace?: string;
  readonly reason: "forbidden" | "not_installed" | "no_answer" | "refused_credentials" | "no_clients" | "failed";
  readonly message?: string;
}

/**
 * DriftReport - aggregated report produced by the drift-detection engine,
 * comparing a reference context against one or more target contexts.
 */
export interface DriftReport {
  readonly referenceContext: string;
  readonly targetContexts: string[];
  readonly generatedAt: string;
  readonly summary: {
    /** Distinct resources with drift (the server does not report how many were scanned). */
    readonly driftedResources: number;
    readonly criticalCount: number;
    readonly warningCount: number;
    readonly infoCount: number;
    readonly totalClusters: number;
  };
  readonly items: DriftItem[];
  /** Lists that failed; what they hold wasn't compared. */
  readonly errors: DriftListError[];
  /** The GVR keys asked for ("apps/v1/deployments", "v1/configmaps"). */
  readonly resources?: string[];
  /** The namespaces asked for; none for every namespace. */
  readonly namespaces?: string[];
}

// Fleet Management Types

/**
 * Why a check of a cluster got no answer KubeGlass could use
 * (api.Unreached): the page puts it in its words (fleetRows.ts).
 */
export interface Unreached {
  readonly reason: "noAnswer" | "slow" | "pluginMissing" | "pluginFailed" | "certificateHost" | "certificateAuthority" | "certificateExpired"
    | "certificate" | "credentials" | "clientCertificateExpired" | "clientCertificateRejected" | "tlsRefused" | "actFor" | "refusedUser"
    | "badEntry" | "tokenOther" | (string & {});
  /** The kubeconfig's credential plugin. */
  readonly program?: string;
  /** The name the API server's certificate was checked for, and the names it is for. */
  readonly host?: string;
  readonly names?: string[];
  /** When a certificate expired (RFC 3339). */
  readonly date?: string;
  /** More of what was said, as it was said: a plugin's error or install hint, why an entry can't be used. */
  readonly detail?: string;
}

/** Health status for a single cluster context. */
export interface ClusterHealthSummary {
  readonly context: string;
  readonly status: 'healthy' | 'warning' | 'critical' | 'unreachable' | 'unknown';
  readonly provider: string;
  readonly nodeCount: number;
  readonly readyNodeCount?: number;
  readonly podCount: number;
  readonly warningCount: number;
  readonly crashLoopCount: number;
  readonly latencyMs?: number;
  readonly lastChecked: string;
  readonly version?: string;
  readonly region?: string;
  readonly error?: string;
  readonly why?: Unreached;
  /** The server asks it again in the background. */
  readonly rechecking?: boolean;
}

/** Fleet-wide totals (api.FleetHealthSummary). */
export interface FleetHealthSummary {
  readonly totalClusters: number;
  readonly healthyClusters: number;
  readonly warningClusters: number;
  readonly criticalClusters: number;
  readonly unreachableClusters: number;
  readonly totalNodes: number;
  readonly totalPods: number;
  readonly totalRegions: number;
}

/** Fleet-wide aggregated health across all clusters (api.FleetHealthResponse). */
export interface FleetHealthResponse {
  readonly clusters: ClusterHealthSummary[];
  readonly summary: FleetHealthSummary;
  readonly providerDistribution: Record<string, number>;
  readonly statusDistribution: Record<string, number>;
  readonly regionDistribution: Record<string, number>;
  readonly regions: RegionHealthSummary[];
  readonly timestamp: string;
}

/** Per-region aggregate health summary. */
export interface RegionHealthSummary {
  readonly region: string;
  readonly totalClusters: number;
  readonly healthyClusters: number;
  readonly warningClusters: number;
  readonly criticalClusters: number;
  readonly unreachableClusters: number;
  readonly totalNodes: number;
  readonly totalPods: number;
  readonly avgLatencyMs: number;
}
