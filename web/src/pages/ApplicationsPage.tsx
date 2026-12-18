// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Applications: what runs in the cluster, grouped by Helm release, Argo CD
 * application or app.kubernetes.io labels, with the ones that need
 * attention first (see lib/applications).
 */
import { ExternalLink, RefreshCw } from "lucide-react";
import { memo, useMemo } from "react";
import { Link } from "react-router";

import { AppNamespaceBadge } from "@/components/applications/AppNamespaces";
import { ChartBadge, SourceLink } from "@/components/applications/AppSource";
import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { QueryError } from "@/components/shared/QueryError";
import { Tooltip } from "@/components/ui";
import { type ProblemRow, useProblems } from "@/hooks/cluster/useProblems";
import { useCronJobs, useDaemonSets, useDeployments, useHorizontalPodAutoscalers, useIngresses, usePodDisruptionBudgets, usePods, useServices, useStatefulSets } from "@/hooks/kube-query";
import { useDraftSearchParam } from "@/hooks/useDraftSearchParam";
import { useNow } from "@/hooks/useNow";
import { useBoolSearchParam } from "@/hooks/useSearchParam";
import { hasMessage, t } from "@/i18n";
import { problemExplanation as summaryExplanation, problemLabel as summaryLabel, stateLabel, TONE_TEXT } from "@/kinds/status";
import type { ApplicationInput } from "@/lib/applications";
import { appHref, type Application, buildApplications, groupAcrossNamespaces, withServerProblems } from "@/lib/applications";
import { problemExplanation, problemLabel } from "@/lib/problem-text";
import { ageSortValue, cn, formatAge } from "@/lib/utils";
import type { Health } from "@/lib/workload-status";
import { useAppStore } from "@/stores/appStore";

const HEALTH_DOT: Record<Health, string> = { ok: "pod-status-dot running", warning: "pod-status-dot pending", error: "pod-status-dot failed" };
const HEALTH_TEXT: Record<Health, string> = { ok: "text-status-success", warning: "text-status-warning", error: "text-status-error" };
const chip = (on: boolean) => cn(
  "kg-badge text-xs cursor-pointer transition-colors",
  on ? "bg-accent-muted text-accent ring-1 ring-accent/30" : "bg-surface-inset text-content-tertiary hover:text-content-secondary",
);

/** Namespaces the cluster and its add-ons run in, hidden unless asked for. */
export function isSystemNamespace(ns: string): boolean {
  return ns.startsWith("kube-") || ns.startsWith("openshift-") || ns.endsWith("-system");
}

/** An application, with the server's problem rows once they have loaded. */
type ListedApp = Application & { serverProblems?: ProblemRow[] };

/** The first problem in words, as the Overview says it, with how many pods have it. */
const ProblemLine = memo(function ProblemLine({ app }: { app: ListedApp }) {
  if (app.serverProblems) {
    const top = app.serverProblems[0];
    if (!top) return null;
    const label = summaryLabel(top.summary) || stateLabel(top.summary);
    // A problem with one of its workloads reads on its own; one with an
    // autoscaler or a disruption budget it has says which.
    const own = top.owner || app.components.some((c) => c.kind === top.kind && c.name === top.name);
    return (
      <span className={cn("block truncate text-xs", TONE_TEXT[top.summary.tone])} title={[summaryExplanation(top.summary), top.summary.message].filter(Boolean).join("\n\n")}>
        {top.owner ? t("applications.problemPods", { problem: label, count: top.count }) : own ? label : t("applications.problemOn", { problem: label, kind: top.kind, name: top.name })}
        {app.serverProblems.length > 1 && <span className="text-content-tertiary">{` · ${t("applications.moreProblems", { count: app.serverProblems.length - 1 })}`}</span>}
      </span>
    );
  }
  // Until the server's problems arrive, what the lists say.
  const first = app.problems[0];
  if (first) {
    return (
      <span className={cn("block truncate text-xs", HEALTH_TEXT[app.health])} title={[problemExplanation(first.problem), first.message].filter(Boolean).join("\n\n")}>
        {t("applications.problemPods", { problem: problemLabel(first.problem), count: first.pods.length })}
        {app.problems.length > 1 && <span className="text-content-tertiary">{` · ${t("applications.moreProblems", { count: app.problems.length - 1 })}`}</span>}
      </span>
    );
  }
  const unhealthy = app.components.find((c) => c.health !== "ok");
  if (!unhealthy) return null;
  const status = t("applications.workloadStatus", { kind: unhealthy.kind, name: unhealthy.name, status: hasMessage(`objectState.${unhealthy.status}`) ? t(`objectState.${unhealthy.status}`) : unhealthy.status });
  return (
    <span className={cn("block truncate text-xs", HEALTH_TEXT[unhealthy.health])} title={status}>
      {status}
    </span>
  );
});

