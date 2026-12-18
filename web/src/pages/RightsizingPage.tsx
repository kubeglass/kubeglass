// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Monitoring › Rightsizing: the containers whose requests and limits don't
 * fit their use, one row each with CPU and memory side by side. Containers
 * near their limits and without requests come first, then the
 * over-provisioned ones by what lowering their requests would free. A
 * request above use wastes room and breaks nothing, so over-provisioned is
 * neutral, and only savings worth a rollout are listed (the server's
 * minimum, which the page states).
 */
import { ArrowDown, ArrowUp, ArrowUpDown, Cpu, Gauge, HardDrive, Info, TrendingDown } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { Link } from "react-router";

import { PageSkeleton } from "@/components/shared/EmptyState";
import { PageScaffold } from "@/components/shared/PageScaffold";
import { QueryError } from "@/components/shared/QueryError";
import { SummaryCard } from "@/components/shared/SummaryCard";
import { Select } from "@/components/ui";
import { useAllowedNamespaces } from "@/hooks/kube-query/resource-hooks";
import {
  type RightsizingRecommendation,
  type RightsizingSummary,
  useRightsizing,
} from "@/hooks/operations/useRightsizing";
import { t } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { formatCores, formatMemoryUsage, formatSpecMemory } from "@/lib/quantity";
import { rightsizingOrder, type RightsizingSort } from "@/lib/rightsizing-order";
import { cn, namesWithMore } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

/** The server counts CPU in millicores; formatCores keeps a trace of use (0.4m), as the lists and charts do. */
const formatCPU = (millis: number) => formatCores(millis / 1000);

const MI = 1024 * 1024;
const GI = 1024 * MI;

/**
 * A suggested amount of memory as it would go in a manifest. Suggestions are
 * whole Mi, so they are shown exactly: Gi when whole, Mi otherwise.
 */
function formatSuggestedMemory(bytes: number): string {
  return bytes % GI === 0 ? `${bytes / GI}Gi` : `${Math.ceil(bytes / MI)}Mi`;
}

/** Whole percent, the one format the page uses; "<1%" for a trace. */
function percentText(part: number, whole: number): string {
  const pct = (part / whole) * 100;
  return pct > 0 && pct < 1 ? "<1%" : `${Math.round(pct)}%`;
}

const CATEGORY_KEY: Record<string, string> = {
  "over-provisioned": "rightsizing.overProvisioned",
  "under-provisioned": "rightsizing.underProvisioned",
  "no-requests": "rightsizing.noRequests",
  "no-limits": "rightsizing.noLimits",
};

/** Color is for what needs doing: near a limit is red, no requests amber; the rest is neutral. */
const CATEGORY_TONE: Record<string, string> = {
  "under-provisioned": "bg-status-error-muted text-status-error",
  "no-requests": "bg-status-warning-muted text-status-warning",
};

function categoryLabel(category: string): string {
  const key = CATEGORY_KEY[category];
  return key ? t(key) : category;
}

/** Why a row that isn't about savings is there; an over-provisioned row's numbers say it. */
function whyText(rec: RightsizingRecommendation): string[] {
  switch (rec.category) {
    case "under-provisioned":
      return [...(rec.suggestedCpuMillis ? [t("rightsizing.why.underCpu")] : []), ...(rec.suggestedMemoryBytes ? [t("rightsizing.why.underMemory")] : [])];
    case "no-requests":
      return [t("rightsizing.why.noRequests")];
    case "no-limits":
      return [t("rightsizing.why.noLimits")];
    default:
      return [];
  }
}

function getCoverageCopy(totalPods = 0, podsAnalyzed = 0): { tone: "muted" | "warning"; message: string } | null {
  if (totalPods <= 0) return null;
  if (podsAnalyzed <= 0) return { tone: "warning", message: t("rightsizing.liveCpuAndMemory") };
  if (podsAnalyzed < totalPods) return { tone: "muted", message: t("rightsizing.analyzingOfPodsWith", { podsAnalyzed, totalPods }) };
  return null;
}

function getEmptyStateCopy(summary: RightsizingSummary | undefined, totalRecommendations: number) {
  if ((summary?.totalPods ?? 0) <= 0) return { title: t("rightsizing.noPodsToAnalyze"), description: t("rightsizing.thereAreNoRunning") };
  if ((summary?.podsAnalyzed ?? 0) <= 0) return { title: t("rightsizing.noUsageDataAvailable"), description: t("rightsizing.kubeglassCouldNotRead") };
  if (totalRecommendations === 0) return { title: t("rightsizing.noRecommendations"), description: t("rightsizing.allAnalyzedPodsLook") };
  return { title: t("rightsizing.noRecommendations"), description: t("rightsizing.noRecommendationsMatchThe") };
}

