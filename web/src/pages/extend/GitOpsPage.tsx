// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Applications › GitOps: the Argo CD and Flux applications KubeGlass found,
 * with their sync state, source and revision, and sync and refresh, and for
 * Argo CD stop and roll back. An application's workloads and pods are on its page under
 * Applications. ?view= switches to the destination clusters, the
 * controller-to-cluster tree or the source repositories.
 */
import { ChevronRight, ExternalLink, RefreshCw, Server } from "lucide-react";
import { memo, type ReactNode, useCallback, useId, useMemo, useState } from "react";
import { Link } from "react-router";

import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { ListSkeleton } from "@/components/data-list/parts";
import { confirm } from "@/components/dialogs/ConfirmDialog";
import { healthStatusLabel, syncStatusLabel } from "@/components/gitops/GitOpsBadges";
import { kubeToast } from "@/components/notifications/Toast";
import { EmptyState as SharedEmptyState } from "@/components/shared/EmptyState";
import { QueryError } from "@/components/shared/QueryError";
import { Button, Select, ViewSwitch } from "@/components/ui";
import { InlineError } from "@/components/ui/InlineError";
import {
  failedIn,
  useGitOpsAppEvents,
  useGitOpsApplications,
  useGitOpsAppTree,
  useGitOpsManagedClusters,
  useGitOpsProviders,
  useGitOpsRefresh,
  useGitOpsRefreshApp,
  useGitOpsRollback,
  useGitOpsSources,
  useGitOpsSync,
  useGitOpsSyncHistory,
  useGitOpsTerminateSync,
  useGitOpsTopology,
} from "@/hooks/operations/useGitOpsProviders";
import { useDraftSearchParam, useListFilterParam } from "@/hooks/useDraftSearchParam";
import { useSearchParam } from "@/hooks/useSearchParam";
import { useTabSearchParam } from "@/hooks/useTabSearchParam";
import { useUpdateSearchParams } from "@/hooks/useUpdateSearchParams";
import { t } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { TONE_DOT, TONE_TEXT } from "@/kinds/status";
import type { Tone } from "@/kinds/types";
import { appHref } from "@/lib/applications";
import { formatDateTime } from "@/lib/date-format";
import { cn, timeAgo } from "@/lib/utils";
import type {
  GitOpsApplication,
  GitOpsAppSource,
  GitOpsHealthStatus,
  GitOpsListFailure,
  GitOpsManagedCluster,
  GitOpsProviderInfo,
  GitOpsProviderKind,
  GitOpsSource,
  GitOpsSyncHistoryEntry,
  GitOpsSyncStatus,
  GitOpsTopologyNode,
} from "@/types/gitops-providers";

const VIEWS = ["applications", "clusters", "topology", "sources"] as const;
type View = (typeof VIEWS)[number];

const SYNC_TONE: Record<GitOpsSyncStatus, Tone> = { Synced: "ok", OutOfSync: "warn", Unknown: "neutral" };
const HEALTH_TONE: Record<GitOpsHealthStatus, Tone> = {
  Healthy: "ok", Degraded: "error", Missing: "error", Progressing: "progress", Suspended: "neutral", Unknown: "neutral",
};
const syncTone = (s: GitOpsSyncStatus): Tone => SYNC_TONE[s] ?? "neutral";
const healthTone = (s: string | undefined): Tone => HEALTH_TONE[s as GitOpsHealthStatus] ?? "neutral";

/** The counts the facts line offers as filters, worst first. */
const COUNTS = [
  { param: "health", value: "Degraded", key: "gitops.countDegraded", tone: "error" },
  { param: "health", value: "Missing", key: "gitops.countMissing", tone: "error" },
  { param: "sync", value: "OutOfSync", key: "gitops.countOutOfSync", tone: "warn" },
  { param: "health", value: "Progressing", key: "gitops.countProgressing", tone: "progress" },
] as const;

const TOGGLE: Record<"error" | "warn" | "progress", { on: string; off: string }> = {
  error: { on: "border-status-error bg-status-error-muted text-status-error", off: "border-border text-status-error hover:border-status-error" },
  warn: { on: "border-status-warning bg-status-warning-muted text-status-warning", off: "border-border text-status-warning hover:border-status-warning" },
  progress: { on: "border-status-info bg-status-info-muted text-status-info", off: "border-border text-status-info hover:border-status-info" },
};

const PROVIDER_NAME: Record<GitOpsProviderKind, string> = { argocd: "Argo CD", flux: /* i18n-ignore */ "Flux" };

const isLocal = (a: GitOpsApplication) => !a.destCluster || a.destCluster === "in-cluster" || a.destServer === "https://kubernetes.default.svc";
const clusterOf = (a: GitOpsApplication) => a.destCluster || "in-cluster";

/** "https://github.com/org/repo.git" → "github.com/org/repo". */
const shortRepo = (url: string) => url.replace(/^[a-z]+:\/\//, "").replace(/\.git$/, "");
/** A Git commit as its first 7 characters; a chart version as it is. */
const shortRevision = (rev: string) => (/^[0-9a-f]{40}$/.test(rev) ? rev.slice(0, 7) : rev);
/** Every source of an application: a multi-source one's list, or its one source. */
const sourcesOf = (a: GitOpsApplication): readonly Pick<GitOpsAppSource, "repoURL" | "path" | "chart" | "targetRef">[] => (a.sources?.length ? a.sources : [a]);
/** A deploy's revision, or a multi-source application's revisions. */
const entryRevision = (e: GitOpsSyncHistoryEntry) => (e.revision ? shortRevision(e.revision) : (e.revisions ?? []).map(shortRevision).join(", "));

/** A status as the lists show one: a dot and the word, in the status's color. */
/**
 * A state with its dot. In a list's column (wrap) a word too long for a
 * phone breaks onto a second line, hyphenated; elsewhere it is cut short.
 */
function StatusText({ tone, label, wrap = false }: { tone: Tone; label: string; wrap?: boolean }) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5 text-xs", TONE_TEXT[tone])}>
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[tone])} />
      <span className={wrap ? "min-w-0 hyphens-auto break-words" : "truncate"}>{label}</span>
    </span>
  );
}