function useApplications(ns: string) {
  const deployments = useDeployments(ns);
  const statefulSets = useStatefulSets(ns);
  const daemonSets = useDaemonSets(ns);
  const cronJobs = useCronJobs(ns);
  const pods = usePods(ns);
  const services = useServices(ns);
  const ingresses = useIngresses(ns);
  // An autoscaler or disruption budget is part of the application it covers,
  // so a problem with one shows on the application, as on its page.
  const hpas = useHorizontalPodAutoscalers(ns);
  const pdbs = usePodDisruptionBudgets(ns);
  const now = useNow();
  const apps = useMemo(() => buildApplications({
    deployments: deployments.data,
    statefulSets: statefulSets.data,
    daemonSets: daemonSets.data,
    cronJobs: cronJobs.data,
    pods: pods.data,
    services: services.data,
    ingresses: ingresses.data,
    horizontalPodAutoscalers: hpas.data,
    podDisruptionBudgets: pdbs.data,
  } as ApplicationInput, now), [deployments.data, statefulSets.data, daemonSets.data, cronJobs.data, pods.data, services.data, ingresses.data, hpas.data, pdbs.data, now]);
  return {
    apps,
    isLoading: deployments.isLoading || statefulSets.isLoading || daemonSets.isLoading,
    error: deployments.error,
    refetch: () => { void deployments.refetch(); void pods.refetch(); },
  };
}