/** Hours to one decimal below ten, whole above. */
const roundHours = (h: number) => (h >= 10 ? Math.round(h) : Math.round(h * 10) / 10);

interface Amounts {
  /** What is set now (the limit for a container near it), "" when nothing is. */
  setting: string;
  suggested?: string;
  /** "uses 86m (17%)" */
  use?: string;
  /** What lowering the request frees. */
  saving?: string;
}

/** One resource of a row: what is set, what to set, what is used and what that saves. */
function amounts(rec: RightsizingRecommendation, resource: "cpu" | "memory"): Amounts {
  const cpu = resource === "cpu";
  // What is set and what it frees as the spec writes them, usage in whole Mi, as the lists do.
  const fmt = cpu ? formatCPU : formatSpecMemory;
  const fmtUsed = cpu ? formatCPU : formatMemoryUsage;
  const byLimit = rec.category === "under-provisioned";
  const setting = cpu ? (byLimit ? rec.cpuLimitMillis : rec.cpuRequestMillis) : (byLimit ? rec.memoryLimitBytes : rec.memoryRequestBytes);
  const used = cpu ? rec.cpuUsageCores * 1000 : rec.memoryUsageBytes;
  const suggested = cpu ? rec.suggestedCpuMillis : rec.suggestedMemoryBytes;
  const saving = cpu ? rec.cpuSavingsMillis : rec.memorySavingsBytes;
  // The server sends 0 for both when it has no usage for the container; a
  // container that uses no CPU still uses some memory.
  const usageKnown = rec.cpuUsageCores > 0 || rec.memoryUsageBytes > 0;
  let use: string | undefined;
  if (usageKnown) {
    use = setting > 0
      ? t(byLimit ? "rightsizing.table.usesOfLimit" : "rightsizing.table.usesOfRequest", { value: fmtUsed(used), percent: percentText(used, setting) })
      : t("rightsizing.table.uses", { value: fmtUsed(used) });
  }
  return {
    setting: setting > 0 ? (byLimit ? t("rightsizing.limitValue", { value: fmt(setting) }) : fmt(setting)) : "",
    suggested: suggested ? (cpu ? formatCPU(suggested) : formatSuggestedMemory(suggested)) : undefined,
    use,
    saving: saving ? fmt(saving) : undefined,
  };
}

function AmountCell({ rec, resource }: { rec: RightsizingRecommendation; resource: "cpu" | "memory" }) {
  const a = amounts(rec, resource);
  const none = rec.category === "no-requests" ? t("rightsizing.table.noRequest") : "–";
  return (
    <td className="px-3 py-2 align-top text-right tabular-nums">
      <div className="whitespace-nowrap font-mono text-sm text-content">
        {a.setting || <span className="font-sans text-content-tertiary">{none}</span>}
        {a.suggested && (
          <>
            <span className="px-1 text-content-tertiary" aria-hidden>→</span>
            <span className="sr-only">{t("rightsizing.table.suggestedSr")}</span>
            <span className="font-semibold">{a.suggested}</span>
          </>
        )}
      </div>
      <div className="text-xs text-content-tertiary">
        {a.use}
        {a.saving && <span className="whitespace-nowrap">{a.use ? " · " : ""}{t("rightsizing.table.frees", { value: a.saving })}</span>}
      </div>
    </td>
  );
}

function SortHeader({ label, column, sort, onSort, className }: {
  label: string;
  column: Exclude<RightsizingSort["key"], "saving">;
  sort: RightsizingSort;
  onSort: (s: RightsizingSort) => void;
  className?: string;
}) {
  const active = sort.key === column;
  const Icon = !active ? ArrowUpDown : sort.desc ? ArrowDown : ArrowUp;
  // Savings sort biggest first; names A to Z.
  const firstDesc = column !== "container";
  return (
    <th scope="col" aria-sort={active ? (sort.desc ? "descending" : "ascending") : undefined} className={cn("px-3 py-2 font-medium", className)}>
      <button
        type="button"
        onClick={() => onSort(active ? { key: column, desc: !sort.desc } : { key: column, desc: firstDesc })}
        className="kg-hit inline-flex items-center gap-1 hover:text-content"
      >
        {label}
        <Icon className={cn("size-3", !active && "opacity-50")} aria-hidden />
      </button>
    </th>
  );
}

