// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The Overview's panels besides what needs attention: the other clusters,
 * the cluster's numbers, recent changes and, on a quiet day, the last
 * deploys. Each panel says when it is loading or couldn't load, rather than
 * showing zeros or "nothing changed" before it knows.
 */
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Rocket } from "lucide-react";
import { memo, type ReactNode, useMemo } from "react";
import { Link } from "react-router";

import { ChangeRow } from "@/components/changes/ChangeRow";
import { NamespacesChangeList } from "@/components/changes/NamespacesChangeList";
import { ListErrorPanel, StaleNotice } from "@/components/data-list/states";
import { buildRows, type FleetRow, problemCounts, shortStateText, STATE_DOT, stateText } from "@/components/fleet/fleetRows";
import { LiveAge } from "@/components/shared/AgeText";
import { Tooltip } from "@/components/ui";
import type { NamespacesChanges } from "@/hooks/cluster/useNamespacesData";
import { useClustersProblems } from "@/hooks/cluster/useProblems";
import { useAllowedNamespaces, useContexts, useDashboardSummary, useNodes, usePods } from "@/hooks/kube-query/resource-hooks";
import type { ChangeEntry, ChangesData } from "@/hooks/observability/useChanges";
import { useClusterMetrics } from "@/hooks/observability/useMetrics";
import { type MetricsSource, useMetricsSource } from "@/hooks/observability/useUsageHistory";
import { useScopedHref } from "@/hooks/ui/useScopedHref";
import { sentenceGap, t } from "@/i18n";
import { emptyChangesText, historyNote, partlyText, recordsNothing, unrecordedText } from "@/lib/change-history";
import { changeSummary } from "@/lib/change-text";
import { clusterAllocation, percentOf } from "@/lib/cluster-capacity";
import { shortClusterName } from "@/lib/cluster-names";
import { switchContext } from "@/lib/context";
import { formatDateTime } from "@/lib/date-format";
import { metricsServerInstall } from "@/lib/metrics-server";
import { cn, formatAge, resourceDetailHref } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

/** A panel's frame: a heading row and its body. */
export function Panel({ id, title, more, children, className }: { id: string; title: ReactNode; more?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section aria-labelledby={id} className={cn("min-w-0 rounded-lg border border-border bg-surface", className)}>
      <h2 id={id} className="flex items-center gap-2 border-b border-border px-4 py-2.5 text-sm font-semibold text-content">
        {title}
        {more}
      </h2>
      {children}
    </section>
  );
}

/** Lines of skeleton bars in a panel, at the height of the rows that replace them. */
export function PanelSkeleton({ rows = 3, className = "h-9" }: { rows?: number; className?: string }) {
  return (
    <div role="status" aria-label={t("listState.loading")} className="space-y-2 px-4 py-3">
      {Array.from({ length: rows }, (_, i) => <div key={i} aria-hidden className={cn("kg-skeleton", className)} />)}
    </div>
  );
}

/**
 * The other clusters, each with its state in the words the cluster switcher
 * uses; choosing one switches to it. Until the states arrive (other clusters
 * can take seconds to answer) the row lists their names, so the page below
 * doesn't move when they do.
 */
export const OtherClusters = memo(function OtherClusters({ current }: { current: string }) {
  const queryClient = useQueryClient();
  const { data: contexts } = useContexts();
  const { data: problems, error: problemsError } = useClustersProblems((contexts?.length ?? 0) > 1);
  const rows = useMemo(
    () => buildRows({ contexts, problems, problemsError, current, pinned: [] }).filter((r) => !r.current),
    [contexts, problems, problemsError, current],
  );
  if (rows.length === 0) return null;
  // A cloud context goes by its cluster's name, as in the top bar's pill: an EKS ARN took the chip at 390 px.
  const names = (contexts ?? []).map((c) => c.name);
  return (
    <section aria-labelledby="other-clusters" className="flex flex-wrap items-center gap-2">
      <h2 id="other-clusters" className="mr-1 text-xs font-medium text-content-tertiary">{t("overview.otherClusters")}</h2>
      {rows.map((row) => <ClusterChip key={row.name} row={row} shown={shortClusterName(row.name, names)} onSwitch={() => void switchContext(row.name, queryClient)} />)}
    </section>
  );
});

