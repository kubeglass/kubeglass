// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { AlertTriangle, CheckCircle2, Clock, Database, Link2, XCircle } from "lucide-react";
import { memo } from "react";

import { t } from "@/i18n";
import { stateText } from "@/kinds/status";
import { cn } from "@/lib/utils";
import type { PersistentVolume } from "@/types/kubernetes";

import { DrillableLink } from "./DrillableLink";
import { MetaRow } from "./shared";
function pvPhaseBadge(phase?: string) {
  switch (phase) {
    case "Available":
      return { icon: CheckCircle2, color: "text-status-success", bg: "bg-status-success-muted", label: stateText("Available") };
    case "Bound":
      return { icon: Link2, color: "text-status-info", bg: "bg-status-info-muted", label: stateText("Bound") };
    case "Released":
      return { icon: Clock, color: "text-status-warning", bg: "bg-status-warning-muted", label: stateText("Released") };
    case "Failed":
      return { icon: XCircle, color: "text-status-error", bg: "bg-status-error-muted", label: stateText("Failed") };
    default:
      return { icon: AlertTriangle, color: "text-content-tertiary", bg: "bg-surface-inset", label: phase ?? t("common.unknown") };
  }
}

function reclaimPolicyStyle(policy?: string) {
  switch (policy) {
    case "Delete":
      return "text-status-error bg-status-error-muted";
    case "Retain":
      return "text-status-success bg-status-success-muted";
    case "Recycle":
      return "text-status-warning bg-status-warning-muted";
    default:
      return "text-content-tertiary bg-surface-inset";
  }
}

/** Shows PersistentVolume details: status badge, capacity, reclaim policy badge, access modes, and backing storage info. */
export const PersistentVolumeOverview = memo(function PersistentVolumeOverview({ data }: { data: PersistentVolume }) {
  const phase = data?.status?.phase ?? "Unknown";
  const badge = pvPhaseBadge(phase);
  const StatusIcon = badge.icon;
  const capacity = data?.spec?.capacity?.storage ?? "-";
  const reclaimPolicy = data?.spec?.persistentVolumeReclaimPolicy ?? "Delete";
  const accessModes = data?.spec?.accessModes ?? [];
  const modeMap: Record<string, string> = {
    ReadWriteOnce: "RWO",
    ReadOnlyMany: "ROX",
    ReadWriteMany: "RWX",
    ReadWriteOncePod: "RWOP",
  };

  return (
    <div className="kg-card-flat p-4 space-y-3">
      {/* Header with status badge */}
      <div className="flex items-center justify-between">
        <h2 className="kg-section-title">
          <Database className="w-4 h-4" />
          {t("pvOverview.persistentvolumeInfo")}
        </h2>
        <span className={cn("kg-badge text-xs font-semibold gap-1", badge.color, badge.bg)}>
          <StatusIcon className="w-3 h-3" />
          {badge.label}
        </span>
      </div>

      {/* Capacity highlight */}
      {capacity !== "-" && (
        <div className="flex items-center gap-3 p-3 rounded-lg bg-surface-inset border border-border">
          <div className="p-2 rounded-lg bg-accent-muted">
            <Database className="w-4 h-4 text-accent" />
          </div>
          <div>
            <div className="text-lg font-bold text-content tabular-nums">{capacity}</div>
            <div className="text-xs text-content-tertiary">{t("pvOverview.totalCapacity")}</div>
          </div>
        </div>
      )}

      {/* Key-value details */}
      <dl className="space-y-2 text-sm">
        <div className="flex items-baseline justify-between py-1 border-b border-border">
          <dt className="text-content-tertiary text-xs">{t("pvOverview.accessModes")}</dt>
          <dd className="text-xs text-right">
            <div className="flex flex-wrap gap-1 justify-end">
              {accessModes.map((mode) => (
                <span key={mode} className="kg-badge text-xs text-content-secondary bg-surface-inset font-mono">
                  {modeMap[mode] ?? mode}
                </span>
              ))}
              {accessModes.length === 0 && <span className="text-content-tertiary">-</span>}
            </div>
          </dd>
        </div>
        <div className="flex items-baseline justify-between py-1 border-b border-border">
          <dt className="text-content-tertiary text-xs">{t("pvOverview.reclaimPolicy")}</dt>
          <dd className="text-xs text-right">
            <span className={cn("kg-badge text-xs font-medium", reclaimPolicyStyle(reclaimPolicy))}>
              {reclaimPolicy}
            </span>
          </dd>
        </div>
        <MetaRow label={t("pvOverview.storageClass")}>
          {data?.spec?.storageClassName ? (
            <DrillableLink kind="storageclass" name={data.spec.storageClassName} namespace="_" />
          ) : (
            <span className="text-content-tertiary">-</span>
          )}
        </MetaRow>
        <MetaRow label={t("pvOverview.volumeMode")} value={data?.spec?.volumeMode ?? "Filesystem"} />
      </dl>

      {/* Claim reference */}
      {data?.spec?.claimRef && (
        <div>
          <h3 className="text-xs text-content-tertiary mb-2 flex items-center gap-1.5">
            <Link2 className="w-3 h-3" />
            {t("pvOverview.boundClaim")}
          </h3>
          <div className="p-2 rounded-md bg-surface-inset border border-border flex items-center gap-2">
            <DrillableLink
              kind="persistentvolumeclaim"
              name={data.spec.claimRef.name ?? ""}
              namespace={data.spec.claimRef.namespace ?? ""}
              displayText={`${data.spec.claimRef.namespace}/${data.spec.claimRef.name}`}
            />
          </div>
        </div>
      )}

      {/* Backing storage */}
      {(data?.spec?.nfs || data?.spec?.hostPath) && (
        <div>
          <h3 className="text-xs text-content-tertiary mb-2">{t("pvOverview.backingStorage")}</h3>
          <dl className="space-y-2 text-sm">
            {data?.spec?.nfs && (
              <>
                <MetaRow label={t("common.type")} value="NFS" />
                <MetaRow label={t("pvOverview.nfsServer")} value={data.spec.nfs.server ?? "-"} mono />
                <MetaRow label={t("pvOverview.nfsPath")} value={data.spec.nfs.path ?? "-"} mono />
              </>
            )}
            {data?.spec?.hostPath && (
              <>
                <MetaRow label={t("common.type")} value="HostPath" />
                <MetaRow label={t("pvOverview.hostPath")} value={data.spec.hostPath.path ?? "-"} mono />
              </>
            )}
          </dl>
        </div>
      )}
    </div>
  );
});