/** What a row is for and links to: its workload, or a pod without one. */
function rowTarget(rec: RightsizingRecommendation): { name: string; href?: string } {
  if (rec.owner) return { name: rec.owner.name, href: hrefFor({ apiVersion: rec.owner.apiVersion, kind: rec.owner.kind, namespace: rec.namespace, name: rec.owner.name }) };
  return { name: rec.podName, href: hrefFor({ kind: "Pod", namespace: rec.namespace, name: rec.podName }) };
}

/**
 * A row's second line: the namespace, the workload's kind and how many pods
 * the row is for (and how many of them its usage is from, when only some
 * have usage yet), and its hours of history when it has fewer than the
 * page's note says (a young pod).
 */
function rowWhere(rec: RightsizingRecommendation, maxHours: number): string {
  const parts = [rec.namespace];
  if (rec.owner) parts.push(rec.owner.kind);
  const pods = rec.pods ?? 1;
  const used = rec.podsWithUsage ?? pods;
  if (used > 0 && used < pods) parts.push(t("rightsizing.usageFrom", { count: pods, used }));
  else if (pods > 1) parts.push(t("rightsizing.pods", { count: pods }));
  if (rec.usageHours && rec.usageHours < maxHours) parts.push(t("rightsizing.basedOnHours", { count: roundHours(rec.usageHours) }));
  return parts.join(" · ");
}

/** The workload, or pod, and container a row is for, as a link to the workload. */
function RowName({ rec }: { rec: RightsizingRecommendation }) {
  const { name, href } = rowTarget(rec);
  return (
    <>
      {href ? <Link to={href} className="text-content hover:text-accent hover:underline">{name}</Link> : name}
      <span className="text-content-tertiary"> / {rec.containerName}</span>
    </>
  );
}

const RecRow = memo(function RecRow({ rec, maxHours }: { rec: RightsizingRecommendation; maxHours: number }) {
  const tone = CATEGORY_TONE[rec.category] ?? "bg-surface-inset text-content-secondary";
  const why = whyText(rec);
  const finding = (
    <>
      <span className={cn("kg-badge whitespace-nowrap", tone)}>{categoryLabel(rec.category)}</span>
      {why.map((w) => <p key={w} className="mt-1 text-xs text-content-tertiary">{w}</p>)}
    </>
  );
  return (
    <tr className="border-b border-border/60 last:border-b-0">
      <td className="max-w-0 px-3 py-2 align-top">
        <div className="truncate font-mono text-sm" title={`${rowTarget(rec).name} / ${rec.containerName}`}>
          <RowName rec={rec} />
        </div>
        <div className="truncate text-xs text-content-tertiary">{rowWhere(rec, maxHours)}</div>
        <div className="mt-1 lg:hidden">{finding}</div>
      </td>
      <td className="hidden px-3 py-2 align-top lg:table-cell">{finding}</td>
      <AmountCell rec={rec} resource="cpu" />
      <AmountCell rec={rec} resource="memory" />
    </tr>
  );
});

/** One resource of a row on a phone: its name, then what the table's cell says, on one line. */
function AmountLine({ rec, resource }: { rec: RightsizingRecommendation; resource: "cpu" | "memory" }) {
  const a = amounts(rec, resource);
  const none = rec.category === "no-requests" ? t("rightsizing.table.noRequest") : "–";
  return (
    <p className="text-xs tabular-nums text-content-tertiary">
      <span className="text-content-secondary">{resource === "cpu" ? t("rightsizing.table.cpu") : t("rightsizing.table.memory")}</span>{" "}
      <span className="font-mono text-content">{a.setting || none}</span>
      {a.suggested && <><span aria-hidden> → </span><span className="sr-only"> {t("rightsizing.table.suggestedSr")} </span><span className="font-mono font-semibold text-content">{a.suggested}</span></>}
      {a.use && ` · ${a.use}`}
      {a.saving && ` · ${t("rightsizing.table.frees", { value: a.saving })}`}
    </p>
  );
}

