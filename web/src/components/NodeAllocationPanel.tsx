// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * NodeAllocationPanel - Per-pod resource allocation breakdown for a node.
 *
 * Shows a visual breakdown of CPU and memory allocation with per-pod rows.
 * Used in the ResourceDetailPage overview tab for node resources.
 */
import { Cpu, HardDrive, Server } from "lucide-react";
import { memo, useMemo } from "react";

import { StaleNotice } from "@/components/data-list/states";
import { QueryError } from "@/components/shared/QueryError";
import { ScrollX } from "@/components/shared/ScrollX";
import { type NodeAllocationPod, useNodeAllocation } from "@/hooks/observability/useNodeAllocation";
import { t } from "@/i18n";
import { asArray } from "@/lib/collections";
import { formatCores, formatMemory, formatMemoryUsage, formatSpecMemory } from "@/lib/quantity";
import { cn } from "@/lib/utils";

/** The server counts CPU in millicores. */
const formatCPU = (millis: number) => formatCores(millis / 1000);

/** How full a node's requests are: amber from 70 %, red from 90 %, as k9s's defaults. The cards and the bars share it. */
function requestTone(percent: number): "error" | "warn" | undefined {
  if (percent >= 90) return "error";
  if (percent >= 70) return "warn";
  return undefined;
}

/** Requests in the Overview's color (accent), amber and red as the node fills up. */
function barColor(percent: number): string {
  const tone = requestTone(percent);
  return tone === "error" ? "bg-status-error" : tone === "warn" ? "bg-status-warning" : "bg-accent";
}

/** A card's number, in the bar's color. */
function cardColor(percent: number): string {
  const tone = requestTone(percent);
  return tone === "error" ? "text-status-error" : tone === "warn" ? "text-status-warning" : "";
}

/** Limits are the lighter band behind the requests. */
const LIMITS_FILL = "bg-accent/30";

function statusDot(status: string): string {
  switch (status.toLowerCase()) {
    case "running":
      return "bg-status-success";
    case "pending":
      return "bg-status-warning";
    case "succeeded":
      return "bg-status-info";
    case "failed":
      return "bg-status-error";
    default:
      return "bg-content-tertiary";
  }
}

function AllocationBar({
  label,
  requests,
  limits,
  unlimited = 0,
  allocatable,
  icon: Icon,
  format,
  formatAllocatable = format,
}: {
  label: string;
  requests: number;
  limits: number;
  /** Pods without a limit for it, left out of limits. */
  unlimited?: number;
  allocatable: number;
  icon: typeof Cpu;
  /** The pods' summed requests and limits, as each pod's row writes its own. */
  format: (v: number) => string;
  /** The node's allocatable, which may be written otherwise (memory in Gi). */
  formatAllocatable?: (v: number) => string;
}) {
  const reqPercent = allocatable > 0 ? (requests / allocatable) * 100 : 0;
  const limPercent = allocatable > 0 ? (limits / allocatable) * 100 : 0;

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-sm">
        <div className="flex items-center gap-1.5">
          <Icon className="h-4 w-4 text-content-tertiary" />
          <span className="font-medium">{label}</span>
        </div>
        <span className="text-xs text-content-tertiary">
          {format(requests)} / {formatAllocatable(allocatable)} ({reqPercent.toFixed(1)}%)
        </span>
      </div>
      {/* Layered bar: limits (lighter) behind requests (solid) */}
      <div aria-hidden className="relative h-3 rounded-full bg-surface-inset overflow-hidden">
        <div
          className={cn("absolute inset-y-0 left-0 rounded-full", LIMITS_FILL)}
          style={{ width: `${Math.min(limPercent, 100)}%` }}
        />
        <div
          className={cn("absolute inset-y-0 left-0 rounded-full", barColor(reqPercent))}
          style={{ width: `${Math.min(reqPercent, 100)}%` }}
        />
      </div>
      {/* The legend: each swatch is the band it names. */}
      <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs text-content-tertiary">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className={cn("size-2 rounded-full", barColor(reqPercent))} />
          {t("nodeAllocation.requests", { requests: format(requests) })}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className={cn("size-2 rounded-full", LIMITS_FILL)} />
          {unlimited > 0 ? t("nodeAllocation.limitsUnlimited", { limits: format(limits), count: unlimited }) : t("nodeAllocation.limits", { limits: format(limits) })}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="size-2 rounded-full bg-surface-inset ring-1 ring-border" />
          {t("nodeAllocation.allocatable", { allocatable: formatAllocatable(allocatable) })}
        </span>
      </div>
    </div>
  );
}