/**
 * A cluster's name and state; the state gives way first when there is no
 * room. A state that is a sentence (which kinds it can't list, why it
 * doesn't answer) shows as its short form, the whole of it in the tooltip.
 */
function ClusterChip({ row, shown, onSwitch }: { row: FleetRow; shown: string; onSwitch: () => void }) {
  const counts = row.state === "error" || row.state === "warn" ? problemCounts(row) : [];
  const state = stateText(row);
  const short = shortStateText(row);
  return (
    // The name and the whole state are the button's name already: what the
    // chip shows, in its words (WCAG 2.5.3), then the whole state.
    <Tooltip content={`${row.name}: ${state}`} describes={false}>
      <button
        type="button"
        onClick={onSwitch}
        aria-label={`${t("overview.switchToState", { context: row.name, state: short })}${short === state ? "" : `. ${state}`}`}
        className="inline-flex min-w-0 max-w-88 items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs hover:border-border-secondary hover:bg-surface-hover"
      >
        <span className={cn("size-1.5 shrink-0 rounded-full", STATE_DOT[row.state])} aria-hidden />
        <span className="min-w-0 truncate font-medium text-content">{shown}</span>
        {" "}
        <span className="min-w-0 shrink-100 truncate text-content-tertiary">
          {counts.length ? counts.map((c, i) => <span key={c.className} className={c.className}>{c.text}{i < counts.length - 1 && ", "}</span>) : short}
        </span>
      </button>
    </Tooltip>
  );
}

/** At these shares of allocatable the used fill turns amber, then red. */
const BUSY = 80;
const FULL = 95;

/** Why the cluster has no CPU and memory figures, and the command that installs metrics-server when that is why. */
export interface NoMetricsNote {
  why: string;
  install?: string;
}

/**
 * Why "No metrics", from the cluster's metrics source: metrics-server isn't
 * installed, with the command that installs it on this cluster (context),
 * or it is and doesn't answer. Unknown until the source is read.
 */
export function noMetricsNote(source: Pick<MetricsSource, "metricsServer"> | undefined, context: string | undefined): NoMetricsNote | undefined {
  if (!source) return undefined;
  if (source.metricsServer) return { why: t("usageChart.unavailable") };
  return { why: t("usageChart.notInstalled"), install: metricsServerInstall(context) };
}

/**
 * CPU or memory as a meter: the fill is what is used, the tick what pods
 * request, both against what the nodes can give. The numbers are in the
 * text beside it; the bar is a picture of them. Without a figure, "No
 * metrics" has why in its tooltip; it takes the focus, so a keyboard opens
 * it too, and a tap does.
 */
function UsageMeter({ label, used, requested, missing }: { label: string; used?: number; requested?: number; missing?: NoMetricsNote }) {
  const pct = (n: number) => Math.round(n);
  const clamp = (n: number) => Math.min(100, Math.max(0, n));
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 py-1.5">
      <dt className="kg-text-body text-content-secondary">{label}</dt>
      <dd className="kg-text-body text-right tabular-nums text-content">
        {used === undefined ? <NoMetrics note={missing} /> : t("overview.stats.used", { percent: pct(used) })}
        {requested !== undefined && <span className="text-content-tertiary"> · {t("overview.stats.requested", { percent: pct(requested) })}</span>}
      </dd>
      {(used !== undefined || requested !== undefined) && (
        <dd aria-hidden className="relative mt-1.5 h-1.5 basis-full rounded-full bg-accent-muted">
          {used !== undefined && (
            <span
              className={cn("absolute inset-y-0 left-0 rounded-full", used >= FULL ? "bg-status-error" : used >= BUSY ? "bg-status-warning" : "bg-accent")}
              style={{ width: `${clamp(used)}%` }}
            />
          )}
          {requested !== undefined && (
            <span className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-content-secondary ring-2 ring-surface" style={{ left: `${clamp(requested)}%` }} />
          )}
        </dd>
      )}
    </div>
  );
}