/** A row of the table as a phone shows it, CPU and memory one under the other. */
const RecItem = memo(function RecItem({ rec, maxHours }: { rec: RightsizingRecommendation; maxHours: number }) {
  const tone = CATEGORY_TONE[rec.category] ?? "bg-surface-inset text-content-secondary";
  return (
    <li className="space-y-1 px-3 py-2.5">
      <div className="flex items-start justify-between gap-2">
        <p className="min-w-0 truncate font-mono text-sm" title={`${rowTarget(rec).name} / ${rec.containerName}`}>
          <RowName rec={rec} />
        </p>
        <span className={cn("kg-badge shrink-0 whitespace-nowrap", tone)}>{categoryLabel(rec.category)}</span>
      </div>
      <p className="break-words text-xs text-content-tertiary">{rowWhere(rec, maxHours)}</p>
      {whyText(rec).map((w) => <p key={w} className="text-xs text-content-tertiary">{w}</p>)}
      <AmountLine rec={rec} resource="cpu" />
      <AmountLine rec={rec} resource="memory" />
    </li>
  );
});

/** A total to free, as the summary cards show one. */
function FreeCard({ icon: Icon, value, label }: { icon: typeof Cpu; value: string; label: string }) {
  return (
    <div className="kg-card flex items-center gap-3">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-surface-inset">
        <Icon className="size-4 text-content-secondary" aria-hidden />
      </div>
      <div className="min-w-0">
        <p className="kg-page-title tabular-nums">{value}</p>
        <p className="kg-text-small text-content-secondary">{label}</p>
      </div>
    </div>
  );
}

