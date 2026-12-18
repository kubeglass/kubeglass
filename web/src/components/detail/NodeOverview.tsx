// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { memo } from "react";

import { useNodeMetrics } from "@/hooks/observability/useMetrics";
import { useNodeAllocation } from "@/hooks/observability/useNodeAllocation";
import { t } from "@/i18n";
import { nodeCloud } from "@/lib/node-cloud";
import { formatCores, formatMemory, quantityValue } from "@/lib/quantity";
import { taintText } from "@/lib/taint";
import { cn } from "@/lib/utils";
import type { KubeNode } from "@/types/kubernetes";

import { MetaRow } from "./shared";
import { TaintEditor } from "./TaintEditor";
/** A quantity in the units the rest of the page uses: "31.3Gi" rather than "32803840Ki", "3.8 cores" rather than "3800m". */
function amount(q: string | undefined, format: (n: number) => string): string {
  const n = quantityValue(q);
  return n === undefined ? (q ?? "-") : format(n);
}

/** The conditions a node reports, in the order people look for them. */
const CONDITIONS = ["Ready", "MemoryPressure", "DiskPressure", "PIDPressure", "NetworkUnavailable"] as const;

interface NodeCondition { type: string; status: string; reason?: string; message?: string }

/** Whether a condition is as it should be: Ready true, the rest false. */
export function conditionOk(c: NodeCondition): boolean {
  return c.type === "Ready" ? c.status === "True" : c.status === "False";
}

/** Requested and used against what the node can give, one bar each. */
function ResourceBar({ label, used, requested, allocatable, format }: {
  label: string;
  /** Percent of allocatable, from metrics; undefined without them. */
  used?: number;
  /** Requested by the pods on it, in the unit format reads. */
  requested?: number;
  allocatable?: number;
  format: (n: number) => string;
}) {
  const reqPct = requested !== undefined && allocatable ? (requested / allocatable) * 100 : undefined;
  const parts = [
    used !== undefined ? t("nodeHealth.used", { pct: Math.round(used) }) : t("nodeHealth.notMeasured"),
    reqPct !== undefined ? t("nodeHealth.requested", { pct: Math.round(reqPct) }) : undefined,
    allocatable !== undefined ? t("nodeHealth.allocatable", { value: format(allocatable) }) : undefined,
  ].filter(Boolean);
  const hot = (used ?? 0) >= 90 || (reqPct ?? 0) >= 100;
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-3 text-xs">
        <span className="font-medium text-content-secondary">{label}</span>
        <span className="font-mono text-content-secondary">{parts.join(" · ")}</span>
      </div>
      <div className="relative h-2 overflow-hidden rounded-full bg-surface-inset" aria-hidden="true">
        {reqPct !== undefined && <div className="absolute inset-y-0 left-0 rounded-full bg-accent/30" style={{ width: `${Math.min(100, reqPct)}%` }} />}
        {used !== undefined && <div className={cn("absolute inset-y-0 left-0 rounded-full", hot ? "bg-status-error" : "bg-accent")} style={{ width: `${Math.min(100, used)}%` }} />}
        {/* Where the requests end, also when use is past them. */}
        {reqPct !== undefined && <div className="absolute inset-y-0 w-0.5 bg-content-secondary" style={{ left: `calc(${Math.min(100, reqPct)}% - 1px)` }} />}
      </div>
    </div>
  );
}

/**
 * What decides whether a node can take work: its conditions (ready, under
 * pressure or not), then CPU and memory used and requested against what it
 * can give, and how many pods it runs.
 */
export const NodeHealth = memo(function NodeHealth({ data }: { data: KubeNode }) {
  const name = data.metadata?.name ?? "";
  const conditions = (data.status?.conditions ?? []) as NodeCondition[];
  const shown = CONDITIONS.flatMap((type) => conditions.filter((c) => c.type === type));
  const bad = shown.filter((c) => !conditionOk(c));
  const { data: allocation, isPending } = useNodeAllocation(name);
  const { data: usage } = useNodeMetrics(true);
  const used = usage?.get(name);
  const allocatable = data.status?.allocatable ?? {};
  const cpuAlloc = allocation ? allocation.allocatableCpuMillis / 1000 : quantityValue(allocatable.cpu);
  const memAlloc = allocation ? allocation.allocatableMemoryBytes : quantityValue(allocatable.memory);
  const podsAlloc = Number(allocatable.pods) || undefined;

  return (
    <section className="kg-card-flat space-y-4 p-4" aria-labelledby={`node-health-${name}`}>
      <h2 id={`node-health-${name}`} className="kg-section-title">{t("nodeHealth.title")}</h2>
      <ul className="flex flex-wrap gap-2" aria-label={t("overviewTab.conditions")}>
        {shown.map((c) => {
          const ok = conditionOk(c);
          return (
            <li
              key={c.type}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs",
                ok ? "border-border text-content-secondary" : "border-status-error/30 bg-status-error-muted text-status-error",
              )}
            >
              <span className={cn("size-1.5 rounded-full", ok ? "bg-status-success" : "bg-status-error")} aria-hidden />
              {t(`nodeHealth.condition.${c.type}.${ok ? "ok" : "bad"}`)}
            </li>
          );
        })}
      </ul>
      {bad.map((c) => c.message && (
        <p key={c.type} className="break-words font-mono text-xs text-content-tertiary">{c.message}</p>
      ))}
      {/* The bars keep their room while the numbers load. */}
      <div className={cn("space-y-3", isPending && "motion-safe:animate-pulse")}>
        <ResourceBar
          label={t("nodeOverview.cpu")}
          used={used?.cpuPercent}
          requested={allocation ? allocation.totalCpuRequestsMillis / 1000 : undefined}
          allocatable={cpuAlloc}
          format={formatCores}
        />
        <ResourceBar
          label={t("nodeOverview.memory")}
          used={used?.memoryPercent}
          requested={allocation?.totalMemoryRequestsBytes}
          allocatable={memAlloc}
          format={formatMemory}
        />
        <p className="flex items-baseline justify-between gap-3 text-xs">
          <span className="font-medium text-content-secondary">{t("nodeOverview.pods")}</span>
          <span className="font-mono text-content-secondary">
            {allocation ? (podsAlloc ? t("nodeHealth.podsOf", { pods: allocation.podCount, max: podsAlloc }) : allocation.podCount) : "-"}
          </span>
        </p>
      </div>
    </section>
  );
});