function NoMetrics({ note }: { note?: NoMetricsNote }) {
  if (!note) return <span className="text-content-tertiary">{t("overview.stats.noMetrics")}</span>;
  const content = (
    <span className="block space-y-1">
      <span className="block">{note.why}</span>
      {note.install && <code className="block select-all break-all font-mono">{note.install}</code>}
    </span>
  );
  return (
    // A button, so a keyboard reaches it and opens the tooltip, as the pointer does (WCAG 2.1.1).
    <Tooltip content={content} maxWidth={420} tap>
      <button type="button" className="cursor-help rounded-sm text-content-tertiary underline decoration-dotted underline-offset-2">{t("overview.stats.noMetrics")}</button>
    </Tooltip>
  );
}

function Fact({ label, value, tone }: { label: string; value: ReactNode; tone?: "error" | "warn" }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5">
      <dt className="kg-text-body text-content-secondary">{label}</dt>
      <dd className={cn("kg-text-body text-right tabular-nums", tone === "error" ? "text-status-error" : tone === "warn" ? "text-status-warning" : "text-content")}>{value}</dd>
    </div>
  );
}

/** "42 running, 1 completed": every pod is accounted for, so a finished job pod doesn't read as one that is down. */
export function podsText(pods: { total: number; running: number; pending: number; failed: number; succeeded?: number }): string {
  const completed = pods.succeeded ?? Math.max(0, pods.total - pods.running - pods.pending - pods.failed);
  const parts = [t("overview.stats.podsRunning", { count: pods.running })];
  if (pods.pending) parts.push(t("overview.stats.podsPending", { count: pods.pending }));
  if (completed) parts.push(t("overview.stats.podsCompleted", { count: completed }));
  if (pods.failed) parts.push(t("overview.stats.podsFailed", { count: pods.failed }));
  return parts.join(", ");
}

/** Nodes, pods, and CPU and memory against what the nodes can give. */
export const ClusterFacts = memo(function ClusterFacts({ clusterWide }: { clusterWide: boolean }) {
  const summary = useDashboardSummary();
  const metrics = useClusterMetrics();
  const { data: source } = useMetricsSource();
  const context = useAppStore((st) => st.currentContext);
  const missing = useMemo(() => noMetricsNote(source, context), [source, context]);
  // Requested is every node's pods over every node: with allowed namespaces
  // the pod list holds only theirs, which would show too little.
  const everyPod = useAllowedNamespaces().length === 0;
  const { data: nodes } = useNodes({ enabled: clusterWide && everyPod });
  const { data: pods } = usePods("", { enabled: clusterWide && everyPod });
  const allocation = useMemo(() => (nodes && pods ? clusterAllocation(pods, nodes) : undefined), [nodes, pods]);
  const s = summary.data;
  const nodesHidden = s?.unavailable?.includes("nodes") === true;
  const podsHidden = s?.unavailable?.includes("pods") === true;
  const cpu = metrics.data?.cpu?.cpuUsagePercent;
  const memory = metrics.data?.memory?.memoryUsagePercent;
  const cpuRequested = allocation ? percentOf(allocation.cpu.requested, allocation.cpu) : undefined;
  const memoryRequested = allocation ? percentOf(allocation.memory.requested, allocation.memory) : undefined;

  // The numbers are the whole cluster's, also with a namespace picked.
  const namespace = useAppStore((st) => st.currentNamespace);
  const picked = namespace && namespace !== "all" ? namespace : undefined;
  return (
    <Panel
      id="cluster-facts"
      title={t("overview.cluster")}
      more={picked && <span className="ml-auto text-xs font-normal text-content-tertiary">{t("overview.clusterWide", { namespace: picked })}</span>}
    >
      {summary.error && !s ? (
        <ListErrorPanel compact title={t("overview.factsError")} error={{ error: summary.error, onRetry: () => void summary.refetch() }} />
      ) : (
        <dl className="divide-y divide-border/60 px-4 py-1.5">
          {!s ? (
            <>
              <SkeletonFact label={t("overview.stats.nodes")} />
              <SkeletonFact label={t("overview.stats.pods")} />
            </>
          ) : (
            <>
              {!nodesHidden && <Fact label={t("overview.stats.nodes")} value={t("overview.stats.ready", { ready: s.nodes.ready, total: s.nodes.total })} tone={s.nodes.ready < s.nodes.total ? "error" : undefined} />}
              {!podsHidden && <Fact label={t("overview.stats.pods")} value={podsText(s.pods)} tone={s.pods.failed ? "warn" : undefined} />}
            </>
          )}
          {metrics.isPending ? (
            <>
              <SkeletonFact label={t("overview.stats.cpu")} />
              <SkeletonFact label={t("overview.stats.memory")} />
            </>
          ) : (
            <>
              <UsageMeter label={t("overview.stats.cpu")} used={cpu} requested={cpuRequested} missing={missing} />
              <UsageMeter label={t("overview.stats.memory")} used={memory} requested={memoryRequested} missing={missing} />
            </>
          )}
        </dl>
      )}
    </Panel>
  );
});