function RightsizingPageBase() {
  const ns = useAppStore((s) => s.currentNamespace);
  const allowed = useAllowedNamespaces();
  const { data, isLoading, isError, error, refetch } = useRightsizing(ns, allowed);

  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [sort, setSort] = useState<RightsizingSort>({ key: "saving", desc: true });

  const rows = useMemo(() => {
    const recs = (data?.recommendations ?? []).filter((r) => categoryFilter === "all" || r.category === categoryFilter);
    return rightsizingOrder(recs, sort);
  }, [data, categoryFilter, sort]);

  if (isLoading) {
    return (
      <div className="flex-1 min-h-0">
        <PageSkeleton rows={6} />
      </div>
    );
  }

  if (isError) {
    return <QueryError error={error} onRetry={() => void refetch()} headings={{ failed: t("rightsizing.errorLoad") }} />;
  }

  const summary = data?.summary;
  const coverage = getCoverageCopy(summary?.totalPods, summary?.podsAnalyzed);
  const emptyState = getEmptyStateCopy(summary, data?.recommendations?.length ?? 0);
  const skipped = data?.skippedNamespaces ?? [];
  const leftOut = data?.namespacesLeftOut ?? 0;
  const minCpu = summary?.minCpuSavingsMillis ?? 0;
  const minMemory = summary?.minMemorySavingsBytes ?? 0;

  return (
    <PageScaffold destinationId="monitoring.rightsizing">
      <div className="flex-1 min-h-0 space-y-3 overflow-y-auto">
        {coverage && (
          <div
            className={cn(
              "rounded-lg border px-4 py-3 text-sm",
              coverage.tone === "warning"
                ? "border-status-warning/30 bg-status-warning-muted text-status-warning"
                : "border-border bg-surface-secondary text-content-secondary",
            )}
          >
            {coverage.message}
          </div>
        )}

        {skipped.length > 0 && (
          <p className="text-xs text-content-tertiary">
            {t("rightsizing.skippedNamespaces", { count: skipped.length, namespaces: namesWithMore(skipped) })}
          </p>
        )}
        {leftOut > 0 && (
          <p className="text-xs text-content-tertiary">{t("rightsizing.namespacesLeftOut", { count: leftOut })}</p>
        )}

        {summary && (
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <SummaryCard label={t("rightsizing.podsAnalyzed")} value={summary.podsAnalyzed} detail={t("rightsizing.ofTotal", { totalPods: summary.totalPods })} icon={Gauge} color="text-content-secondary" bgColor="bg-surface-inset" />
            <SummaryCard label={t("rightsizing.underProvisioned")} value={summary.underProvisioned} icon={ArrowUp} color="text-status-error" bgColor="bg-status-error-muted" />
            <SummaryCard label={t("rightsizing.noRequests")} value={summary.noRequests} icon={Info} color="text-status-warning" bgColor="bg-status-warning-muted" />
            <SummaryCard label={t("rightsizing.overProvisioned")} value={summary.overProvisioned} icon={ArrowDown} color="text-content-secondary" bgColor="bg-surface-inset" />
            <FreeCard icon={Cpu} value={formatCPU(summary.totalCpuSavingsMillis)} label={t("rightsizing.cpuToFree")} />
            <FreeCard icon={HardDrive} value={formatSpecMemory(summary.totalMemorySavingsBytes)} label={t("rightsizing.memoryToFree")} />
          </div>
        )}

        {(summary?.podsAnalyzed ?? 0) > 0 && (
          <div className="space-y-1 text-xs text-content-tertiary">
            <p className="flex items-start gap-1.5">
              <Info className="mt-px size-3.5 shrink-0" aria-hidden />
              {summary?.historyHours ? t("rightsizing.fromHistory") : t("rightsizing.oneReading")}
            </p>
            {minCpu > 0 && minMemory > 0 && (
              <p className="pl-5">
                {t("rightsizing.threshold", { cpu: formatCPU(minCpu), memory: formatSuggestedMemory(minMemory) })}
                {(summary?.smallSavings ?? 0) > 0 && ` ${t("rightsizing.smallSavings", { count: summary?.smallSavings ?? 0 })}`}
              </p>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <Select
            value={categoryFilter}
            onChange={setCategoryFilter}
            aria-label={t("rightsizing.filterByCategory")}
            options={[
              { value: "all", label: t("rightsizing.allCategories") },
              { value: "under-provisioned", label: t("rightsizing.underProvisioned") },
              { value: "no-requests", label: t("rightsizing.noRequests") },
              { value: "over-provisioned", label: t("rightsizing.overProvisioned") },
              { value: "no-limits", label: t("rightsizing.noLimits") },
            ]}
          />
          <span className="text-xs text-content-tertiary">{t("rightsizing.n.recommendation", { count: rows.length })}</span>
          {/* Phones have no column headers to sort by. */}
          <div className="sm:hidden">
            <Select
              value={sort.key}
              onChange={(key) => setSort({ key: key as RightsizingSort["key"], desc: key !== "container" })}
              aria-label={t("rightsizing.table.sortBy")}
              options={[
                { value: "saving", label: t("rightsizing.table.sortSaving") },
                { value: "cpu", label: t("rightsizing.table.sortCpu") },
                { value: "memory", label: t("rightsizing.table.sortMemory") },
                { value: "container", label: t("rightsizing.table.sortName") },
              ]}
            />
          </div>
          {sort.key !== "saving" && (
            <button type="button" onClick={() => setSort({ key: "saving", desc: true })} className="kg-hit hidden text-xs text-content-link hover:underline sm:inline">
              {t("rightsizing.table.sortBySaving")}
            </button>
          )}
        </div>

        {rows.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-8 text-content-tertiary">
            <TrendingDown className="mb-3 size-10 opacity-30" aria-hidden />
            <p className="text-sm font-medium">{emptyState.title}</p>
            <p className="mt-1 max-w-md text-center text-xs">{emptyState.description}</p>
          </div>
        ) : (
          <>
          <ul className="divide-y divide-border/60 rounded-lg border border-border sm:hidden" aria-label={t("rightsizing.table.caption")}>
            {rows.map((rec) => (
              <RecItem key={`${rec.namespace}/${rec.podName}/${rec.containerName}/${rec.category}`} rec={rec} maxHours={summary?.historyHours ?? 0} />
            ))}
          </ul>
          <div className="hidden overflow-x-auto rounded-lg border border-border sm:block">
            <table className="w-full table-fixed text-left text-sm">
              <caption className="sr-only">{t("rightsizing.table.caption")}</caption>
              <thead className="border-b border-border text-xs text-content-tertiary">
                <tr>
                  <SortHeader label={t("rightsizing.table.container")} column="container" sort={sort} onSort={setSort} />
                  <th scope="col" className="hidden w-52 px-3 py-2 font-medium lg:table-cell">{t("rightsizing.table.finding")}</th>
                  <SortHeader label={t("rightsizing.table.cpu")} column="cpu" sort={sort} onSort={setSort} className="w-56 text-right" />
                  <SortHeader label={t("rightsizing.table.memory")} column="memory" sort={sort} onSort={setSort} className="w-60 text-right" />
                </tr>
              </thead>
              <tbody>
                {rows.map((rec) => (
                  <RecRow key={`${rec.namespace}/${rec.podName}/${rec.containerName}/${rec.category}`} rec={rec} maxHours={summary?.historyHours ?? 0} />
                ))}
              </tbody>
            </table>
          </div>
          </>
        )}
      </div>
    </PageScaffold>
  );
}

const RightsizingPage = memo(RightsizingPageBase);
export default RightsizingPage;