function sortGitOpsHistory(entries: readonly GitOpsSyncHistoryEntry[]): GitOpsSyncHistoryEntry[] {
  return [...entries].sort((left, right) => {
    const timeDelta = new Date(right.deployedAt).getTime() - new Date(left.deployedAt).getTime();
    if (timeDelta !== 0) return timeDelta;
    return right.id - left.id;
  });
}

/**
 * Sync and refresh; for Argo CD also stop a running sync and roll back to
 * the deploy before the current one, after asking. Argo CD refuses a
 * rollback while auto-sync is on (it would sync the app straight back), so
 * Roll back is off then and the line says why. Flux has neither: it can't
 * stop a reconcile, and going back is a revert in Git.
 */
export function GitOpsAppActions({ app }: { app: GitOpsApplication }) {
  const syncMutation = useGitOpsSync();
  const refreshMutation = useGitOpsRefreshApp();
  const terminateMutation = useGitOpsTerminateSync();
  const rollbackMutation = useGitOpsRollback();
  const isArgo = app.provider === "argocd";
  const target = { namespace: app.namespace, name: app.name, instance: app.instanceId, kind: app.rawKind };
  const { data: history = [] } = useGitOpsSyncHistory(target, { enabled: isArgo });
  const lineId = useId();

  const sortedHistory = useMemo(() => sortGitOpsHistory(history), [history]);
  const rollbackTarget = sortedHistory[1] ?? null;
  const isBusy = syncMutation.isPending || refreshMutation.isPending || terminateMutation.isPending || rollbackMutation.isPending;
  const canTerminate = isArgo && app.operationPhase === "Running";
  const canRollBack = !!rollbackTarget && !app.autoSync;
  const lastSyncedAt = timeAgo(app.lastSyncedAt);

  const run = useCallback(async (action: () => Promise<unknown>, done: string, failed: string) => {
    try {
      await action();
      kubeToast.success(done);
    } catch (error) {
      kubeToast.apiError(failed, error);
    }
  }, []);

  const rollBack = async () => {
    if (!rollbackTarget) return;
    const revision = entryRevision(rollbackTarget);
    const ok = await confirm({
      title: t("gitops.rollbackTitle", { name: app.name }),
      description: t("gitops.rollbackBody", {
        name: app.name,
        revision,
        date: formatDateTime(rollbackTarget.deployedAt),
        ago: timeAgo(rollbackTarget.deployedAt),
      }),
      confirmLabel: t("gitops.rollBack"),
      variant: "warning",
      guard: {},
    });
    if (!ok) return;
    await run(() => rollbackMutation.mutateAsync({ ...target, revision: rollbackTarget.id }), t("gitops.rollbackStartedFor", { name: app.name }), t("gitops.failedToRollBack", { name: app.name }));
  };

  const line = !isArgo
    ? t("gitops.lastSyncFlux", { lastSyncedAt })
    : app.autoSync && rollbackTarget
      ? t("gitops.lastSyncAutoSync", { lastSyncedAt })
      : rollbackTarget
        ? t("gitops.lastSyncRollbackTarget", { lastSyncedAt, value: entryRevision(rollbackTarget) })
        : t("gitops.lastSyncNoRollback", { lastSyncedAt });

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <p id={lineId} className="text-xs text-content-secondary">{line}</p>
      <div className="flex flex-wrap gap-2">
        <Button size="xs" variant="primary" disabled={isBusy}
          onClick={() => void run(() => syncMutation.mutateAsync(target), t("gitops.syncStartedFor", { name: app.name }), t("gitops.failedToSync", { name: app.name }))}>
          {t("gitops.syncNow")}
        </Button>
        <Button size="xs" disabled={isBusy}
          onClick={() => void run(() => refreshMutation.mutateAsync(target), t("gitops.refreshed", { name: app.name }), t("gitops.failedToRefresh", { name: app.name }))}>
          {t("gitops.refreshApp")}
        </Button>
        {canTerminate && (
          <Button size="xs" disabled={isBusy}
            onClick={() => void run(() => terminateMutation.mutateAsync(target), t("gitops.stoppingSyncOf", { name: app.name }), t("gitops.failedToStopSync", { name: app.name }))}>
            {t("gitops.stopSync")}
          </Button>
        )}
        {isArgo && (
          <Button size="xs" disabled={isBusy || !canRollBack} aria-describedby={lineId} onClick={() => void rollBack()}>
            {t("gitops.rollBack")}
          </Button>
        )}
      </div>
    </div>
  );
}

const APP_DETAIL_TABS = ["overview", "tree", "events"] as const;
type AppDetailTab = (typeof APP_DETAIL_TABS)[number];

function AppDetail({ app }: { app: GitOpsApplication }) {
  const [tab, setTab] = useTabSearchParam<AppDetailTab>("dtab", "overview", APP_DETAIL_TABS);
  return (
    <div className="space-y-3">
      <GitOpsAppActions app={app} />
      <ViewSwitch
        label={t("gitops.appViews", { name: app.name })}
        value={tab}
        onChange={setTab}
        options={[
          { value: "overview", label: t("gitops.overview") },
          { value: "tree", label: t("gitops.resources") },
          { value: "events", label: t("gitops.events") },
        ]}
      />
      {tab === "overview" && <AppOverview app={app} />}
      {tab === "tree" && <AppTree app={app} />}
      {tab === "events" && <AppEvents app={app} />}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-content-tertiary">{label}</dt>
      <dd className="min-w-0 break-words text-content">{children}</dd>
    </>
  );
}