function SkeletonFact({ label }: { label: string }) {
  return (
    <div className="flex items-center justify-between gap-3 py-1.5">
      <dt className="kg-text-body text-content-secondary">{label}</dt>
      <dd aria-label={t("listState.loading")} className="kg-skeleton h-3 w-24" />
    </div>
  );
}

/** Changes to these are what roll out new pods. */
const WORKLOADS = new Set(["Deployment", "StatefulSet", "DaemonSet"]);
const IMAGE = /^spec\.template\.spec\.(?:initContainers|containers)\[[^\]]+\]\.image$/;

/** A workload created, or given a new image. */
export function isDeploy(c: ChangeEntry): boolean {
  if (!WORKLOADS.has(c.kind) || c.action === "deleted") return false;
  return c.action === "created" || (c.fields ?? []).some((f) => IMAGE.test(f.path));
}

/** "2.4.0 → 2.4.1" when only the tag moved, the images' last parts otherwise. */
export function imageMove(from: string, to: string): string {
  const split = (image: string) => {
    const at = image.lastIndexOf(":");
    const slash = image.lastIndexOf("/");
    return at > slash ? { repo: image.slice(0, at), tag: image.slice(at + 1) } : { repo: image, tag: "" };
  };
  const a = split(from);
  const b = split(to);
  if (a.repo === b.repo && a.tag && b.tag) return `${a.tag} → ${b.tag}`;
  const short = (image: string) => image.slice(image.lastIndexOf("/") + 1);
  return `${short(from)} → ${short(to)}`;
}

/** What a deploy did, in a few words. */
function deployText(c: ChangeEntry): string {
  if (c.action === "created") return t("changes.created");
  const image = (c.fields ?? []).find((f) => IMAGE.test(f.path));
  return image?.old && image.new ? imageMove(image.old, image.new) : changeSummary(c);
}

interface ChangesState {
  data?: Pick<ChangesData, "changes" | "unrecorded" | "partlyRecorded" | "history">;
  error: unknown;
  refetch: () => void;
  dataUpdatedAt: number;
}

const SHOWN = 6;

/**
 * The cluster's last changes, newest first, each with its namespace
 * unless one is picked: those KubeGlass recorded and those from the
 * cluster's own records (rollouts, Helm releases, config writes), and the
 * kinds KubeGlass doesn't record in namespace (or, with
 * none, anywhere, and those it records in some namespaces only). Empty, it
 * says nothing changed only where KubeGlass records every kind. With
 * allowed namespaces and none picked, those namespaces' changes instead
 * (across, each asked on its own), and what KubeGlass records in them.
 */
export const RecentChanges = memo(function RecentChanges({ changes, namespace, across }: {
  changes: ChangesState;
  namespace?: string;
  across?: { changes: NamespacesChanges; several: boolean };
}) {
  return (
    <Panel
      id="recent-changes"
      title={<span className="flex-1">{t("overview.recentChanges")}</span>}
      more={(
        <Link to="/timeline?show=changes" className="inline-flex items-center gap-1 text-xs font-normal text-content-link hover:underline">
          {t("overview.allChanges")} <ArrowRight className="size-3" aria-hidden />
        </Link>
      )}
    >
      {across
        ? <NamespacesChangeList list={across.changes.changes} changes={across.changes} read={t("overview.noChangesHistory")} shown={SHOWN} showNamespace={across.several} />
        : <ClusterChanges changes={changes} namespace={namespace} />}
    </Panel>
  );
});

