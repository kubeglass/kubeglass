// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * One application: whether it works, what needs attention, its workloads
 * and pods, their logs, where it is reached and what changed, and on the
 * Map tab how its parts connect. Workloads are grouped as Applications
 * groups them (lib/applications); states, problems and messages come from
 * the server's summaries.
 */
import "@/components/data-list/data-list.css";

import { ArrowRight, ArrowUpCircle, ExternalLink, History, LayoutGrid, Map as MapIcon, RotateCcw, ScrollText, SquareTerminal } from "lucide-react";
import { Fragment, lazy, memo, type ReactNode, Suspense, useCallback, useId, useMemo, useState } from "react";
import { Link, useParams } from "react-router";

import { AppNamespaces } from "@/components/applications/AppNamespaces";
import { AppRelated } from "@/components/applications/AppRelated";
import { chartName, helmReleaseHref, SourceLink, sourceWithChart } from "@/components/applications/AppSource";
import { NamespacesChangeList } from "@/components/changes/NamespacesChangeList";
import { ListErrorPanel } from "@/components/data-list/states";
import { Breadcrumb } from "@/components/layout/Breadcrumb";
import { clearLogView } from "@/components/logs/log-model";
import { MapView } from "@/components/map/MapView";
import { Refused } from "@/components/PermissionGate";
import { ProblemItem, problemKey, problemsToExplain, useProblemHref } from "@/components/problems/ProblemItem";
import { AgeCell, StatusCell } from "@/components/resource-list/cells";
import { NEEDS, type RowRefusal, useKindRowsAccess, useKindRowsGuard } from "@/components/resource-list/rowAccess";
import { confirmRestart, type RestartTarget } from "@/components/resource-list/useObjectActions";
import { QueryError } from "@/components/shared/QueryError";
import { Button, Select, TabBar } from "@/components/ui";
import { type NamespacesChanges, useNamespacesChanges, useNamespacesProblems } from "@/hooks/cluster/useNamespacesData";
import type { ProblemRow } from "@/hooks/cluster/useProblems";
import { useReadOnly } from "@/hooks/security/usePermissions";
import { useNow } from "@/hooks/useNow";
import { useSearchParam } from "@/hooks/useSearchParam";
import { useTabSearchParam } from "@/hooks/useTabSearchParam";
import { useUpdateSearchParams } from "@/hooks/useUpdateSearchParams";
import { sentenceGap, t } from "@/i18n";
import { Images, images } from "@/kinds/columns/helpers";
import { externalAddresses, servicePorts } from "@/kinds/columns/network";
import { objectHref } from "@/kinds/paths";
import { TONE_DOT, TONE_RANK, TONE_TEXT } from "@/kinds/status";
import type { KindDef, Row } from "@/kinds/types";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import type { ObjectList } from "@/kinds/useObjects";
import { useObjectsIn } from "@/kinds/useObjectsIn";
import { ApiError } from "@/lib/api";
import {
  type AppComponent,
  appHref,
  type Application,
  appParts,
  appVerdict,
  buildApplications,
  findApplication,
  groupAcrossNamespaces,
  type LogTarget,
  logTargets,
  mainLogTarget,
  partOf,
} from "@/lib/applications";
import { joinWords } from "@/lib/kinds-text";
import { leaveThen } from "@/lib/leave-guard";
import type { MapNode } from "@/lib/map/types";
import { isNamespaceName } from "@/lib/namespace-name";
import { timelineOf } from "@/lib/navigation";
import { cn, resourceDetailHref } from "@/lib/utils";

const WorkloadLogs = lazy(() => import("@/components/logs/WorkloadLogs").then((m) => ({ default: m.WorkloadLogs })));

const SHOWN_PODS = 10;
const SHOWN_CHANGES = 8;
const RESTARTABLE = new Set(["Deployment", "StatefulSet", "DaemonSet"]);
const APP_TABS = ["overview", "map"] as const;
type AppTab = (typeof APP_TABS)[number];
const appPanelId = (id: string) => `app-panel-${id}`;
const enc = encodeURIComponent;

type WorkloadKind = AppComponent["kind"];

const objs = (list: ObjectList | undefined) => list?.rows.map((r) => r.obj) ?? [];

/** Where a row is in the lists: its namespace, kind and name. */
const rowKey = (namespace: string, kind: string, name: string) => `${namespace}/${kind}/${name}`;

/**
 * Every list an application is made from, for its namespaces, kept live.
 * Most are in one; one from Argo CD, Flux or Helm may be in several.
 */