/** Where the node runs, its system, addresses, capacity and taints: after its health and its pods. */
export const NodeOverview = memo(function NodeOverview({ data, canEditTaints = false, onChanged }: { data: KubeNode; canEditTaints?: boolean; onChanged?: () => void }) {
  const info = data?.status?.nodeInfo ?? {};
  const addresses = data?.status?.addresses ?? [];
  const capacity = data?.status?.capacity ?? {};
  const allocatable = data?.status?.allocatable ?? {};
  const taints = data?.spec?.taints ?? [];
  const cloud = nodeCloud(data as Parameters<typeof nodeCloud>[0]);
  const hasCloud = Object.values(cloud).some(Boolean);

  return (
    <div className="kg-card-flat p-4 space-y-4">
      {hasCloud && (
        <>
          <h2 className="kg-section-title">{t("nodeOverview.whereItRuns")}</h2>
          <dl className="space-y-2 text-sm">
            {cloud.provider && <MetaRow label={t("nodeOverview.provider")} value={cloud.provider} />}
            {(cloud.region || cloud.zone) && <MetaRow label={t("nodeOverview.regionZone")} value={[cloud.region, cloud.zone].filter(Boolean).join(" / ")} mono />}
            {cloud.instanceType && <MetaRow label={t("nodeOverview.instanceType")} value={cloud.instanceType} mono />}
            {cloud.capacityType && <MetaRow label={t("nodeOverview.capacityType")} value={cloud.capacityType === "spot" ? t("nodeOverview.spot") : t("nodeOverview.onDemand")} />}
            {cloud.pool && <MetaRow label={t("nodeOverview.pool")} value={cloud.pool} mono />}
            {cloud.instanceId && <MetaRow label={t("nodeOverview.instanceId")} value={cloud.instanceId} mono />}
          </dl>
        </>
      )}
      <h2 className="kg-section-title">{t("nodeOverview.nodeInfo")}</h2>
      <dl className="space-y-2 text-sm">
        <MetaRow label={t("nodeOverview.os")} value={`${info.osImage ?? "-"}`} />
        <MetaRow label={t("nodeOverview.architecture")} value={info.architecture ?? "-"} />
        <MetaRow label={t("nodeOverview.kernel")} value={info.kernelVersion ?? "-"} mono />
        <MetaRow label={t("nodeOverview.containerRuntime")} value={info.containerRuntimeVersion ?? "-"} mono />
        <MetaRow label={t("nodeOverview.kubelet")} value={info.kubeletVersion ?? "-"} mono />
        <MetaRow label={t("nodeOverview.kubeProxy")} value={info.kubeProxyVersion ?? "-"} mono />
      </dl>
      {addresses.length > 0 && (
        <div className="mt-3">
          <h3 className="text-xs text-content-tertiary mb-2">{t("nodeOverview.addresses")}</h3>
          <div className="space-y-1">
            {addresses.map((addr: { type: string; address: string }, i: number) => (
              <div key={i} className="flex items-center gap-2 text-xs">
                <span className="text-content-tertiary w-24">{addr.type}</span>
                <span className="text-content-secondary font-mono">{addr.address}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      <div className="mt-3">
        <h3 className="text-xs text-content-tertiary mb-2">{t("nodeOverview.capacityAllocatable")}</h3>
        <dl className="space-y-2 text-sm">
          <MetaRow label={t("nodeOverview.cpu")} value={`${amount(capacity.cpu, formatCores)} / ${amount(allocatable.cpu, formatCores)}`} />
          <MetaRow label={t("nodeOverview.memory")} value={`${amount(capacity.memory, formatMemory)} / ${amount(allocatable.memory, formatMemory)}`} />
          <MetaRow label={t("nodeOverview.pods")} value={`${capacity.pods ?? "-"} / ${allocatable.pods ?? "-"}`} />
          {capacity["ephemeral-storage"] && (
            <MetaRow label={t("nodeOverview.ephemeralStorage")} value={`${amount(capacity["ephemeral-storage"], formatMemory)} / ${amount(allocatable["ephemeral-storage"], formatMemory)}`} />
          )}
        </dl>
      </div>
      {canEditTaints ? (
        <div className="mt-3">
          <TaintEditor nodeName={data.metadata?.name ?? ""} taints={taints} onTaintsChanged={onChanged} />
        </div>
      ) : taints.length > 0 && (
        <div className="mt-3">
          <h3 className="text-xs text-content-tertiary mb-2">{t("nodeOverview.taints")}</h3>
          <div className="flex flex-wrap gap-1">
            {taints.map((item: { key: string; value?: string; effect: string }, i: number) => (
              <span key={i} className="px-2 py-0.5 rounded-md text-xs font-mono bg-status-warning-muted text-status-warning border border-status-warning-muted">
                {taintText(item)}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
});