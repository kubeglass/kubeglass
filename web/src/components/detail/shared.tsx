// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { memo, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import type {
ConfigMap, CronJob, DaemonSet, Deployment, Endpoints, Ingress,   Job,   KubeNode, NetworkPolicy, PersistentVolume,   PersistentVolumeClaim,   Pod, ReplicaSet,
Secret,
Service, ServiceAccount,
StatefulSet, StorageClass,
} from "@/types/kubernetes";

/** Union of all Kubernetes resource types used across overview components */
export type AnyKubeResource = Pod | Deployment | Service | ConfigMap | Secret
  | PersistentVolumeClaim | PersistentVolume | StorageClass
  | KubeNode | Ingress | StatefulSet | DaemonSet | ReplicaSet
  | Job | CronJob | NetworkPolicy | Endpoints | ServiceAccount;

/** Conditions that are healthy when False: a node under no pressure, a workload with no failure. */
const HEALTHY_WHEN_FALSE = new Set(["MemoryPressure", "DiskPressure", "PIDPressure", "NetworkUnavailable", "ReplicaFailure", "Failed", "Stalled"]);

/** Whether a condition is good: True, or False for one that names a trouble (DiskPressure). */
export function conditionHealthy(type: string, status: string): boolean {
  return HEALTHY_WHEN_FALSE.has(type) ? status === "False" : status === "True";
}

/**
 * Displays a single metadata key-value row inside resource detail panels.
 * `value` accepts strings or React nodes (e.g. DrillableLink) for
 * clickable drill-down navigation.
 */
export const MetaRow = memo(function MetaRow({ label, value, mono, children }: { label: string; value?: string; mono?: boolean; children?: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5 border-b border-border last:border-0">
      <dt className="shrink-0 kg-text-small text-content-tertiary">{label}</dt>
      <dd className={cn("min-w-0 text-right kg-text-small text-content-secondary", mono && "kg-text-mono")}>
        {children ?? value}
      </dd>
    </div>
  );
});