function useNamespaceObjects(namespaces: readonly string[]) {
  const registry = useKindRegistry();
  const kinds = useMemo(() => ({
    Deployment: registry.resolve("deployments"),
    StatefulSet: registry.resolve("statefulsets"),
    DaemonSet: registry.resolve("daemonsets"),
    CronJob: registry.resolve("cronjobs"),
    Pod: registry.resolve("pods"),
    Service: registry.resolve("services"),
    Ingress: registry.resolve("ingresses"),
    HorizontalPodAutoscaler: registry.resolve("horizontalpodautoscalers"),
    PodDisruptionBudget: registry.resolve("poddisruptionbudgets"),
    ConfigMap: registry.resolve("configmaps"),
    Secret: registry.resolve("secrets"),
    PersistentVolumeClaim: registry.resolve("persistentvolumeclaims"),
    Node: registry.resolve("nodes"),
    Namespace: registry.resolve("namespaces"),
  }), [registry]);
  const deployments = useObjectsIn(kinds.Deployment, namespaces);
  const statefulSets = useObjectsIn(kinds.StatefulSet, namespaces);
  const daemonSets = useObjectsIn(kinds.DaemonSet, namespaces);
  const cronJobs = useObjectsIn(kinds.CronJob, namespaces);
  const pods = useObjectsIn(kinds.Pod, namespaces);
  const services = useObjectsIn(kinds.Service, namespaces);
  const ingresses = useObjectsIn(kinds.Ingress, namespaces);
  const hpas = useObjectsIn(kinds.HorizontalPodAutoscaler, namespaces);
  const pdbs = useObjectsIn(kinds.PodDisruptionBudget, namespaces);
  const now = useNow();

  const d = deployments.data, s = statefulSets.data, ds = daemonSets.data, cj = cronJobs.data;
  const p = pods.data, svc = services.data, ing = ingresses.data, hpa = hpas.data, pdb = pdbs.data;
  const apps = useMemo(() => groupAcrossNamespaces(buildApplications({
    deployments: objs(d),
    statefulSets: objs(s),
    daemonSets: objs(ds),
    cronJobs: objs(cj),
    pods: objs(p),
    services: objs(svc),
    ingresses: objs(ing),
    horizontalPodAutoscalers: objs(hpa),
    podDisruptionBudgets: objs(pdb),
  }, now)), [d, s, ds, cj, p, svc, ing, hpa, pdb, now]);

  const rows: Record<WorkloadKind | "Pod" | "Service" | "HorizontalPodAutoscaler" | "PodDisruptionBudget", Row[]> = useMemo(() => ({
    Deployment: d?.rows ?? [], StatefulSet: s?.rows ?? [], DaemonSet: ds?.rows ?? [], CronJob: cj?.rows ?? [],
    Pod: p?.rows ?? [], Service: svc?.rows ?? [], HorizontalPodAutoscaler: hpa?.rows ?? [], PodDisruptionBudget: pdb?.rows ?? [],
  }), [d, s, ds, cj, p, svc, hpa, pdb]);

  const workloadLists = [deployments, statefulSets, daemonSets, cronJobs];
  // The namespaces where no workload could be listed, while others' could: no application is found there.
  const unlisted = namespaces.filter((ns) => workloadLists.every((l) => l.failed.includes(ns)));
  return {
    kinds,
    apps,
    rows,
    unlisted,
    /** Those of unlisted where the user may not list them. */
    forbidden: unlisted.filter((ns) => workloadLists.every((l) => l.forbidden.includes(ns))),
    isLoading: workloadLists.some((l) => l.isLoading),
    podsLoading: pods.isLoading,
    // No namespace's pods could be listed; with some, the others' are shown.
    podsError: pods.error,
    refetchPods: pods.refetch,
    // Shown when no workload list loaded at all; one kind the user can't
    // list (a 403 on DaemonSets, say) still leaves the others.
    error: workloadLists.every((l) => l.error) ? deployments.error : null,
    refetch: () => workloadLists.forEach((l) => l.refetch()),
  };
}

function Panel({ title, count, action, children, className }: { title: string; count?: number; action?: ReactNode; children: ReactNode; className?: string }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={cn("min-w-0 rounded-lg border border-border bg-surface", className)}>
      <div className="flex items-center gap-2 border-b border-border px-4 py-2.5">
        <h2 id={id} className="flex-1 text-[0.8125rem] font-semibold text-content">
          {title}
          {count !== undefined && count > 0 && <span className="ml-2 font-normal text-content-tertiary">{count}</span>}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="space-y-2 px-4 py-3" aria-busy>
      {Array.from({ length: rows }, (_, i) => <div key={i} className="h-7 kg-skeleton" />)}
    </div>
  );
}

/** A row of the lists by kind, name and namespace. */
type RowOf = (kind: string, name: string, namespace: string) => Row | undefined;