/** RecentChanges' body for one namespace, or the whole cluster. */
function ClusterChanges({ changes, namespace }: { changes: ChangesState; namespace?: string }) {
  const list = changes.data?.changes ?? [];
  const nothing = recordsNothing(changes.data);
  const unrecorded = unrecordedText(changes.data?.unrecorded ?? [], changes.data, namespace);
  const recordingNote = [unrecorded, namespace ? "" : partlyText(changes.data, changes.data?.history)].filter(Boolean).join(sentenceGap());
  // Next to that note, an empty list doesn't say nothing changed: what KubeGlass doesn't record or read may have.
  const notAll = t("changes.emptyNotAll");
  const empty = nothing
    ? unrecorded
    : recordingNote ? emptyChangesText(changes.data?.history, notAll, notAll) : emptyChangesText(changes.data?.history, t("overview.noChangesHistory"));
  if (!changes.data && !changes.error) return <PanelSkeleton />;
  if (changes.error && !changes.data) return <ListErrorPanel compact title={t("overview.changesError")} error={{ error: changes.error, onRetry: changes.refetch }} />;
  return (
    <>
      {changes.error ? <StaleNotice title={t("overview.changesRefreshError")} error={{ error: changes.error, onRetry: changes.refetch, updatedAt: changes.dataUpdatedAt }} /> : null}
      {list.length === 0 ? (
        <p className="px-4 py-5 text-xs text-content-tertiary">{empty}</p>
      ) : (
        <ul className="divide-y divide-border/60">
          {list.slice(0, SHOWN).map((c) => (
            <li key={c.id} className="space-y-0.5 px-4 py-2">
              <ChangeRow change={c} showNamespace={!namespace} />
            </li>
          ))}
        </ul>
      )}
      {recordingNote && !(nothing && list.length === 0) && (
        <p className="border-t border-border px-4 py-2 text-xs text-content-tertiary">{recordingNote}</p>
      )}
      {list.length > 0 && historyNote(changes.data?.history) && (
        <p className="border-t border-border px-4 py-2 text-xs text-content-tertiary">{historyNote(changes.data?.history)}</p>
      )}
    </>
  );
}

const DEPLOYS = 5;

/** On a day nothing needs attention: the workloads that rolled out last, and to what. */
export const LastDeploys = memo(function LastDeploys({ changes }: { changes: readonly ChangeEntry[] }) {
  const deploys = useMemo(() => changes.filter(isDeploy).slice(0, DEPLOYS), [changes]);
  const scoped = useScopedHref();
  if (deploys.length === 0) return null;
  return (
    <Panel id="last-deploys" title={<><Rocket className="size-4 text-content-tertiary" aria-hidden /><span className="flex-1">{t("overview.lastDeploys")}</span></>}>
      <ul className="divide-y divide-border/60">
        {deploys.map((c) => (
          <li key={c.id} className="flex items-baseline gap-3 px-4 py-2 text-xs">
            <Link to={scoped(resourceDetailHref(c.kind, c.namespace, c.name))} className="min-w-0 shrink truncate font-mono text-content hover:underline">{c.name}</Link>
            <span className="min-w-0 flex-1 truncate font-mono text-content-secondary">{deployText(c)}</span>
            <span className="hidden shrink-0 text-content-tertiary sm:inline">{[c.kind, c.namespace].filter(Boolean).join(" · ")}</span>
            <time dateTime={c.time} title={formatDateTime(c.time, { seconds: true })} className="shrink-0 text-content-tertiary"><LiveAge date={c.time}>{() => formatAge(c.time)}</LiveAge></time>
          </li>
        ))}
      </ul>
    </Panel>
  );
});