/** A repository as a link when it is a web address. */
function RepoLink({ url }: { url: string }) {
  if (!/^https?:\/\//.test(url)) return <span className="font-mono">{url || "-"}</span>;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-mono underline underline-offset-2 hover:text-accent">
      {shortRepo(url)}
      <ExternalLink className="size-3" aria-hidden />
    </a>
  );
}

/** One source of a multi-source application: chart or repository, path, ref and the revision synced. */
function SourceLine({ source }: { source: GitOpsAppSource }) {
  return (
    <li className="min-w-0 break-words font-mono">
      {source.chart
        ? <>{source.chart} <span className="text-content-tertiary">{shortRepo(source.repoURL)}</span></>
        : <RepoLink url={source.repoURL} />}
      {source.path && <span className="text-content-secondary">{` · ${source.path}`}</span>}
      <span className="text-content-secondary">{` · ${source.targetRef || /* i18n-ignore */ "HEAD"}`}</span>
      {source.revision && source.revision !== source.targetRef && <span className="text-content-tertiary" title={source.revision}>{` · ${shortRevision(source.revision)}`}</span>}
      {source.ref && <>{" "}<span className="kg-badge bg-surface-inset text-xs text-content-tertiary">{`$${source.ref}`}</span></>}
    </li>
  );
}