const PodRow = memo(function PodRow({
  pod,
  allocCPU,
  allocMem,
}: {
  pod: NodeAllocationPod;
  allocCPU: number;
  allocMem: number;
}) {
  const cpuPct = allocCPU > 0 ? (pod.cpuRequestsMillis / allocCPU) * 100 : 0;
  const memPct = allocMem > 0 ? (pod.memoryRequestsBytes / allocMem) * 100 : 0;

  return (
    <tr className="border-b border-border/50 hover:bg-surface-inset transition-colors text-sm">
      <td className="px-3 py-2">
        <div className="flex items-center gap-2">
          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", statusDot(pod.status))} />
          <span className="font-medium">{pod.name}</span>
          <span className="sr-only">{pod.status}</span>
        </div>
      </td>
      <td className="px-3 py-2 text-content-tertiary text-xs">{pod.namespace}</td>
      <td className="kg-num px-3 py-2">
        <div className="flex items-center justify-end gap-2">
          <div className="w-16 h-1.5 rounded-full bg-surface-inset overflow-hidden">
            <div
              className={cn("h-full rounded-full", barColor(cpuPct))}
              style={{ width: `${Math.min(cpuPct, 100)}%` }}
            />
          </div>
          <span className="text-xs tabular-nums">{formatCPU(pod.cpuRequestsMillis)}</span>
        </div>
      </td>
      <td className="kg-num px-3 py-2 text-xs text-content-tertiary">{pod.cpuUnlimited ? t("containersCard.noLimit") : formatCPU(pod.cpuLimitsMillis)}</td>
      <td className="kg-num px-3 py-2">
        <div className="flex items-center justify-end gap-2">
          <div className="w-16 h-1.5 rounded-full bg-surface-inset overflow-hidden">
            <div
              className={cn("h-full rounded-full", barColor(memPct))}
              style={{ width: `${Math.min(memPct, 100)}%` }}
            />
          </div>
          <span className="text-xs tabular-nums">{formatSpecMemory(pod.memoryRequestsBytes)}</span>
        </div>
      </td>
      <td className="kg-num px-3 py-2 text-xs text-content-tertiary">{pod.memoryUnlimited ? t("containersCard.noLimit") : formatSpecMemory(pod.memoryLimitsBytes)}</td>
      {pod.cpuUsageCores !== undefined && (
        <td className="kg-num px-3 py-2 text-xs">{formatCPU(pod.cpuUsageCores * 1000)}</td>
      )}
      {pod.memoryUsageBytes !== undefined && (
        <td className="kg-num px-3 py-2 text-xs">{formatMemoryUsage(pod.memoryUsageBytes)}</td>
      )}
    </tr>
  );
});

interface NodeAllocationPanelProps {
  nodeName: string;
}