/** "loading", "forbidden" or "failed" while the pods aren't known. */
function podsState(loading: boolean, error: Error | null): "loading" | "forbidden" | "failed" | undefined {
  if (error) return error instanceof ApiError && error.status === 403 ? "forbidden" : "failed";
  return loading ? "loading" : undefined;
}

const Verdict = memo(function Verdict({ app, rows, problems, pods }: { app: Application; rows: RowOf; problems: ProblemRow[]; pods?: "loading" | "forbidden" | "failed" }) {
  const parts = appParts(app);
  const verdict = appVerdict({
    workloads: parts.flatMap((p) => p.components.map((c) => ({ kind: c.kind, summary: rows(c.kind, c.name, p.namespace)?.summary }))),
    pods: parts.flatMap((p) => p.podNames.map((n) => {
      const row = rows("Pod", n, p.namespace);
      return { summary: row?.summary, phase: (row?.obj.status as { phase?: string } | undefined)?.phase };
    })),
    problems: problems.map((p) => p.summary),
    podsState: pods,
  });
  const quiet = verdict.tone === "ok" || verdict.tone === "neutral";
  return (
    <p role="status" className={cn("flex items-center gap-2 text-sm", quiet ? "text-content-secondary" : TONE_TEXT[verdict.tone])}>
      <span className={cn("size-2 shrink-0 rounded-full", TONE_DOT[verdict.tone])} aria-hidden />
      {t(`appPage.verdict.${verdict.code}`, { ready: verdict.ready, total: verdict.total })}
    </p>
  );
});

/** Restart for every Deployment, StatefulSet and DaemonSet; Upgrade and Roll back for a Helm release. */
function Actions({ app, targets }: { app: Application; targets: RestartTarget[] }) {
  const readOnly = useReadOnly();
  // Asked ahead, as an object's page asks for its Restart, so a user who
  // may restart none of them is told why before pressing.
  const access = useKindRowsAccess(readOnly ? [] : targets, NEEDS.restart);
  const permitted = useKindRowsGuard();
  if (readOnly) return null;
  const refusals = access.filter((a): a is RowRefusal => a.state === "refused");
  const refused = targets.length > 0 && refusals.length === targets.length ? refusals[0] : undefined;
  const restart = async () => {
    // Those it may restart; a toast names the others.
    const allowed = await permitted(targets, NEEDS.restart);
    await confirmRestart(allowed, {
      title: t("appPage.restartTitle", { count: allowed.length, name: app.name }),
      description: (
        <div className="space-y-2">
          <p>{t("appPage.restartBody")}</p>
          <ul className="space-y-0.5 font-mono text-xs text-content">
            {allowed.map(({ kind, row }) => <li key={`${kind.kind}/${row.obj.metadata.name}`}>{kind.kind} {row.obj.metadata.name}</li>)}
          </ul>
        </div>
      ),
    });
  };
  const restartButton = <Button size="sm" onClick={() => void restart()} iconLeft={<RotateCcw className="size-3.5" aria-hidden />}>{t("appPage.restart")}</Button>;
  const helm = app.source?.kind === "helm" ? app.source.name : undefined;
  // A release lives in its own namespace, which may not hold its workloads.
  const releaseNamespace = app.scope ?? app.namespace;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {targets.length > 0 && (refused ? <Refused label={refused.action} reason={refused.reason ?? refused.description}>{restartButton}</Refused> : restartButton)}
      {helm && (
        <>
          <Link to={helmReleaseHref(releaseNamespace, helm)} className="kg-btn min-h-[32px] gap-1.5 px-2.5 py-1.5 text-xs" title={t("appPage.upgradeHint")}>
            <ArrowUpCircle className="size-3.5" aria-hidden /> {t("appPage.upgrade")}
          </Link>
          <Link to={helmReleaseHref(releaseNamespace, helm, "history")} className="kg-btn min-h-[32px] gap-1.5 px-2.5 py-1.5 text-xs" title={t("appPage.rollBackHint")}>
            <History className="size-3.5" aria-hidden /> {t("appPage.rollBack")}
          </Link>
        </>
      )}
    </div>
  );
}

const WORKLOAD_GRID = "grid grid-cols-[minmax(0,1fr)_7.5rem_3.5rem] sm:grid-cols-[minmax(0,1fr)_6.5rem_7.5rem_3.5rem] lg:grid-cols-[minmax(0,1fr)_6.5rem_7.5rem_3.5rem_minmax(0,13rem)] items-center gap-3 px-4";