/** An application's source or sources, destination, project, resources and conditions. */
export function AppOverview({ app }: { app: GitOpsApplication }) {
  const sources = app.sources ?? [];
  return (
    <div className="space-y-3">
      <dl className="grid max-w-3xl grid-cols-[8rem_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
        {sources.length > 0 ? (
          <Fact label={t("gitops.sources")}>
            <ul className="space-y-1">{sources.map((src, i) => <SourceLine key={i} source={src} />)}</ul>
          </Fact>
        ) : (
          <>
            <Fact label={t("gitops.source")}>
              {app.chart ? <span className="font-mono">{app.chart}</span> : <RepoLink url={app.repoURL} />}
            </Fact>
            {app.path && <Fact label={t("gitops.path")}><span className="font-mono">{app.path}</span></Fact>}
            <Fact label={t("gitops.ref")}><span className="font-mono">{app.targetRef || /* i18n-ignore */ "HEAD"}</span></Fact>
            {app.revision && <Fact label={t("gitops.revision")}><span className="font-mono" title={app.revision}>{app.revision}</span></Fact>}
          </>
        )}
        <Fact label={t("gitops.destination")}>
          {t("gitops.destinationValue", { namespace: app.destNamespace || app.namespace, cluster: clusterOf(app) })}
          {app.destServer && <span className="ml-1 font-mono text-content-tertiary">{app.destServer}</span>}
        </Fact>
        {app.project && <Fact label={t("gitops.project")}>{app.project}</Fact>}
        <Fact label={t("gitops.resources")}>
          {t("gitops.resourcesSummary", { count: app.resourceCount, synced: app.syncedCount, outOfSync: app.outOfSyncCount })}
        </Fact>
        {app.managedBy && <Fact label={t("gitops.parent")}>{app.managedBy}</Fact>}
        {(app.childCount ?? 0) > 0 && <Fact label={t("gitops.children")}>{t("gitops.childApps", { count: app.childCount ?? 0 })}</Fact>}
        <Fact label={t("gitops.instance")}>
          <span className="font-mono">{app.instanceId}</span>
          <span className="ml-1 text-content-tertiary">{app.rawKind}</span>
        </Fact>
      </dl>
      {app.conditions && app.conditions.length > 0 && (
        <div>
          <h4 className="mb-1 text-xs font-medium text-content-secondary">{t("gitops.conditions")}</h4>
          <ul className="space-y-1 text-xs">
            {app.conditions.map((c, i) => (
              <li key={i} className="flex items-start gap-2">
                <span aria-hidden className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", c.status === "True" ? TONE_DOT.ok : TONE_DOT.error)} />
                <div className="min-w-0 flex-1">
                  <span className="font-medium text-content">{c.type}</span>
                  {c.reason && <span className="text-content-tertiary"> · {c.reason}</span>}
                  {c.message && <p className="text-content-secondary">{c.message}</p>}
                </div>
                <span className="shrink-0 text-content-tertiary">{timeAgo(c.lastAt)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function AppTree({ app }: { app: GitOpsApplication }) {
  const { data: tree, isLoading, error, refetch } = useGitOpsAppTree({ namespace: app.namespace, name: app.name, instance: app.instanceId, kind: app.rawKind });
  const grouped = useMemo(() => {
    const map = new Map<string, NonNullable<typeof tree>>();
    for (const node of tree ?? []) map.set(node.kind, [...(map.get(node.kind) ?? []), node]);
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [tree]);

  if (isLoading) return <p role="status" className="text-xs text-content-tertiary">{t("gitops.loadingResourceTree")}</p>;
  if (error) return <QueryError error={error} headings={{ failed: t("gitops.failedToLoadResource") }} onRetry={() => void refetch()} />;
  if (grouped.length === 0) return <p className="text-xs text-content-tertiary">{t("gitops.noManagedResourcesFound")}</p>;

  return (
    <div className="grid gap-x-8 gap-y-3 text-xs sm:grid-cols-2 xl:grid-cols-3">
      {grouped.map(([kind, nodes]) => (
        <div key={kind}>
          <h4 className="mb-1 font-medium text-content-secondary">{kind} <span className="text-content-tertiary">{nodes.length}</span></h4>
          <ul className="space-y-0.5">
            {nodes.map((node, i) => {
              const href = isLocal(app) ? hrefFor({ kind: node.kind, namespace: node.namespace || undefined, name: node.name }) : undefined;
              return (
                <li key={`${node.namespace}/${node.name}/${i}`} className="flex min-w-0 items-center gap-2">
                  {href
                    ? <Link to={href} className="truncate font-mono text-content hover:text-accent hover:underline" title={node.name}>{node.name}</Link>
                    : <span className="truncate font-mono text-content" title={node.name}>{node.name}</span>}
                  {node.status && node.status !== "Synced" && <StatusText tone="warn" label={node.status === "OutOfSync" ? syncStatusLabel("OutOfSync") : node.status} />}
                  {node.health && node.health !== "Healthy" && <StatusText tone={healthTone(node.health)} label={healthStatusLabel(node.health as GitOpsHealthStatus)} />}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

function AppEvents({ app }: { app: GitOpsApplication }) {
  const { data: events, isLoading, error, refetch } = useGitOpsAppEvents({ namespace: app.namespace, name: app.name, instance: app.instanceId, kind: app.rawKind });
  if (isLoading) return <p role="status" className="text-xs text-content-tertiary">{t("gitops.loadingEvents")}</p>;
  if (error) return <QueryError error={error} headings={{ failed: t("gitops.failedToLoadEvents") }} onRetry={() => void refetch()} />;
  if (!events || events.length === 0) return <p className="text-xs text-content-tertiary">{t("gitops.noRecentEvents")}</p>;
  return (
    <ul className="max-w-4xl space-y-1 text-xs">
      {events.map((ev, i) => {
        const warn = ev.type !== "normal" && ev.type !== "info";
        return (
          <li key={i} className="flex items-start gap-2">
            <span aria-hidden className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", warn ? TONE_DOT.warn : TONE_DOT.neutral)} />
            <div className="min-w-0 flex-1">
              <span className={cn("font-medium", warn ? "text-status-warning" : "text-content")}>{ev.reason}</span>
              {ev.component && <span className="text-content-tertiary"> · {ev.component}</span>}
              <p className="text-content-secondary">{ev.message}</p>
            </div>
            <span className="shrink-0 text-content-tertiary">{timeAgo(ev.timestamp)}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** Shown when the cluster has neither Argo CD nor Flux. */
export function GitOpsEmptyState({ onRefresh }: { onRefresh?: () => void }) {
  return (
    <SharedEmptyState
      icon={<Server className="h-7 w-7 text-content-tertiary" />}
      title={t("gitops.noGitopsControllersConnected")}
      description={t("gitops.installArgoCdOr")}
      action={onRefresh ? { label: t("gitops.lookAgain"), onClick: onRefresh } : undefined}
    >
      <p className="mt-3 flex flex-wrap justify-center gap-x-4 gap-y-1 text-sm">
        <a href="https://argo-cd.readthedocs.io/en/stable/getting_started/" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-accent underline underline-offset-2">
          {t("gitops.installArgoCd")}
          <ExternalLink className="size-3" aria-hidden />
        </a>
        <a href="https://fluxcd.io/flux/installation/" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-accent underline underline-offset-2">
          {t("gitops.installFluxCd")}
          <ExternalLink className="size-3" aria-hidden />
        </a>
      </p>
    </SharedEmptyState>
  );
}

/** "Argo CD v2.14.2", and the namespace when there is more than one install. */
function providerText(p: GitOpsProviderInfo, several: boolean): string {
  const name = [PROVIDER_NAME[p.kind] ?? p.name, p.version && (p.version.startsWith("v") ? p.version : `v${p.version}`)].filter(Boolean).join(" ");
  return several && p.namespace ? t("gitops.inNamespace", { name, namespace: p.namespace }) : name;
}

/** What a list reads from each installation: its applications (Topology and Clusters come from them) or its sources. */
type Listed = "applications" | "sources";

/** Why an installation's list failed, in one sentence, by the API server's status. */
function failureText(f: GitOpsListFailure, installation: string, listed: Listed): string {
  switch (f.status) {
    case 403:
      if (f.partial) return t(listed === "sources" ? "gitops.failed.refusedSomeSources" : "gitops.failed.refusedSomeApps", { installation });
      return t(listed === "sources" ? "gitops.failed.refusedSources" : "gitops.failed.refusedApps", { installation });
    case 401: return t("gitops.failed.unauthorized", { installation });
    case 504: return t("gitops.failed.timeout", { installation });
    case 502: return t("gitops.failed.unreachable", { installation });
    default: return t("gitops.failed.other", { installation });
  }
}

/** The API server's own words are worth showing for a refusal or an unknown failure; the others say all there is. */
const showsMessage = (f: GitOpsListFailure) => !!f.message && f.status !== 401 && f.status !== 502 && f.status !== 504;

/**
 * The installations a list couldn't read, one line each: above what the
 * others listed, or in the list's place when none listed (all).
 */
function ListFailures({ failed, providers, listed, heading, all, onRetry }: {
  failed: readonly GitOpsListFailure[];
  providers: readonly GitOpsProviderInfo[];
  listed: Listed;
  heading: string;
  all: boolean;
  onRetry: () => void;
}) {
  const several = providers.length > 1;
  const installation = (f: GitOpsListFailure) => {
    const p = providers.find((x) => x.instanceId === f.instanceId);
    return p ? providerText(p, several) : f.instanceId;
  };
  return (
    <InlineError
      tone={all ? "error" : "warning"}
      message={heading}
      onRetry={onRetry}
      detail={(
        <ul className="space-y-1">
          {failed.map((f) => (
            <li key={f.instanceId}>
              {failureText(f, installation(f), listed)}
              {showsMessage(f) && <span className="block break-words font-mono text-xs text-content-tertiary">{f.message}</span>}
            </li>
          ))}
        </ul>
      )}
    />
  );
}

/** A Select that filters by one value, shown when there is more than one to pick. */
function FilterSelect({ value, onChange, label, all, values }: {
  value: string;
  onChange: (v: string) => void;
  label: string;
  all: string;
  values: { value: string; label: string }[];
}) {
  if (values.length < 2 && !value) return null;
  return (
    <Select
      value={value}
      onChange={onChange}
      aria-label={label}
      className="h-8 py-0 pl-2 pr-7 text-xs"
      options={[{ value: "", label: all }, ...values]}
    />
  );
}

export default function GitOpsPage() {
  const providersQuery = useGitOpsProviders();
  const providers = useMemo(() => providersQuery.data ?? [], [providersQuery.data]);
  const hasProviders = providers.length > 0;
  const appsQuery = useGitOpsApplications({ enabled: hasProviders });
  const refreshMutation = useGitOpsRefresh();

  const [view, setView] = useTabSearchParam<View>("view", "applications", VIEWS);
  const [sync] = useSearchParam("sync");
  const [health] = useSearchParam("health");
  // In the address, so Back to the list keeps it; each table has its own.
  const { draft: filter, setDraft: setFilter } = useDraftSearchParam("q");
  const [instance, setInstance] = useSearchParam("instance");
  const [cluster, setCluster] = useSearchParam("cluster");
  const [org, setOrg] = useSearchParam("repo");
  const [provider, setProvider] = useSearchParam("provider");
  const update = useUpdateSearchParams();

  const apps = useMemo(() => appsQuery.data?.items ?? [], [appsQuery.data]);
  // The installations it couldn't list: beside the others' applications, or all of them.
  const appsFailed = appsQuery.data?.failed ?? failedIn(appsQuery.error);
  const noAppsListed = !appsQuery.data && appsFailed.length > 0;
  const shown = useMemo(() => apps.filter((a) =>
    (!sync || a.syncStatus === sync)
    && (!health || a.healthStatus === health)
    && (!instance || a.instanceId === instance)
    && (!cluster || clusterOf(a) === cluster)
    && (!org || a.repoOrg === org)
    && (!provider || a.provider === provider),
  ), [apps, sync, health, instance, cluster, org, provider]);

  const clusters = useMemo(() => [...new Set(apps.map(clusterOf))].sort(), [apps]);
  const orgs = useMemo(() => [...new Set(apps.flatMap((a) => (a.repoOrg ? [a.repoOrg] : [])))].sort(), [apps]);
  const kinds = useMemo(() => [...new Set(providers.map((p) => p.kind))], [providers]);
  const several = providers.length > 1;

  // A count filters the applications, from whichever view it's clicked in.
  const toggleCount = useCallback((param: "sync" | "health", value: string, on: boolean) => {
    update((p) => {
      if (on) p.delete(param); else p.set(param, value);
      p.delete("view");
    }, { replace: true });
  }, [update]);

  const refresh = useCallback(() => {
    refreshMutation.mutate(undefined, {
      onSuccess: () => kubeToast.success(t("gitops.gitopsProvidersRefreshed")),
      onError: (err) => kubeToast.apiError(t("gitops.refreshFailed"), err),
    });
  }, [refreshMutation]);

  const columns = useMemo<TableColumn<GitOpsApplication>[]>(() => {
    const cols: TableColumn<GitOpsApplication>[] = [
      {
        key: "application", width: "minmax(14rem, 2fr)", label: t("gitops.application"),
        sortValue: (a) => a.name,
        searchValue: (a) => [a.name, a.namespace, a.destNamespace, a.project, a.managedBy].filter(Boolean).join(" "),
        render: (a) => {
          const href = isLocal(a) && a.destNamespace ? appHref({ namespace: a.destNamespace, name: a.name, source: { kind: a.provider, name: a.name } }) : undefined;
          const tone = healthTone(a.healthStatus);
          return (
            <div className="min-w-0">
              <span className="flex min-w-0 items-center gap-2">
                {href
                  ? <Link to={href} onClick={(e) => e.stopPropagation()} className="truncate font-mono text-content hover:text-accent hover:underline" title={t("gitops.openApp", { name: a.name })}>{a.name}</Link>
                  : <span className="truncate font-mono text-content" title={a.name}>{a.name}</span>}
                {a.destNamespace && <span className="kg-badge hidden shrink-0 bg-surface-inset font-mono sm:inline-flex text-xs text-content-tertiary" title={t("gitops.deploysTo", { namespace: a.destNamespace })}>{a.destNamespace}</span>}
                {(a.childCount ?? 0) > 0 && <span className="kg-badge shrink-0 bg-surface-inset text-xs text-content-tertiary">{t("gitops.childApps", { count: a.childCount ?? 0 })}</span>}
              </span>
              {a.message && (tone === "error" || tone === "warn") && (
                <span className={cn("block truncate text-xs", TONE_TEXT[tone])} title={a.message}>{a.message}</span>
              )}
              {a.managedBy && <span className="block truncate text-xs text-content-tertiary">{t("gitops.managedBy", { managedBy: a.managedBy })}</span>}
            </div>
          );
        },
      },
      {
        key: "sync", width: "7.5rem", mobile: true, wrap: true, label: t("gitops.sync"),
        sortValue: (a) => a.syncStatus,
        searchValue: (a) => `${a.syncStatus} ${syncStatusLabel(a.syncStatus)}`,
        render: (a) => <StatusText tone={syncTone(a.syncStatus)} label={syncStatusLabel(a.syncStatus)} wrap />,
      },
      {
        key: "health", width: "7.5rem", mobile: true, wrap: true, label: t("gitops.health"),
        sortValue: (a) => a.healthStatus,
        searchValue: (a) => `${a.healthStatus} ${healthStatusLabel(a.healthStatus)}`,
        render: (a) => <StatusText tone={healthTone(a.healthStatus)} label={healthStatusLabel(a.healthStatus)} wrap />,
      },
    ];
    if (clusters.length > 1) {
      cols.push({ key: "cluster", width: "minmax(8rem, 1fr)", label: t("gitops.cluster"), render: (a) => <span className="text-xs text-content-secondary">{clusterOf(a)}</span> });
    }
    if (several) {
      cols.push({ key: "instance", width: "minmax(8rem, 1fr)", label: t("gitops.instance"), render: (a) => <span className="font-mono text-xs text-content-secondary">{a.instanceId}</span> });
    }
    if (kinds.length > 1) {
      cols.push({ key: "provider", width: "6rem", label: t("gitops.provider"), render: (a) => <span className="text-xs text-content-secondary">{PROVIDER_NAME[a.provider]}</span> });
    }
    cols.push(
      {
        key: "source", width: "minmax(12rem, 2fr)", label: t("gitops.source"),
        searchValue: (a) => sourcesOf(a).flatMap((s) => [s.repoURL, s.path, s.chart, s.targetRef]).filter(Boolean).join(" "),
        render: (a) => {
          const source = a.chart || shortRepo(a.repoURL) || "-";
          const more = (a.sources?.length ?? 0) - 1;
          const title = sourcesOf(a).map((s) => [s.chart || s.repoURL, s.path, s.targetRef].filter(Boolean).join(" · ")).join("\n");
          return (
            <span className="block truncate text-xs text-content-secondary" title={title}>
              <span className="font-mono">{source}</span>
              {a.path && <span className="text-content-tertiary">{` · ${a.path}`}</span>}
              {more > 0 && <span className="text-content-tertiary">{` · ${t("gitops.moreSources", { count: more })}`}</span>}
            </span>
          );
        },
      },
      {
        key: "revision", width: "6rem", label: t("gitops.revision"),
        render: (a) => <span className="font-mono text-xs text-content-secondary" title={a.revision}>{a.revision ? shortRevision(a.revision) : "-"}</span>,
      },
      {
        key: "lastSync", width: "6.5rem", numeric: true, label: t("gitops.lastSync"),
        sortValue: (a) => a.lastSyncedAt || "",
        render: (a) => <span className="text-xs text-content-tertiary">{timeAgo(a.lastSyncedAt)}</span>,
      },
    );
    return cols;
  }, [clusters.length, several, kinds.length]);

  if (providersQuery.isError && !providersQuery.data) {
    return <QueryError error={providersQuery.error} onRetry={() => void providersQuery.refetch()} headings={{ failed: t("gitops.errorLoadProviders") }} />;
  }
  if (providersQuery.isLoading) {
    return (
      <div className="space-y-3" aria-busy>
        <div className="h-5 w-72 kg-skeleton" />
        <ListSkeleton />
      </div>
    );
  }
  if (!hasProviders) return <GitOpsEmptyState onRefresh={refresh} />;

  const filters = (
    <>
      <FilterSelect value={instance} onChange={setInstance} label={t("gitops.instance")} all={t("gitops.allInstances")}
        values={providers.map((p) => ({ value: p.instanceId, label: providerText(p, true) }))} />
      <FilterSelect value={cluster} onChange={setCluster} label={t("gitops.cluster")} all={t("gitops.allClusters")}
        values={clusters.map((c) => ({ value: c, label: c }))} />
      <FilterSelect value={org} onChange={setOrg} label={t("gitops.org")} all={t("gitops.allOrgs")}
        values={orgs.map((o) => ({ value: o, label: o }))} />
      <FilterSelect value={provider} onChange={setProvider} label={t("gitops.provider")} all={t("gitops.allProviders")}
        values={kinds.map((k) => ({ value: k, label: PROVIDER_NAME[k] }))} />
    </>
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 animate-fade-in">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="text-sm text-content-secondary">
          {providers.map((p, i) => (
            <span key={p.instanceId || p.kind}>
              {i > 0 && ", "}
              {providerText(p, several)}
              {!p.healthy && <span className="text-status-error">{` (${t("gitops.notHealthy")})`}</span>}
            </span>
          ))}
          {appsQuery.data && ` · ${t("gitops.applicationCount", { count: apps.length })}`}
        </p>
        {COUNTS.map((c) => {
          const count = apps.filter((a) => (c.param === "sync" ? a.syncStatus : a.healthStatus) === c.value).length;
          const on = (c.param === "sync" ? sync : health) === c.value;
          if (count === 0 && !on) return null;
          return (
            <button
              key={c.value}
              type="button"
              aria-pressed={on}
              onClick={() => toggleCount(c.param, c.value, on)}
              className={cn("inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs", on ? TOGGLE[c.tone].on : TOGGLE[c.tone].off)}
            >
              <span aria-hidden className={cn("size-1.5 rounded-full", TONE_DOT[c.tone])} />
              {t(c.key, { count })}
            </button>
          );
        })}
        <div className="ml-auto flex items-center gap-2">
          <ViewSwitch
            label={t("gitops.views")}
            value={view}
            onChange={setView}
            options={VIEWS.map((v) => ({ value: v, label: t(`gitops.view.${v}`) }))}
          />
          <Button size="sm" variant="ghost" onClick={refresh} disabled={refreshMutation.isPending}
            aria-label={t("gitops.refresh")} title={t("gitops.refresh")}
            iconLeft={<RefreshCw className={cn("size-3.5", refreshMutation.isPending && "animate-spin")} />}>
            <span className="hidden sm:inline">{t("gitops.refresh")}</span>
          </Button>
        </div>
      </div>

      {view === "applications" && appsFailed.length > 0 && (
        <ListFailures
          failed={appsFailed}
          providers={providers}
          listed="applications"
          all={noAppsListed}
          heading={t(noAppsListed ? "gitops.failed.allApps" : "gitops.failed.someApps")}
          onRetry={() => void appsQuery.refetch()}
        />
      )}
      {view === "applications" && !noAppsListed && (
        <DataTable<GitOpsApplication>
          tableId="gitops-apps"
          columns={columns}
          data={shown}
          filterKey={[sync, health, instance, cluster, org, provider].join("\n")}
          isLoading={appsQuery.isLoading}
          error={appsQuery.data ? undefined : appsQuery.error}
          onRetry={() => void appsQuery.refetch()}
          rowKey={(a) => `${a.instanceId}/${a.rawKind}/${a.namespace}/${a.name}`}
          rowTone={(a) => {
            const tone = healthTone(a.healthStatus);
            return tone === "error" ? "error" : a.syncStatus === "OutOfSync" ? "warn" : undefined;
          }}
          toolbar={filters}
          renderExpandedRow={(a) => <AppDetail app={a} />}
          emptyMessage={shown.length < apps.length ? t("gitops.noApplicationsMatchYour") : appsFailed.length > 0 ? t("gitops.failed.noAppsListed") : t("gitops.noGitopsApplicationsFound")}
          filterPlaceholder={t("gitops.filter")}
          filter={filter}
          onFilterChange={setFilter}
          exportName="gitops-applications"
        />
      )}
      {view === "clusters" && <ClustersView providers={providers} />}
      {view === "topology" && <TopologyView providers={providers} />}
      {view === "sources" && <SourcesView providers={providers} />}
    </div>
  );
}

const ClustersView = memo(function ClustersView({ providers }: { providers: readonly GitOpsProviderInfo[] }) {
  const query = useGitOpsManagedClusters();
  const data = useMemo(() => query.data?.items ?? [], [query.data]);
  const failed = query.data?.failed ?? failedIn(query.error);
  const none = !query.data && failed.length > 0;
  const several = providers.length > 1;
  const { draft: filter, setDraft: setFilter } = useListFilterParam("q-clusters");
  const href = (c: GitOpsManagedCluster) => `/apps?tab=gitops&cluster=${encodeURIComponent(c.name)}`;
  const count = (n: number, tone: Tone) => (n > 0 ? <span className={cn("tabular-nums", TONE_TEXT[tone])}>{n}</span> : <span className="text-content-tertiary">0</span>);
  const columns = useMemo<TableColumn<GitOpsManagedCluster>[]>(() => [
    {
      key: "name", width: "minmax(12rem, 2fr)", label: t("gitops.cluster"),
      sortValue: (c) => c.name,
      render: (c) => (
        <span className="flex min-w-0 items-center gap-2">
          <Link to={href(c)} className="truncate font-mono text-content hover:text-accent hover:underline" title={t("gitops.clusterApps", { name: c.name })}>{c.name}</Link>
          {c.isLocal && <span className="kg-badge shrink-0 bg-surface-inset text-xs text-content-tertiary">{t("gitops.local")}</span>}
        </span>
      ),
    },
    { key: "apps", width: "7rem", mobile: true, numeric: true, label: t("gitops.view.applications"), sortValue: (c) => c.appCount, render: (c) => <span className="tabular-nums text-content">{c.appCount}</span> },
    { key: "healthy", width: "6rem", numeric: true, label: t("gitops.healthy"), sortValue: (c) => c.healthy, render: (c) => count(c.healthy, "ok") },
    { key: "degraded", width: "6rem", numeric: true, label: t("gitops.degraded"), sortValue: (c) => c.degraded, render: (c) => count(c.degraded, "error") },
    { key: "outOfSync", width: "7rem", numeric: true, label: t("gitops.outOfSync"), sortValue: (c) => c.outOfSync, render: (c) => count(c.outOfSync, "warn") },
    ...(several ? [{ key: "instance", width: "minmax(8rem, 1fr)", label: t("gitops.instance"), render: (c: GitOpsManagedCluster) => <span className="font-mono text-xs text-content-secondary">{c.instanceId}</span> }] : []),
    { key: "server", width: "minmax(14rem, 2fr)", label: t("gitops.server"), render: (c) => <span className="truncate font-mono text-xs text-content-secondary" title={c.server}>{c.server || "-"}</span> },
  ], [several]);
  return (
    <>
      {failed.length > 0 && (
        <ListFailures
          failed={failed}
          providers={providers}
          listed="applications"
          all={none}
          heading={t(none ? "gitops.failed.allClusters" : "gitops.failed.someClusters")}
          onRetry={() => void query.refetch()}
        />
      )}
      {!none && (
        <DataTable<GitOpsManagedCluster>
          tableId="gitops-clusters"
          columns={columns}
          data={data}
          isLoading={query.isLoading}
          error={query.data ? undefined : query.error}
          onRetry={() => void query.refetch()}
          rowKey={(c) => `${c.instanceId}/${c.name}`}
          rowHref={href}
          rowTone={(c) => (c.degraded > 0 ? "error" : c.outOfSync > 0 ? "warn" : undefined)}
          emptyMessage={failed.length > 0 ? t("gitops.failed.noClustersListed") : t("gitops.noManagedClustersDiscovered")}
          filterPlaceholder={t("gitops.filterClusters")}
          filter={filter}
          onFilterChange={setFilter}
          exportName="gitops-clusters"
        />
      )}
    </>
  );
});

const SourcesView = memo(function SourcesView({ providers }: { providers: readonly GitOpsProviderInfo[] }) {
  const query = useGitOpsSources();
  const data = useMemo(() => query.data?.items ?? [], [query.data]);
  const failed = query.data?.failed ?? failedIn(query.error);
  const none = !query.data && failed.length > 0;
  const several = providers.length > 1;
  const { draft: filter, setDraft: setFilter } = useListFilterParam("q-sources");
  const mixed = new Set(data.map((s) => s.provider)).size > 1;
  const columns = useMemo<TableColumn<GitOpsSource>[]>(() => [
    {
      key: "name", width: "minmax(10rem, 1.2fr)", label: t("gitops.sourceName"),
      sortValue: (s) => s.name,
      render: (s) => (
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-content">{s.name}</span>
          <span className="kg-badge shrink-0 bg-surface-inset font-mono text-xs text-content-tertiary">{s.namespace}</span>
        </span>
      ),
    },
    { key: "kind", width: "8rem", label: t("gitops.kind"), render: (s) => <span className="text-xs text-content-secondary">{s.kind}</span> },
    {
      key: "url", width: "minmax(14rem, 2.5fr)", label: t("gitops.url"),
      render: (s) => (/^https?:\/\//.test(s.url)
        ? <a href={s.url} target="_blank" rel="noopener noreferrer" className="block truncate font-mono text-xs text-content-secondary hover:text-accent hover:underline" title={s.url}>{shortRepo(s.url)}</a>
        : <span className="block truncate font-mono text-xs text-content-secondary" title={s.url}>{s.url}</span>),
      sortValue: (s) => s.url,
    },
    {
      key: "ready", width: "7rem", mobile: true, label: t("gitops.state"),
      sortValue: (s) => (s.ready ? 1 : 0),
      render: (s) => (
        <span title={s.message}>
          <StatusText tone={s.ready ? "ok" : "error"} label={s.ready ? t("gitops.ready") : t("gitops.notReady")} />
        </span>
      ),
    },
    ...(several ? [{ key: "instance", width: "minmax(8rem, 1fr)", label: t("gitops.instance"), render: (s: GitOpsSource) => <span className="font-mono text-xs text-content-secondary">{s.instanceId}</span> }] : []),
    ...(mixed ? [{ key: "provider", width: "6rem", label: t("gitops.provider"), render: (s: GitOpsSource) => <span className="text-xs text-content-secondary">{PROVIDER_NAME[s.provider]}</span> }] : []),
    { key: "fetched", width: "7rem", numeric: true, label: t("gitops.lastFetch"), sortValue: (s) => s.lastFetch ?? "", render: (s) => <span className="text-xs text-content-tertiary">{timeAgo(s.lastFetch)}</span> },
  ], [several, mixed]);
  return (
    <>
      {failed.length > 0 && (
        <ListFailures
          failed={failed}
          providers={providers}
          listed="sources"
          all={none}
          heading={t(none ? "gitops.failed.allSources" : "gitops.failed.someSources")}
          onRetry={() => void query.refetch()}
        />
      )}
      {!none && (
        <DataTable<GitOpsSource>
          tableId="gitops-sources"
          columns={columns}
          data={data}
          isLoading={query.isLoading}
          error={query.data ? undefined : query.error}
          onRetry={() => void query.refetch()}
          rowKey={(s) => `${s.instanceId}/${s.namespace}/${s.name}/${s.url}`}
          rowTone={(s) => (s.ready ? undefined : "error")}
          emptyMessage={failed.length > 0 ? t("gitops.failed.noSourcesListed") : t("gitops.noSourcesConfigured")}
          filterPlaceholder={t("gitops.filterSources")}
          filter={filter}
          onFilterChange={setFilter}
          exportName="gitops-sources"
        />
      )}
    </>
  );
});

type TreeNode = GitOpsTopologyNode & { children: TreeNode[] };

const TopologyView = memo(function TopologyView({ providers }: { providers: readonly GitOpsProviderInfo[] }) {
  const query = useGitOpsTopology();
  const nodes = query.data?.items;
  const roots = useMemo(() => {
    const byId = new Map<string, TreeNode>();
    for (const n of nodes ?? []) byId.set(n.id, { ...n, children: [] });
    const list: TreeNode[] = [];
    for (const n of byId.values()) {
      const parent = n.parentId ? byId.get(n.parentId) : undefined;
      if (parent) parent.children.push(n);
      else list.push(n);
    }
    return list;
  }, [nodes]);

  if (query.isLoading) return <ListSkeleton />;
  // The controllers come whatever their lists answered, so no answer is the request failing, not no Argo CD.
  if (!query.data) return <QueryError error={query.error} onRetry={() => void query.refetch()} headings={{ failed: t("gitops.failed.loadTopology") }} />;
  const { failed } = query.data;
  // None listed: every installation failed, and none of them in part only.
  const none = providers.length > 0 && providers.every((p) => failed.some((f) => f.instanceId === p.instanceId && !f.partial));
  return (
    <>
      {failed.length > 0 && (
        <ListFailures
          failed={failed}
          providers={providers}
          listed="applications"
          all={none}
          heading={t(none ? "gitops.failed.allTopology" : "gitops.failed.someTopology")}
          onRetry={() => void query.refetch()}
        />
      )}
      {roots.length === 0
        ? <p className="py-6 text-center text-sm text-content-tertiary">{t("gitops.noTopologyDataAvailable")}</p>
        : (
          <ul className="rounded-lg border border-border bg-surface py-1 text-[0.8125rem]">
            {roots.map((root) => <TopologyRow key={root.id} node={root} depth={0} />)}
          </ul>
        )}
    </>
  );
});

function TopologyRow({ node, depth }: { node: TreeNode; depth: number }) {
  const [open, setOpen] = useState(depth < 1);
  const hasChildren = node.children.length > 0;
  return (
    <li>
      <div className="flex min-h-8 items-center gap-2 pr-3" style={{ paddingLeft: `${depth * 1.25 + 0.5}rem` }}>
        {hasChildren ? (
          <button
            type="button"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            aria-label={open ? t("gitops.collapse", { name: node.label }) : t("gitops.expand", { name: node.label })}
            className="rounded p-0.5 text-content-tertiary hover:bg-surface-inset hover:text-content"
          >
            <ChevronRight className={cn("size-4 transition-transform", open && "rotate-90")} aria-hidden />
          </button>
        ) : <span className="w-5" aria-hidden />}
        <span className="w-16 shrink-0 text-xs text-content-tertiary">{t(`gitops.nodeKind.${node.kind}`)}</span>
        <span className={cn("truncate", node.kind === "app" ? "font-mono text-content" : "font-medium text-content")}>{node.label}</span>
        {node.health && <StatusText tone={healthTone(node.health)} label={healthStatusLabel(node.health as GitOpsHealthStatus)} />}
        {node.appCount != null && node.appCount > 0 && (
          <span className="ml-auto shrink-0 text-xs text-content-tertiary">{t("gitops.applicationCount", { count: node.appCount })}</span>
        )}
      </div>
      {open && hasChildren && (
        <ul>
          {node.children.map((child) => <TopologyRow key={child.id} node={child} depth={depth + 1} />)}
        </ul>
      )}
    </li>
  );
}
