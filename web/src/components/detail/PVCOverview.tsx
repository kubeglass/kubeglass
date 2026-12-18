// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Clock, HardDrive, XCircle } from "lucide-react";
import { memo } from "react";

import type { PromQueryResponse } from "@/hooks/observability/usePromQuery";
import { t } from "@/i18n";
import { stateText } from "@/kinds/status";
import { apiClient } from "@/lib/api";
import { formatMemory, quantityValue } from "@/lib/quantity";
import { cn } from "@/lib/utils";
import type { PersistentVolumeClaim } from "@/types/kubernetes";

import { DrillableLink } from "./DrillableLink";
import { MetaRow } from "./shared";
function pvcPhaseBadge(phase?: string) {
  switch (phase) {
    case "Bound":
      return { icon: CheckCircle2, color: "text-status-success", bg: "bg-status-success-muted", label: stateText("Bound") };
    case "Pending":
      return { icon: Clock, color: "text-status-warning", bg: "bg-status-warning-muted", label: stateText("Pending") };
    case "Lost":
      return { icon: XCircle, color: "text-status-error", bg: "bg-status-error-muted", label: stateText("Lost") };
    default:
      return { icon: AlertTriangle, color: "text-content-tertiary", bg: "bg-surface-inset", label: phase ?? t("common.unknown") };
  }
}

function formatAccessModes(modes?: string[]): string {
  if (!modes || modes.length === 0) return "-";
  const map: Record<string, string> = {
    ReadWriteOnce: "RWO",
    ReadOnlyMany: "ROX",
    ReadWriteMany: "RWX",
    ReadWriteOncePod: "RWOP",
  };
  return modes.map((m) => map[m] ?? m).join(", ");
}

/**
 * How much of a bound claim's volume is used, from the kubelet's volume
 * stats in Prometheus. Undefined while unknown: no Prometheus, no access to
 * it, or a volume the kubelet doesn't report on (most block and some CSI
 * volumes).
 */
function usePvcUsedBytes(namespace: string, name: string, enabled: boolean): number | undefined {
  const { data } = useQuery({
    queryKey: ["pvc-used-bytes", namespace, name],
    queryFn: async ({ signal }) => {
      const query = `kubelet_volume_stats_used_bytes{namespace=${JSON.stringify(namespace)},persistentvolumeclaim=${JSON.stringify(name)}}`;
      const res = await apiClient.post<PromQueryResponse>("/api/v1/metrics/query", { query, type: "instant" }, { signal, retries: 0 });
      const value = res?.instant?.[0]?.value;
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    },
    enabled: enabled && !!namespace && !!name,
    staleTime: 60_000,
    refetchInterval: 120_000,
    retry: false,
  });
  return data ?? undefined;
}

/** Fuller is warmer: amber from 85%, red from 95%, as the PVC-filling-up alerts go. */
const usedColor = (pct: number) => (pct >= 95 ? "bg-status-error" : pct >= 85 ? "bg-status-warning" : "bg-accent");

/** Displays PVC details: status badge, capacity (with how much is used, when known), bound volume link, storage class, and access modes. */
export const PVCOverview = memo(function PVCOverview({ data, namespace: _ns }: { data: PersistentVolumeClaim; namespace?: string }) {
  const phase = data?.status?.phase ?? "Unknown";
  const badge = pvcPhaseBadge(phase);
  const StatusIcon = badge.icon;
  const capacity = data?.status?.capacity?.storage ?? "-";
  const requested = data?.spec?.resources?.requests?.storage ?? "-";
  const capacityBytes = quantityValue(capacity);
  const used = usePvcUsedBytes(data?.metadata?.namespace ?? "", data?.metadata?.name ?? "", phase === "Bound" && !!capacityBytes);
  const usedPct = used !== undefined && capacityBytes ? Math.min(100, (used / capacityBytes) * 100) : undefined;

  return (
    <div className="kg-card-flat p-4 space-y-3">
      {/* Header with status badge */}
      <div className="flex items-center justify-between">
        <h2 className="kg-section-title">
          <HardDrive className="w-4 h-4" />
          {t("pvcOverview.pvcInfo")}
        </h2>
        <span className={cn("kg-badge text-xs font-semibold gap-1", badge.color, badge.bg)}>
          <StatusIcon className="w-3 h-3" />
          {badge.label}
        </span>
      </div>

      {/* Capacity visual */}
      {capacity !== "-" && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="text-content-tertiary">{t("pvcOverview.capacity")}</span>
            <span className="text-content font-mono font-medium tabular-nums">
              {used !== undefined && usedPct !== undefined
                ? t("pvcOverview.usedOf", { used: formatMemory(used), capacity, percent: Math.round(usedPct) })
                : capacity}
            </span>
          </div>
          {/* A bar only for what is known to be used; a full bar for the size alone read as a full disk. */}
          {usedPct !== undefined && (
            <div
              className="h-2 bg-surface-inset rounded-full overflow-hidden"
              role="meter"
              aria-label={t("pvcOverview.pvcUsed")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(usedPct)}
            >
              <div className={cn("h-full rounded-full", usedColor(usedPct))} style={{ width: `${usedPct}%` }} />
            </div>
          )}
          {requested !== capacity && (
            <div className="text-xs text-content-tertiary text-right">
              {t("pvcOverview.requested", { requested })}
            </div>
          )}
        </div>
      )}

      {/* Key-value details */}
      <dl className="space-y-2 text-sm">
        <div className="flex items-baseline justify-between py-1 border-b border-border">
          <dt className="text-content-tertiary text-xs">{t("pvcOverview.volume")}</dt>
          <dd className="text-xs text-right font-mono">
            {data?.spec?.volumeName ? (
              <DrillableLink kind="persistentvolume" name={data.spec.volumeName} namespace="_" />
            ) : (
              <span className="text-content-tertiary italic">{t("pvcOverview.unbound")}</span>
            )}
          </dd>
        </div>
        <MetaRow label={t("pvcOverview.storageClass")}>
          {data?.spec?.storageClassName ? (
            <DrillableLink kind="storageclass" name={data.spec.storageClassName} namespace="_" />
          ) : (
            <span className="text-content-tertiary">-</span>
          )}
        </MetaRow>
        <div className="flex items-baseline justify-between py-1 border-b border-border last:border-0">
          <dt className="text-content-tertiary text-xs">{t("pvcOverview.accessModes")}</dt>
          <dd className="text-xs text-right">
            <div className="flex flex-wrap gap-1 justify-end">
              {(data?.spec?.accessModes ?? []).map((mode) => (
                <span key={mode} className="kg-badge text-xs text-content-secondary bg-surface-inset font-mono">
                  {formatAccessModes([mode])}
                </span>
              ))}
              {(!data?.spec?.accessModes || data.spec.accessModes.length === 0) && (
                <span className="text-content-tertiary">-</span>
              )}
            </div>
          </dd>
        </div>
        {data?.spec?.volumeMode && (
          <MetaRow label={t("pvcOverview.volumeMode")} value={data.spec.volumeMode} />
        )}
      </dl>
    </div>
  );
});