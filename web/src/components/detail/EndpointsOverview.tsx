// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { AlertTriangle, ArrowRightLeft, CheckCircle2 } from "lucide-react";
import { memo } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import type { Endpoints } from "@/types/kubernetes";

import { MetaRow } from "./shared";
/** Displays Endpoints details: health summary bar, per-subset breakdown, ready/not-ready addresses, and port mappings. */
export const EndpointsOverview = memo(function EndpointsOverview({ data }: { data: Endpoints }) {
  const subsets = data?.subsets ?? [];
  const readyCount = subsets.reduce((sum: number, s: { addresses?: unknown[]; notReadyAddresses?: unknown[] }) => sum + (s.addresses?.length ?? 0), 0);
  const notReadyCount = subsets.reduce((sum: number, s: { notReadyAddresses?: unknown[] }) => sum + (s.notReadyAddresses?.length ?? 0), 0);
  const totalAddresses = readyCount + notReadyCount;
  const healthPct = totalAddresses > 0 ? Math.round((readyCount / totalAddresses) * 100) : 0;

  return (
    <div className="kg-card-flat p-4 space-y-3">
      {/* Header with health indicator */}
      <div className="flex items-center justify-between">
        <h2 className="kg-section-title">
          <ArrowRightLeft className="w-4 h-4" />
          {t("endpointsOverview.endpointsInfo")}
        </h2>
        {totalAddresses > 0 && (
          <div className="flex items-center gap-1.5">
            {notReadyCount === 0 ? (
              <CheckCircle2 className="w-3.5 h-3.5 text-status-success" />
            ) : (
              <AlertTriangle className="w-3.5 h-3.5 text-status-warning" />
            )}
            <span className={cn(
              "text-xs font-medium",
              notReadyCount === 0 ? "text-status-success" : "text-status-warning",
            )}>
              {notReadyCount === 0 ? t("endpointsOverview.allHealthy") : t("endpointsOverview.notReady", { notReadyCount })}
            </span>
          </div>
        )}
      </div>

      {/* Health bar */}
      {totalAddresses > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="text-content-tertiary">
              {t("endpointsOverview.readyTotal", { readyCount, totalAddresses })}
            </span>
            <span className="text-content-tertiary tabular-nums">{healthPct}%</span>
          </div>
          <div
            className="h-2 bg-surface-inset rounded-full overflow-hidden"
            role="progressbar"
            aria-valuenow={healthPct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={t("endpointsOverview.endpointHealth", { healthPct })}
          >
            <div
              className={cn(
                "h-full rounded-full transition-all duration-300",
                healthPct === 100 ? "bg-status-success" : healthPct > 0 ? "bg-status-warning" : "bg-status-error",
              )}
              style={{ width: `${healthPct}%` }}
            />
          </div>
        </div>
      )}

      {/* Summary */}
      <dl className="space-y-2 text-sm">
        <MetaRow label={t("endpointsOverview.subsets")} value={String(subsets.length)} />
        <div className="flex items-baseline justify-between py-1 border-b border-border">
          <dt className="text-content-tertiary text-xs">{t("endpointsOverview.readyAddresses")}</dt>
          <dd className={cn("text-xs text-right font-mono tabular-nums", readyCount > 0 ? "text-status-success" : "text-content-tertiary")}>
            {readyCount}
          </dd>
        </div>
        <div className="flex items-baseline justify-between py-1 border-b border-border last:border-0">
          <dt className="text-content-tertiary text-xs">{t("endpointsOverview.notReady2")}</dt>
          <dd className={cn("text-xs text-right font-mono tabular-nums", notReadyCount > 0 ? "text-status-warning" : "text-content-tertiary")}>
            {notReadyCount}
          </dd>
        </div>
      </dl>

      {/* Per-subset breakdown */}
      {subsets.length > 0 && (
        <div>
          <h3 className="text-xs text-content-tertiary mb-2">{t("endpointsOverview.subsets2", { count: subsets.length })}</h3>
          <div className="space-y-2">
            {subsets.map((s: { addresses?: Array<{ ip?: string; targetRef?: { name?: string } }>; notReadyAddresses?: Array<{ ip?: string; targetRef?: { name?: string } }>; ports?: Array<{ port: number; protocol?: string; name?: string }> }, i: number) => {
              const subReady = s.addresses?.length ?? 0;
              const subNotReady = s.notReadyAddresses?.length ?? 0;
              const subPorts = (s.ports ?? []).map((p) => `${p.port}/${p.protocol ?? "TCP"}${p.name ? ` (${p.name})` : ""}`);
              return (
                <div key={i} className="p-3 rounded-lg bg-surface-inset border border-border space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-content">{t("endpointsOverview.subset", { value: i + 1 })}</span>
                    <div className="flex items-center gap-2 text-xs">
                      <span className={cn("tabular-nums", subReady > 0 ? "text-status-success" : "text-content-tertiary")}>
                        {t("endpointsOverview.ready", { subReady })}
                      </span>
                      {subNotReady > 0 && (
                        <span className="text-status-warning tabular-nums">{t("endpointsOverview.notReady3", { subNotReady })}</span>
                      )}
                    </div>
                  </div>
                  {subPorts.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {subPorts.map((p, pi) => (
                        <span key={pi} className="kg-badge text-xs text-content-secondary bg-surface-secondary font-mono">
                          {p}
                        </span>
                      ))}
                    </div>
                  )}
                  {/* The addresses, not ready ones after the ready ones, in the warning color. */}
                  {subReady + subNotReady > 0 && (
                    <div className="flex flex-wrap gap-1 mt-1">
                      {[...(s.addresses ?? []).map((addr) => ({ addr, ready: true })), ...(s.notReadyAddresses ?? []).map((addr) => ({ addr, ready: false }))].map(({ addr, ready }, ai) => (
                        <span key={ai} className={cn("text-xs font-mono bg-surface-secondary px-1.5 py-0.5 rounded", ready ? "text-content-tertiary" : "text-status-warning")}>
                          {addr.ip}{addr.targetRef?.name ? ` (${addr.targetRef.name})` : ""}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
});