function NodeAllocationPanelBase({ nodeName }: NodeAllocationPanelProps) {
  const { data, isLoading, error, refetch } = useNodeAllocation(nodeName);
  const pods = asArray(data?.pods);

  const hasUsageData = useMemo(
    () => pods.some((p) => p.cpuUsageCores !== undefined && p.cpuUsageCores > 0),
    [pods],
  );

  if (isLoading) {
    return (
      <div className="space-y-3 animate-pulse" role="status" aria-label={t("nodeAllocation.loadingNodeAllocation")}>
        {/* Summary cards skeleton */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="kg-card p-3 space-y-2">
              <div className="kg-skeleton h-3 w-16 rounded" />
              <div className="kg-skeleton h-5 w-24 rounded" />
              <div className="kg-skeleton h-2 w-full rounded-full" />
            </div>
          ))}
        </div>
        {/* Pod rows skeleton */}
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="flex items-center gap-3 px-2">
            <div className="kg-skeleton h-3.5 w-32 rounded" style={{ animationDelay: `${i * 60}ms` }} />
            <div className="kg-skeleton h-2 flex-1 rounded-full" style={{ animationDelay: `${i * 60}ms` }} />
            <div className="kg-skeleton h-3 w-12 rounded" style={{ animationDelay: `${i * 60}ms` }} />
          </div>
        ))}
      </div>
    );
  }

  // Nothing to show: why, and Retry. A failed refresh keeps the numbers already shown.
  if (!data) {
    return <QueryError error={error ?? new Error(t("nodeAllocation.failedToLoadNode"))} onRetry={() => void refetch()} headings={{ failed: t("nodeAllocation.failedToLoadNode") }} compact />;
  }

  return (
    <div className="space-y-3">
      {error && <StaleNotice title={t("nodeAllocation.failedToLoadNode")} error={{ error, onRetry: () => void refetch() }} />}
      {/* Summary cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <div className="kg-card p-4">
          <div className="flex items-center gap-2 mb-2">
            <Server className="h-4 w-4 text-content-tertiary" />
            <span className="text-xs text-content-tertiary">{t("nodeAllocation.pods")}</span>
          </div>
          <div className="text-2xl font-bold">{data.podCount}</div>
        </div>
        <div className="kg-card p-4">
          <div className="flex items-center gap-2 mb-2">
            <Cpu className="h-4 w-4 text-content-tertiary" />
            <span className="text-xs text-content-tertiary">{t("nodeAllocation.cpuAllocated")}</span>
          </div>
          <div className={cn("text-2xl font-bold", cardColor(data.cpuRequestPercent))}>
            {data.cpuRequestPercent.toFixed(1)}%
          </div>
        </div>
        <div className="kg-card p-4">
          <div className="flex items-center gap-2 mb-2">
            <HardDrive className="h-4 w-4 text-content-tertiary" />
            <span className="text-xs text-content-tertiary">{t("nodeAllocation.memoryAllocated")}</span>
          </div>
          <div className={cn("text-2xl font-bold", cardColor(data.memoryRequestPercent))}>
            {data.memoryRequestPercent.toFixed(1)}%
          </div>
        </div>
        <div className="kg-card p-4">
          <div className="flex items-center gap-2 mb-2">
            <Cpu className="h-4 w-4 text-content-tertiary" />
            <span className="text-xs text-content-tertiary">{t("nodeAllocation.allocatableCpu")}</span>
          </div>
          <div className="text-2xl font-bold">{formatCPU(data.allocatableCpuMillis)}</div>
        </div>
      </div>

      {/* Allocation bars */}
      <div className="grid gap-4 md:grid-cols-2">
        <div className="kg-card p-4">
          <AllocationBar
            label={t("nodeAllocation.cpu")}
            requests={data.totalCpuRequestsMillis}
            limits={data.totalCpuLimitsMillis}
            unlimited={data.unlimitedCpuPods}
            allocatable={data.allocatableCpuMillis}
            icon={Cpu}
            format={formatCPU}
          />
        </div>
        <div className="kg-card p-4">
          <AllocationBar
            label={t("nodeAllocation.memory")}
            requests={data.totalMemoryRequestsBytes}
            limits={data.totalMemoryLimitsBytes}
            unlimited={data.unlimitedMemoryPods}
            allocatable={data.allocatableMemoryBytes}
            icon={HardDrive}
            format={formatSpecMemory}
            formatAllocatable={formatMemory}
          />
        </div>
      </div>

      {/* Per-pod table */}
      <div className="kg-card overflow-hidden">
        <div className="px-4 py-3 border-b border-border">
          <h2 className="text-sm font-semibold">{t("nodeAllocation.podResourceAllocation")}</h2>
          <p className="text-xs text-content-tertiary mt-0.5">
            {t("nodeAllocation.sortedByCpuRequest")}
          </p>
        </div>
        <ScrollX label={t("nodeAllocation.podResourceAllocation")}>
          <table className="kg-table">
            <thead>
              <tr className="border-b border-border bg-surface-inset">
                <th scope="col" className="px-3 py-2 text-xs font-semibold text-content-tertiary">{t("nodeAllocation.pod")}</th>
                <th scope="col" className="px-3 py-2 text-xs font-semibold text-content-tertiary">{t("common.namespace")}</th>
                <th scope="col" className="kg-num px-3 py-2 text-xs font-semibold text-content-tertiary">{t("nodeAllocation.cpuReq")}</th>
                <th scope="col" className="kg-num px-3 py-2 text-xs font-semibold text-content-tertiary">{t("nodeAllocation.cpuLim")}</th>
                <th scope="col" className="kg-num px-3 py-2 text-xs font-semibold text-content-tertiary">{t("nodeAllocation.memReq")}</th>
                <th scope="col" className="kg-num px-3 py-2 text-xs font-semibold text-content-tertiary">{t("nodeAllocation.memLim")}</th>
                {hasUsageData && (
                  <>
                    <th scope="col" className="kg-num px-3 py-2 text-xs font-semibold text-content-tertiary">{t("nodeAllocation.cpuUsed")}</th>
                    <th scope="col" className="kg-num px-3 py-2 text-xs font-semibold text-content-tertiary">{t("nodeAllocation.memUsed")}</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {pods.map((pod) => (
                <PodRow
                  key={`${pod.namespace}/${pod.name}`}
                  pod={pod}
                  allocCPU={data.allocatableCpuMillis}
                  allocMem={data.allocatableMemoryBytes}
                />
              ))}
            </tbody>
          </table>
        </ScrollX>
      </div>
    </div>
  );
}

export const NodeAllocationPanel = memo(NodeAllocationPanelBase);
