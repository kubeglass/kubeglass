// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Workload resource types
//
// Pods, Deployments, StatefulSets, DaemonSets, Jobs, CronJobs,
// ReplicaSets, autoscalers, and related workload types.

import type { ObjectMeta } from './core';

// Pod

/**
 * Status of an individual container within a Pod.
 * @see https://kubernetes.io/docs/reference/kubernetes-api/workload-resources/pod-v1/#ContainerStatus
 */
export interface ContainerStatus {
  readonly name: string;
  readonly ready: boolean;
  readonly restartCount: number;
  readonly image: string;
  readonly state: {
    readonly running?: { readonly startedAt: string };
    readonly waiting?: { readonly reason: string; readonly message?: string };
    readonly terminated?: { readonly reason: string; readonly exitCode: number; readonly finishedAt: string };
  };
}

/** CPU and memory as Kubernetes quantities ("250m", "128Mi"). */
interface CpuMemory {
  readonly cpu?: string;
  readonly memory?: string;
}

export interface Pod {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly nodeName?: string;
    readonly containers: {
      readonly name: string;
      readonly image: string;
      readonly ports?: { readonly containerPort: number; readonly protocol: string }[];
      readonly resources?: { readonly requests?: CpuMemory; readonly limits?: CpuMemory };
    }[];
    /** restartPolicy Always makes one a sidecar, which runs as long as the pod. */
    readonly initContainers?: {
      readonly name: string;
      readonly restartPolicy?: string;
      readonly resources?: { readonly requests?: CpuMemory; readonly limits?: CpuMemory };
    }[];
    /** What the RuntimeClass adds for running the pod. */
    readonly overhead?: CpuMemory;
    /** Pod-level resources (PodLevelResources), which replace the containers' sum. */
    readonly resources?: { readonly requests?: CpuMemory; readonly limits?: CpuMemory };
    readonly restartPolicy?: string;
    readonly serviceAccountName?: string;
  };
  readonly status: {
    readonly phase: "Pending" | "Running" | "Succeeded" | "Failed" | "Unknown";
    readonly conditions?: { readonly type: string; readonly status: string; readonly lastTransitionTime: string }[];
    readonly containerStatuses?: ContainerStatus[];
    readonly podIP?: string;
    readonly hostIP?: string;
    readonly startTime?: string;
  };
}

// Deployment

export interface Deployment {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly replicas: number;
    readonly selector: {
      readonly matchLabels: Record<string, string>;
    };
    readonly strategy?: {
      readonly type: "RollingUpdate" | "Recreate";
      readonly rollingUpdate?: { readonly maxSurge: number | string; readonly maxUnavailable: number | string };
    };
    /** kubectl rollout pause: the controller rolls out nothing until it is false again. */
    readonly paused?: boolean;
  };
  readonly status: {
    readonly replicas: number;
    readonly readyReplicas: number;
    readonly updatedReplicas: number;
    readonly availableReplicas: number;
    readonly conditions?: { readonly type: 'Available' | 'Progressing' | 'ReplicaFailure'; readonly status: string; readonly reason?: string; readonly message?: string }[];
  };
}

// StatefulSet

export interface StatefulSet {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly replicas: number;
    readonly serviceName: string;
    readonly selector: { readonly matchLabels: Record<string, string> };
    readonly updateStrategy?: { readonly type?: string; readonly rollingUpdate?: Record<string, unknown> };
    readonly podManagementPolicy?: string;
    readonly volumeClaimTemplates?: Array<{
      readonly metadata?: { readonly name?: string };
      readonly spec?: {
        readonly accessModes?: string[];
        readonly resources?: { readonly requests?: { readonly storage?: string } };
        readonly storageClassName?: string;
      };
    }>;
  };
  readonly status: {
    readonly replicas: number;
    readonly readyReplicas: number;
    readonly currentReplicas: number;
    readonly updatedReplicas: number;
    readonly currentRevision?: string;
    readonly updateRevision?: string;
  };
}

// DaemonSet

export interface DaemonSet {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly selector: { readonly matchLabels: Record<string, string> };
    readonly updateStrategy?: { readonly type?: string };
  };
  readonly status: {
    readonly currentNumberScheduled: number;
    readonly desiredNumberScheduled: number;
    readonly numberReady: number;
    readonly numberAvailable: number;
    readonly numberMisscheduled: number;
    readonly updatedNumberScheduled?: number;
  };
}

// Job / CronJob

export interface Job {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly completions?: number;
    readonly parallelism?: number;
    readonly backoffLimit?: number;
  };
  readonly status: {
    readonly succeeded?: number;
    readonly failed?: number;
    readonly active?: number;
    readonly startTime?: string;
    readonly completionTime?: string;
    readonly conditions?: Array<{ readonly type: string; readonly status: string; readonly reason?: string }>;
  };
}

export interface CronJob {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly schedule: string;
    readonly suspend?: boolean;
    readonly concurrencyPolicy?: string;
    readonly startingDeadlineSeconds?: number;
    readonly successfulJobsHistoryLimit?: number;
    readonly failedJobsHistoryLimit?: number;
    readonly jobTemplate: { readonly spec: Job['spec'] };
  };
  readonly status: {
    readonly lastScheduleTime?: string;
    readonly lastSuccessfulTime?: string;
    readonly active?: Array<{ readonly name: string; readonly namespace: string }>;
  };
}

// ReplicaSet

export interface ReplicaSet {
  readonly metadata: ObjectMeta & { readonly ownerReferences?: Array<{ readonly kind: string; readonly name: string }> };
  readonly spec: {
    readonly replicas: number;
    readonly selector: { readonly matchLabels: Record<string, string> };
  };
  readonly status: {
    readonly replicas: number;
    readonly readyReplicas: number;
    readonly availableReplicas: number;
    readonly fullyLabeledReplicas?: number;
  };
}

// HorizontalPodAutoscaler

export interface HorizontalPodAutoscaler {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly scaleTargetRef: {
      readonly apiVersion: string;
      readonly kind: string;
      readonly name: string;
    };
    readonly minReplicas?: number;
    readonly maxReplicas: number;
    readonly metrics?: Array<{
      readonly type: string;
      readonly resource?: {
        readonly name: string;
        readonly target: { readonly type: string; readonly averageUtilization?: number; readonly averageValue?: string };
      };
    }>;
  };
  readonly status: {
    readonly currentReplicas: number;
    readonly desiredReplicas: number;
    readonly currentMetrics?: Array<{
      readonly type: string;
      readonly resource?: {
        readonly name: string;
        readonly current: { readonly averageUtilization?: number; readonly averageValue?: string };
      };
    }>;
    readonly conditions?: Array<{ readonly type: string; readonly status: string; readonly reason?: string; readonly message?: string }>;
  };
}

// PodDisruptionBudget

export interface PodDisruptionBudget {
  readonly metadata: ObjectMeta;
  readonly spec: {
    readonly minAvailable?: number | string;
    readonly maxUnavailable?: number | string;
    readonly selector?: { readonly matchLabels?: Record<string, string> };
  };
  readonly status: {
    readonly currentHealthy: number;
    readonly desiredHealthy: number;
    readonly disruptionsAllowed: number;
    readonly expectedPods: number;
  };
}

// UI Types - Pod File System

/** An entry in the pod filesystem browser. */
export interface PodFileEntry {
  readonly name: string;
  readonly path: string;
  readonly type: 'file' | 'directory' | 'symlink';
  readonly size: number;
  readonly permissions: string;
  readonly owner: string;
  readonly group: string;
  readonly modifiedAt: string;
  readonly target?: string; // symlink target
}