/** In an application in several namespaces, the namespace a part's rows are in. */
function PartHeading({ namespace }: { namespace: string }) {
  return (
    <li className="border-t border-border/60 bg-surface-secondary/60 px-4 py-1 text-xs text-content-tertiary">
      {t("common.namespace")} <span className="font-mono text-content-secondary">{namespace}</span>
    </li>
  );
}

const Workloads = memo(function Workloads({ app, kinds, rows }: { app: Application; kinds: Record<string, KindDef | undefined>; rows: RowOf }) {
  const parts = appParts(app);
  return (
    <Panel title={t("appPage.workloads")}>
      <div className={cn(WORKLOAD_GRID, "h-8 text-xs text-content-tertiary")} aria-hidden>
        <span>{t("common.name")}</span>
        <span className="hidden sm:block">{t("common.kind")}</span>
        <span>{t("common.status")}</span>
        <span>{t("common.ready")}</span>
        <span className="hidden lg:block">{t("appPage.image")}</span>
      </div>
      <ul aria-label={t("appPage.workloads")}>
        {parts.map((part) => (
          <Fragment key={part.namespace}>
            {parts.length > 1 && <PartHeading namespace={part.namespace} />}
            {part.components.map((c) => {
              const row = rows(c.kind, c.name, part.namespace);
              const kind = kinds[c.kind];
              const href = kind ? objectHref(kind, part.namespace, c.name) : resourceDetailHref(c.kind, part.namespace, c.name);
              const imageList = row ? images(row.obj, c.kind === "CronJob" ? "spec.jobTemplate.spec.template.spec.containers" : undefined) : [];
              return (
                <li key={`${c.kind}/${c.name}`} className={cn(WORKLOAD_GRID, "kg-list-row relative min-h-9 border-t border-border/60 py-1.5 text-[0.8125rem] sm:py-0")}>
                  <span className="min-w-0">
                    <Link to={href} className="kg-list-link block truncate font-mono text-content" title={c.name}>{c.name}</Link>
                    <span className="block truncate text-xs text-content-tertiary sm:hidden">{c.kind}</span>
                  </span>
                  <span className="hidden truncate text-xs text-content-secondary sm:block">{c.kind}</span>
                  <span className="min-w-0 text-xs">{row ? <StatusCell row={row} /> : <span className="text-content-tertiary">–</span>}</span>
                  <span className="font-mono text-xs tabular-nums text-content-secondary">{row?.summary?.ready ?? "–"}</span>
                  <span className="hidden min-w-0 lg:block"><Images list={imageList} /></span>
                </li>
              );
            })}
          </Fragment>
        ))}
      </ul>
    </Panel>
  );
});

const POD_GRID = "grid grid-cols-[minmax(0,1fr)_3.25rem] sm:grid-cols-[minmax(0,1fr)_8.5rem_2.5rem_3.5rem_3.25rem] lg:grid-cols-[minmax(0,1fr)_8.5rem_2.5rem_3.5rem_minmax(0,7rem)_3.5rem_3.25rem] items-center gap-3 px-4";

