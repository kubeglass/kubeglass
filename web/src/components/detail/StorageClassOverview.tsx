// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { Expand, Layers, Recycle, RotateCcw, Trash2 } from "lucide-react";
import { memo } from "react";

import { ScrollX } from "@/components/shared/ScrollX";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import type { StorageClass } from "@/types/kubernetes";

import { MetaRow } from "./shared";
function reclaimPolicyBadge(policy?: string) {
  switch (policy) {
    case "Delete":
      return { icon: Trash2, color: "text-status-error", bg: "bg-status-error-muted" };
    case "Retain":
      return { icon: RotateCcw, color: "text-status-success", bg: "bg-status-success-muted" };
    case "Recycle":
      return { icon: Recycle, color: "text-status-warning", bg: "bg-status-warning-muted" };
    default:
      return { icon: Trash2, color: "text-content-tertiary", bg: "bg-surface-inset" };
  }
}

/** Renders StorageClass info: provisioner badge, reclaim policy, volume binding mode, expansion support, and parameters table. */
export const StorageClassOverview = memo(function StorageClassOverview({ data }: { data: StorageClass }) {
  const reclaimPolicy = data?.reclaimPolicy ?? "Delete";
  const rp = reclaimPolicyBadge(reclaimPolicy);
  const ReclaimIcon = rp.icon;
  const isDefault = data?.metadata?.annotations?.["storageclass.kubernetes.io/is-default-class"] === "true";
  const params = data?.parameters ?? {};
  const paramEntries = Object.entries(params);

  return (
    <div className="kg-card-flat p-4 space-y-3">
      {/* Header with default badge */}
      <div className="flex items-center justify-between">
        <h2 className="kg-section-title">
          <Layers className="w-4 h-4" />
          {t("storageClassOverview.storageclassInfo")}
        </h2>
        {isDefault && (
          <span className="kg-badge text-xs text-accent bg-accent-muted font-semibold">
            {t("storageClassOverview.default")}
          </span>
        )}
      </div>

      {/* Provisioner highlight */}
      <div className="p-3 rounded-lg bg-surface-inset border border-border">
        <div className="text-xs text-content-tertiary mb-1">{t("storageClassOverview.provisioner")}</div>
        <div className="text-sm font-mono text-content font-medium break-all">{data?.provisioner ?? "-"}</div>
      </div>

      {/* Key details */}
      <dl className="space-y-2 text-sm">
        <div className="flex items-baseline justify-between py-1 border-b border-border">
          <dt className="text-content-tertiary text-xs">{t("storageClassOverview.reclaimPolicy")}</dt>
          <dd className="text-xs text-right">
            <span className={cn("kg-badge text-xs font-medium gap-1", rp.color, rp.bg)}>
              <ReclaimIcon className="w-3 h-3" />
              {reclaimPolicy}
            </span>
          </dd>
        </div>
        <MetaRow label={t("storageClassOverview.volumeBinding")} value={data?.volumeBindingMode ?? "Immediate"} />
        <div className="flex items-baseline justify-between py-1 border-b border-border last:border-0">
          <dt className="text-content-tertiary text-xs">{t("storageClassOverview.allowExpansion")}</dt>
          <dd className="text-xs text-right">
            {data?.allowVolumeExpansion ? (
              <span className="kg-badge text-xs text-status-success bg-status-success-muted gap-0.5">
                <Expand className="w-3 h-3" />
                {t("common.yes")}
              </span>
            ) : (
              <span className="text-content-tertiary">{t("common.no")}</span>
            )}
          </dd>
        </div>
      </dl>

      {/* Parameters */}
      {paramEntries.length > 0 && (
        <div>
          <h3 className="text-xs text-content-tertiary mb-2">{t("storageClassOverview.parameters", { count: paramEntries.length })}</h3>
          <ScrollX label={t("storageClassOverview.parameters", { count: paramEntries.length })}>
            <table className="w-full text-xs">
              <thead>
                <tr className="text-content-tertiary border-b border-border">
                  <th className="text-left py-1 pr-3 font-medium">{t("storageClassOverview.key")}</th>
                  <th className="text-left py-1 font-medium">{t("storageClassOverview.value")}</th>
                </tr>
              </thead>
              <tbody>
                {paramEntries.map(([k, v]) => (
                  <tr key={k} className="border-b border-border last:border-0">
                    <td className="py-1.5 pr-3 font-mono text-content-tertiary">{k}</td>
                    <td className="py-1.5 font-mono text-content-secondary break-all">{String(v)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollX>
        </div>
      )}
    </div>
  );
});