export default function ApplicationsPage() {
  const curNs = useAppStore((s) => s.currentNamespace);
  const { apps: perNamespace, isLoading, error, refetch } = useApplications(curNs || "all");
  // One from Argo CD, Flux or Helm in several namespaces is one row.
  const listed = useMemo(() => groupAcrossNamespaces(perNamespace), [perNamespace]);
  const { data: problemsData } = useProblems(curNs || "all");
  const apps: ListedApp[] = useMemo(() => (problemsData ? withServerProblems(listed, problemsData.data) : listed), [listed, problemsData]);
  const [onlyProblems, setOnlyProblems] = useBoolSearchParam("problems");
  const [showSystem, setShowSystem] = useBoolSearchParam("system");
  // In the address, so Back to the list and a link keep it.
  const { draft: filter, setDraft: setFilter } = useDraftSearchParam("q");
  const allNamespaces = !curNs || curNs === "all";

  const shown = useMemo(() => apps.filter((a) =>
    (!onlyProblems || a.health !== "ok") && (showSystem || !allNamespaces || !isSystemNamespace(a.namespace)),
  ), [apps, onlyProblems, showSystem, allNamespaces]);
  const hiddenSystem = allNamespaces && !showSystem ? apps.filter((a) => isSystemNamespace(a.namespace)).length : 0;
  const needAttention = apps.filter((a) => a.health !== "ok" && (showSystem || !allNamespaces || !isSystemNamespace(a.namespace))).length;

  const columns = useMemo<TableColumn<ListedApp>[]>(() => [
    {
      key: "name", width: "minmax(14rem, 2fr)", label: t("applications.name"),
      render: (a) => (
        <div className="flex min-w-0 items-start gap-2">
          <span className={cn("mt-1.5", HEALTH_DOT[a.health])} aria-hidden="true" />
          <div className="min-w-0">
            {/* The name keeps its room; the badges after it give theirs up first. */}
            <span className="flex min-w-0 items-center gap-2">
              <Link to={appHref(a)} onClick={(e) => e.stopPropagation()} className="max-w-full shrink-0 truncate font-mono text-content hover:text-accent hover:underline" title={a.name}>{a.name}</Link>
              <ChartBadge app={a} />
              {allNamespaces && <AppNamespaceBadge app={a} />}
            </span>
            <ProblemLine app={a} />
          </div>
        </div>
      ),
      sortValue: (a) => a.name,
      searchValue: (a) => `${a.name} ${(a.namespaces ?? [a.namespace]).join(" ")} ${a.source?.kind === "helm" ? a.source.chart ?? "" : ""} ${a.components.map((c) => c.name).join(" ")}`,
    },
    {
      key: "pods", width: "6.5rem", mobile: true, label: t("applications.pods"), numeric: true,
      render: (a) => (
        <span className="inline-flex items-center gap-2 font-mono text-xs text-content-secondary">
          {a.pods > 0 ? `${a.readyPods}/${a.pods}` : "-"}
          {a.restarts > 0 && (
            <Tooltip content={t("applications.restarts", { count: a.restarts })}>
              <span className="inline-flex items-center gap-0.5 text-content-tertiary"><RefreshCw className="h-3 w-3" aria-hidden="true" />{a.restarts}</span>
            </Tooltip>
          )}
        </span>
      ),
      sortValue: (a) => a.pods - a.readyPods,
    },
    {
      key: "workloads", width: "minmax(8rem, 1fr)", label: t("applications.workloads"),
      render: (a) => {
        const counts = new Map<string, number>();
        for (const c of a.components) counts.set(c.kind, (counts.get(c.kind) ?? 0) + 1);
        return (
          <span className="text-xs text-content-secondary">
            {[...counts].map(([kind, n]) => (n > 1 ? `${kind} ×${n}` : kind)).join(", ")}
          </span>
        );
      },
      sortValue: (a) => a.components.length,
    },
    {
      key: "source", width: "minmax(10rem, 1.3fr)", label: t("applications.from"),
      // At most the cell's width, so its text ends in an ellipsis instead of being cut off.
      render: (a) => <SourceLink app={a} onClick={(e) => e.stopPropagation()} className="max-w-full text-xs text-content-secondary" />,
      sortValue: (a) => a.source?.kind ?? "",
    },
    {
      key: "version", width: "minmax(7rem, 0.9fr)", label: t("applications.version"),
      render: (a) => <span className="truncate font-mono text-xs text-content-secondary" title={a.version}>{a.version ?? "-"}</span>,
      sortValue: (a) => a.version ?? "",
    },
    {
      key: "address", width: "minmax(9rem, 1.2fr)", label: t("applications.address"),
      render: (a) => a.urls[0] ? (
        <a href={a.urls[0]} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="inline-flex max-w-[min(16rem,100%)] items-center gap-1 text-xs text-content-secondary hover:text-accent">
          <span className="truncate" title={a.urls[0]}>{a.urls[0].replace(/^https?:\/\//, "")}</span>
          {a.urls.length > 1 && <span className="text-content-tertiary">+{a.urls.length - 1}</span>}
          <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
        </a>
      ) : <span className="text-content-tertiary">-</span>,
      sortValue: (a) => a.urls[0] ?? "",
    },
    {
      key: "age", width: "5rem", label: t("common.age"), numeric: true,
      render: (a) => <span className="text-xs text-content-tertiary">{a.created ? formatAge(a.created) : "-"}</span>,
      sortValue: (a) => ageSortValue(a.created),
    },
  ], [allNamespaces]);

  if (error && !apps.length) {
    const forbidden = allNamespaces ? t("applications.noAccessAll") : t("applications.noAccess", { namespace: curNs });
    return <QueryError error={error} onRetry={refetch} headings={{ failed: t("applications.errorLoad"), forbidden }} />;
  }

  const chips = (
    <div className="flex flex-wrap items-center gap-2 text-xs">
        <button
          type="button"
          className={chip(onlyProblems)}
          aria-pressed={onlyProblems}
          onClick={() => setOnlyProblems(!onlyProblems)}
        >
          {t("applications.needAttention", { count: needAttention })}
        </button>
        {allNamespaces && (hiddenSystem > 0 || showSystem) && (
          <button
            type="button"
            className={chip(showSystem)}
            aria-pressed={showSystem}
            onClick={() => setShowSystem(!showSystem)}
          >
            {showSystem ? t("applications.systemShown") : t("applications.systemHidden", { count: hiddenSystem })}
          </button>
        )}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col animate-fade-in">
      <DataTable<ListedApp>
        tableId="applications"
        columns={columns}
        data={shown}
        filterKey={`${onlyProblems} ${showSystem}`}
        // Ranked by lib/applications, problems first, until a header is clicked.
        defaultSort={{ column: "" }}
        isLoading={isLoading}
        rowKey={(a) => a.key}
        rowTone={(a) => (a.health === "error" ? "error" : a.health === "warning" ? "warn" : undefined)}
        rowHref={appHref}
        toolbar={chips}
        emptyMessage={onlyProblems ? t("applications.allHealthy") : t("applications.empty")}
        filterPlaceholder={t("applications.filter")}
        filter={filter}
        onFilterChange={setFilter}
        exportName="applications"
      />
    </div>
  );
}