const Pods = memo(function Pods({ app, podKind, nodeKind, pods, loading, error, onRetry }: { app: Application; podKind?: KindDef; nodeKind?: KindDef; pods: Row[]; loading: boolean; error: Error | null; onRetry: () => void }) {
  const readOnly = useReadOnly();
  const [showAll, setShowAll] = useState(false);
  const several = !!app.parts;
  const mine = useMemo(() => {
    const keys = new Set(appParts(app).flatMap((p) => p.podNames.map((n) => `${p.namespace}/${n}`)));
    return pods
      .filter((r) => keys.has(`${r.obj.metadata.namespace ?? ""}/${r.obj.metadata.name}`))
      .sort((a, b) => TONE_RANK[b.summary?.tone ?? "neutral"] - TONE_RANK[a.summary?.tone ?? "neutral"] || a.obj.metadata.name.localeCompare(b.obj.metadata.name));
  }, [app, pods]);
  const shown = showAll ? mine : mine.slice(0, SHOWN_PODS);
  const href = (namespace: string, name: string, tab?: string) => (podKind ? objectHref(podKind, namespace, name, tab ? { tab } : undefined) : resourceDetailHref("Pod", namespace, name));

  return (
    <Panel title={t("appPage.pods")} count={mine.length}>
      {loading && mine.length === 0 ? <Skeleton rows={2} /> : error && mine.length === 0 ? (
        <ListErrorPanel compact title={t("appPage.podsError")} error={{ error, onRetry }} />
      ) : mine.length === 0 ? (
        <p className="px-4 py-5 text-xs text-content-tertiary">
          {t(app.components.every((c) => c.kind === "CronJob") ? "appPage.noJobPods" : "appPage.noPods")}
        </p>
      ) : (
        <>
          <div className={cn(POD_GRID, "h-8 text-xs text-content-tertiary")} aria-hidden>
            <span>{t("common.name")}</span>
            <span className="hidden sm:block">{t("common.status")}</span>
            <span className="hidden sm:block">{t("common.ready")}</span>
            <span className="hidden sm:block">{t("appPage.restarts")}</span>
            <span className="hidden lg:block">{t("appPage.node")}</span>
            <span className="hidden lg:block">{t("common.age")}</span>
            <span />
          </div>
          <ul aria-label={t("appPage.pods")}>
            {shown.map((row) => {
              const { name } = row.obj.metadata;
              const namespace = row.obj.metadata.namespace ?? app.namespace;
              const node = (row.obj.spec as { nodeName?: string } | undefined)?.nodeName;
              const restarts = row.summary?.restarts ?? 0;
              return (
                <li key={`${namespace}/${name}`} className={cn(POD_GRID, "kg-list-row relative min-h-9 border-t border-border/60 py-1.5 text-[0.8125rem] sm:py-0")}>
                  <span className="min-w-0">
                    <Link to={href(namespace, name)} className="kg-list-link block truncate font-mono text-content" title={several ? `${namespace}/${name}` : name}>{name}</Link>
                    {several && <span className="block truncate font-mono text-xs text-content-tertiary">{namespace}</span>}
                    <span className="block text-xs sm:hidden"><StatusCell row={row} /></span>
                  </span>
                  <span className="hidden min-w-0 text-xs sm:block"><StatusCell row={row} /></span>
                  <span className="hidden font-mono text-xs tabular-nums text-content-secondary sm:block">{row.summary?.ready ?? "–"}</span>
                  <span className={cn("hidden font-mono text-xs tabular-nums sm:block", restarts > 0 ? "text-content-secondary" : "text-content-tertiary")}>{restarts}</span>
                  <span className="hidden min-w-0 lg:block">
                    {node && nodeKind ? (
                      <Link to={objectHref(nodeKind, undefined, node)} className="kg-list-above block truncate font-mono text-xs text-content-secondary hover:text-content hover:underline" title={node}>{node}</Link>
                    ) : <span className="text-xs text-content-tertiary">{node ?? "–"}</span>}
                  </span>
                  <span className="hidden text-xs lg:block"><AgeCell row={row} /></span>
                  <span className="kg-list-above flex items-center justify-end gap-0.5">
                    <Link to={href(namespace, name, "logs")} className="kg-btn-ghost rounded p-1" aria-label={t("appPage.podLogs", { name })} title={t("appPage.logs")}>
                      <ScrollText className="size-3.5" aria-hidden />
                    </Link>
                    {!readOnly && (
                      <Link to={href(namespace, name, "shell")} className="kg-btn-ghost rounded p-1" aria-label={t("appPage.podShell", { name })} title={t("appPage.shell")}>
                        <SquareTerminal className="size-3.5" aria-hidden />
                      </Link>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
          {mine.length > shown.length && (
            <button type="button" onClick={() => setShowAll(true)} className="w-full border-t border-border px-4 py-2 text-left text-xs text-content-link hover:bg-surface-hover">
              {t("overview.showMore", { count: mine.length - shown.length })}
            </button>
          )}
        </>
      )}
    </Panel>
  );
});

const targetId = (x: LogTarget) => `${x.namespace}/${x.kind}/${x.name}`;

/** The merged logs of one workload's pods, with a picker when the application has several. */
const Logs = memo(function Logs({ app, kinds, targets, main }: { app: Application; kinds: Record<string, KindDef | undefined>; targets: LogTarget[]; main?: LogTarget }) {
  const id = useId();
  const [picked] = useSearchParam("logs");
  const updateParams = useUpdateSearchParams();
  // Another workload's logs open unfiltered, on their own containers.
  const setPicked = useCallback((next: string) => updateParams((p) => {
    p.set("logs", next);
    clearLogView(p);
  }, { replace: true }), [updateParams]);
  const current = targets.find((x) => targetId(x) === picked) ?? main;
  const kind = current && kinds[current.kind];
  return (
    <section aria-labelledby={id} className="min-w-0 space-y-2">
      <div className="flex min-h-8 flex-wrap items-center gap-2">
        <h2 id={id} className="text-[0.8125rem] font-semibold text-content">{t("appPage.logs")}</h2>
        {targets.length > 1 && current && (
          <Select
            aria-label={t("appPage.logsOf")}
            value={targetId(current)}
            onChange={setPicked}
            options={targets.map((x) => ({ value: targetId(x), label: app.parts ? `${x.kind} ${x.namespace}/${x.name}` : `${x.kind} ${x.name}` }))}
            className="h-7 py-0 text-xs"
          />
        )}
        {targets.length === 1 && current && <span className="font-mono text-xs text-content-tertiary">{current.kind} {current.name}</span>}
        {current && (
          <Link
            to={kind ? objectHref(kind, current.namespace, current.name, { tab: "logs" }) : resourceDetailHref(current.kind, current.namespace, current.name)}
            className="ml-auto inline-flex items-center gap-1 text-xs text-content-link hover:underline"
          >
            {t("appPage.openLogs")} <ArrowRight className="size-3" aria-hidden />
          </Link>
        )}
      </div>
      {current ? (
        <Suspense fallback={<div className="h-[26rem] animate-pulse rounded-lg bg-surface-secondary" />}>
          {/* One part of the page, half below the fold: the page's first Tab and screen readers start at its top. */}
          <WorkloadLogs key={targetId(current)} kind={current.kind} namespace={current.namespace} name={current.name} className="h-[26rem]" takeFocus={false} />
        </Suspense>
      ) : (
        <p className="rounded-lg border border-border px-4 py-5 text-xs text-content-tertiary">{t("appPage.noLogs")}</p>
      )}
    </section>
  );
});

const Addresses = memo(function Addresses({ app, services, serviceKind }: { app: Application; services: Row[]; serviceKind?: KindDef }) {
  const parts = appParts(app);
  const mine = services.filter((r) => parts.some((p) => p.namespace === r.obj.metadata.namespace && p.services.includes(r.obj.metadata.name)));
  return (
    <Panel title={t("appPage.addresses")}>
      {app.urls.length === 0 && mine.length === 0 ? (
        <p className="px-4 py-4 text-xs text-content-tertiary">{t("appPage.noAddresses")}</p>
      ) : (
        <ul className="divide-y divide-border/60">
          {app.urls.map((url) => (
            <li key={url} className="px-4 py-2">
              <a href={url} target="_blank" rel="noreferrer" className="inline-flex max-w-full items-center gap-1.5 text-[0.8125rem] text-content-link hover:underline">
                <span className="truncate">{url.replace(/^https?:\/\//, "")}</span>
                <ExternalLink className="size-3 shrink-0" aria-hidden />
              </a>
            </li>
          ))}
          {mine.map((row) => {
            const { name } = row.obj.metadata;
            const namespace = row.obj.metadata.namespace ?? app.namespace;
            const type = (row.obj.spec as { type?: string } | undefined)?.type ?? "ClusterIP";
            const ports = servicePorts(row.obj);
            const external = externalAddresses(row.obj);
            return (
              <li key={`${namespace}/${name}`} className="space-y-0.5 px-4 py-2">
                <div className="flex items-baseline gap-2">
                  <Link
                    to={serviceKind ? objectHref(serviceKind, namespace, name) : resourceDetailHref("Service", namespace, name)}
                    className="min-w-0 flex-1 truncate font-mono text-[0.8125rem] text-content hover:underline"
                  >
                    {name}
                  </Link>
                  <span className="shrink-0 text-xs text-content-tertiary">{type}</span>
                </div>
                <p className="truncate font-mono text-xs text-content-secondary" title={[...ports, ...external].join("\n")}>
                  {[ports.join(", ") || "–", ...external].join(" · ")}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
});

const Changes = memo(function Changes({ app, changes }: { app: Application; changes: NamespacesChanges }) {
  const includes = useMemo(() => partOf(app), [app]);
  const mine = useMemo(() => changes.changes.filter((c) => includes(c)), [changes.changes, includes]);
  return (
    <Panel
      title={t("appPage.changes")}
      action={(
        <Link to={app.parts ? timelineOf(app.parts.map((p) => p.namespace)) : `/timeline?show=changes&ns=${enc(app.namespace)}`} className="inline-flex items-center gap-1 text-xs text-content-link hover:underline">
          {t("appPage.allChanges")} <ArrowRight className="size-3" aria-hidden />
        </Link>
      )}
    >
      <NamespacesChangeList list={mine} changes={changes} read={t("appPage.noChangesHistory")} shown={SHOWN_CHANGES} showNamespace={!!app.parts} />
    </Panel>
  );
});

function NotFound({ namespace, name, others }: { namespace: string; name: string; others: Application[] }) {
  return (
    <div className="rounded-lg border border-border bg-surface px-5 py-6">
      <h1 className="text-base font-semibold text-content">{t("appPage.notFound", { name, namespace })}</h1>
      <p className="mt-1 max-w-prose text-sm text-content-secondary">{t("appPage.notFoundBody", { namespace })}</p>
      {others.length > 0 && (
        <div className="mt-3 text-sm text-content-secondary">
          <p>{t("appPage.sameName")}</p>
          <ul className="mt-1 space-y-0.5">
            {others.map((a) => (
              <li key={a.key}>
                <Link to={appHref(a)} className="text-content-link hover:underline">{a.source ? sourceWithChart(a.source) : `${a.name} (${a.label ?? t("appPage.from.none")})`}</Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      <Link to={`/apps?ns=${enc(namespace)}`} className="kg-btn mt-4 inline-flex px-3 py-1.5 text-xs">{t("appPage.backToApps", { namespace })}</Link>
    </div>
  );
}

export default function ApplicationPage() {
  const params = useParams();
  const namespace = params.namespace ?? "";
  const name = params.name ?? "";
  const [source] = useSearchParam("source");
  // An application in several namespaces names the others (lib/applications appHref).
  const [also] = useSearchParam("in");
  const namespaces = useMemo(() => [namespace, ...also.split(",").filter((n) => n && n !== namespace && isNamespaceName(n))], [namespace, also]);
  const data = useNamespaceObjects(namespaces);
  const problemHref = useProblemHref();

  const app = useMemo(() => findApplication(data.apps, namespace, name, source || undefined), [data.apps, namespace, name, source]);
  // Its problems and changes are those of the namespaces the header names: one in= names but the
  // application wasn't found in (the user may not list it, say) isn't among them.
  const shown = useMemo(() => (app ? app.namespaces ?? [app.namespace] : namespaces), [app, namespaces]);
  const problemsData = useNamespacesProblems(shown);
  const changes = useNamespacesChanges(shown, 500);
  const forbidden = data.forbidden.filter((ns) => !shown.includes(ns));
  const unlisted = data.unlisted.filter((ns) => !shown.includes(ns) && !forbidden.includes(ns));
  const sameName = useMemo(() => data.apps.filter((a) => a.namespace === namespace && a.name === name && a !== app), [data.apps, namespace, name, app]);

  const byName = useMemo(() => {
    const m = new Map<string, Row>();
    for (const [kind, list] of Object.entries(data.rows)) for (const r of list) m.set(rowKey(r.obj.metadata.namespace ?? "", kind, r.obj.metadata.name), r);
    return m;
  }, [data.rows]);
  const rowOf = useMemo<RowOf>(() => (kind, n, ns) => byName.get(rowKey(ns, kind, n)), [byName]);

  const problems = useMemo(() => {
    if (!app) return [];
    const includes = partOf(app);
    return problemsData.rows.filter((p) => includes(p));
  }, [app, problemsData.rows]);
  const explainedRows = useMemo(() => problemsToExplain(problems, problemKey), [problems]);

  const targets = useMemo(() => (app ? logTargets(app, objs({ rows: data.rows.Pod })) : []), [app, data.rows.Pod]);
  const main = useMemo(() => (app ? mainLogTarget(app, targets, problems) : undefined), [app, targets, problems]);
  const restartTargets = useMemo(() => (app ? appParts(app) : []).flatMap((part) => part.components.flatMap((c) => {
    const kind = data.kinds[c.kind];
    const row = rowOf(c.kind, c.name, part.namespace);
    return RESTARTABLE.has(c.kind) && kind?.features.restart && row ? [{ kind, row }] : [];
  })), [app, data.kinds, rowOf]);

  const [tab, setTab] = useTabSearchParam<AppTab>("tab", "overview", APP_TABS);
  // The map keeps the application's own objects and what sends traffic to them or they use.
  const onMap = useMemo(() => {
    if (!app) return undefined;
    const includes = partOf(app);
    return (n: MapNode) => includes({ kind: n.kind, name: n.name });
  }, [app]);
  const tabs = [
    { id: "overview", label: t("appPage.tabs.overview"), icon: LayoutGrid },
    { id: "map", label: t("appPage.tabs.map"), icon: MapIcon },
  ];

  const crumbs = [
    { label: t("appPage.applications"), path: "/apps" },
    { label: namespace, path: `/apps?ns=${enc(namespace)}` },
    { label: name },
  ];

  if (data.error && data.apps.length === 0) {
    return <QueryError page error={data.error} onRetry={data.refetch} headings={{ failed: t("appPage.errorLoad"), forbidden: t("applications.noAccess", { namespace }) }} />;
  }

  return (
    <div className="mx-auto max-w-[1400px] space-y-4 animate-fade-in">
      <Breadcrumb items={crumbs} />
      {!app ? (
        data.isLoading ? (
          <div className="space-y-4" aria-busy aria-label={t("appPage.loading")}>
            <div className="h-14 w-72 kg-skeleton" />
            <div className="h-40 animate-pulse rounded-lg bg-surface-secondary" />
          </div>
        ) : (
          <NotFound namespace={namespace} name={name} others={sameName} />
        )
      ) : (
        <>
          <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
            <div className="min-w-0 space-y-1.5">
              <h1 className="truncate font-mono text-lg font-semibold text-content">{app.name}</h1>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-content-tertiary">
                <AppNamespaces namespaces={shown} namespaceKind={data.kinds.Namespace} />
                <SourceLink app={app} withLabel className="text-content-secondary" />
                {chartName(app.source) && <span>{t("applications.chart")} <span className="font-mono text-content-secondary">{chartName(app.source)}</span></span>}
                {app.version && <span>{t("common.version")} <span className="font-mono text-content-secondary">{app.version}</span></span>}
              </div>
              {(forbidden.length > 0 || unlisted.length > 0) && (
                <p className="text-xs text-content-tertiary">
                  {[
                    forbidden.length > 0 && t("appPage.forbiddenIn", { count: forbidden.length, namespaces: joinWords(forbidden) }),
                    unlisted.length > 0 && t("appPage.unlistedIn", { count: unlisted.length, namespaces: joinWords(unlisted) }),
                  ].filter(Boolean).join(sentenceGap())}
                </p>
              )}
              <Verdict app={app} rows={rowOf} problems={problems} pods={podsState(data.podsLoading, data.podsError)} />
              {sameName.length > 0 && (
                <p className="text-xs text-content-tertiary">
                  {t("appPage.sameName")}{" "}
                  {sameName.map((a, i) => (
                    <span key={a.key}>
                      {i > 0 && ", "}
                      <Link to={appHref(a)} className="text-content-link hover:underline">{a.source ? sourceWithChart(a.source) : (a.label ?? a.name)}</Link>
                    </span>
                  ))}
                </p>
              )}
            </div>
            <Actions app={app} targets={restartTargets} />
          </header>

          {/* Another tab closes the map, and the object open beside it: unsaved work there asks first. */}
          <TabBar variant="underline" tabs={tabs} activeTab={tab} onTabChange={(id) => leaveThen(() => setTab(id as AppTab))} ariaLabel={t("appPage.tabs.label", { name: app.name })} getPanelId={appPanelId} />

          {tab === "map" ? (
            <div role="tabpanel" id={appPanelId("map")} aria-labelledby="tab-map">
              <MapView className="h-[70vh] min-h-[28rem]" namespace={app.namespace} namespaces={app.namespaces} include={onMap} grouping={false} scopeLabel={app.name} />
            </div>
          ) : (
          <div role="tabpanel" id={appPanelId("overview")} aria-labelledby="tab-overview" className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
            <div className="min-w-0 space-y-4">
              {(problems.length > 0 || problemsData.unavailable.length > 0 || problemsData.unanswered.length > 0) && (
                <Panel title={t("appPage.needsAttention")} count={problems.length}>
                  {problems.length > 0 && (
                    <ul className="divide-y divide-border/70">
                      {problems.map((p) => <ProblemItem key={problemKey(p)} p={p} href={problemHref} explain={explainedRows.has(problemKey(p))} showNamespace={!!app.parts} />)}
                    </ul>
                  )}
                  {problemsData.unavailable.length > 0 && (
                    <p className={cn("px-4 py-2 text-xs text-content-tertiary", problems.length > 0 && "border-t border-border")}>
                      {t("overview.cantSee", { kinds: problemsData.unavailable.join(", ") })}
                    </p>
                  )}
                  {problemsData.unanswered.length > 0 && (
                    <p className={cn("px-4 py-2 text-xs text-content-tertiary", (problems.length > 0 || problemsData.unavailable.length > 0) && "border-t border-border")}>
                      {t("overview.unanswered", { kinds: problemsData.unanswered.join(", ") })}
                    </p>
                  )}
                </Panel>
              )}
              <Workloads app={app} kinds={data.kinds} rows={rowOf} />
              <Pods app={app} podKind={data.kinds.Pod} nodeKind={data.kinds.Node} pods={data.rows.Pod} loading={data.podsLoading} error={data.podsError} onRetry={data.refetchPods} />
              <Logs app={app} kinds={data.kinds} targets={targets} main={main} />
            </div>
            <div className="min-w-0 space-y-4">
              <Addresses app={app} services={data.rows.Service} serviceKind={data.kinds.Service} />
              <AppRelated app={app} kinds={data.kinds} rows={rowOf} />
              <Changes app={app} changes={changes} />
            </div>
          </div>
          )}
        </>
      )}
    </div>
  );
}
