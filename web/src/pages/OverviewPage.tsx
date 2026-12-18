// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The home page: what needs attention in this cluster, worst first, with
 * what it means and where to look; how the other clusters are doing; and
 * what changed lately. When lists show other clusters too (the cluster
 * switcher's Show in lists), their problems are in the same list, each
 * with its cluster.
 */
import { ArrowRight, CheckCircle2, EyeOff, Loader2, RotateCw } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";

import { ClusterTag } from "@/components/cluster/ClusterTag";
import { PinnedNamespaces, RecentlyOpened, RollingOut, WorthALook } from "@/components/dashboard/OverviewExtras";
import { ClusterFacts, LastDeploys, OtherClusters, Panel, PanelSkeleton, RecentChanges } from "@/components/dashboard/OverviewPanels";
import { ListErrorPanel, StaleNotice } from "@/components/data-list/states";
import { AlertItem, lastRunTarget, ProblemItem, problemKey, problemsToExplain, useProblemHref } from "@/components/problems/ProblemItem";
import { clusterErrorText } from "@/components/resource-list/ClusterParts";
import { Button } from "@/components/ui";
import { useProfile } from "@/contexts/CapabilityProfileContext";
import { useClusterName } from "@/hooks/cluster/useClusterName";
import { usePageShowsData } from "@/hooks/cluster/useHealthCheck";
import { useKnownContext } from "@/hooks/cluster/useKnownContext";
import { useNamespacesChanges } from "@/hooks/cluster/useNamespacesData";
import { useProblemInbox } from "@/hooks/cluster/useProblemInbox";
import { answeredDown, mergeProblems, type ProblemRow, useClustersProblems, useOtherClustersProblems, useProblems, withAlerts } from "@/hooks/cluster/useProblems";
import { useAllowedNamespaces, useClusterInfo, useContexts } from "@/hooks/kube-query/resource-hooks";
import { useChanges } from "@/hooks/observability/useChanges";
import { sentenceGap, t } from "@/i18n";
import { joinWords, kindsText } from "@/lib/kinds-text";
import { useListClusters } from "@/lib/list-clusters";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

const SHOWN_PROBLEMS = 10;
/** Enough changes to find the last few deploys among config edits and scaling. */
const CHANGES = 50;
/** Rows that fetch their last run's log line, so the page doesn't ask for dozens of logs at once. */
const ROWS_WITH_LOGS = 5;

/** A problem row's key: one row per object and cluster. */
const rowKey = (p: ProblemRow) => `${p.cluster ?? ""}/${problemKey(p)}`;

/** Kinds a user may be kept from listing that are not in a namespace. */
const CLUSTER_KINDS = new Set(["nodes", "namespaces"]);
/** Namespaces offered as one-click scopes when a check is forbidden. */
const SCOPES = 6;
const NO_NAMESPACES: string[] = [];

export const OverviewPage = memo(function OverviewPage() {
  const currentContext = useKnownContext();
  // The name the cluster chip shows: the one given to it, else the context's.
  const title = useClusterName(currentContext ?? "");
  const namespace = useAppStore((s) => s.currentNamespace);
  const profile = useProfile();
  const clusterWide = !profile.loading && (profile.scope === "cluster-admin" || profile.scope === "cluster-read");
  const { data: info } = useClusterInfo();
  const problemsQuery = useProblems(namespace);
  const { data: problemsData, error: problemsError } = problemsQuery;
  // On a slow API server the problems show while the first connection check is on its way.
  usePageShowsData(problemsData !== undefined);
  // On every namespace with allowed namespaces set, the changes of those, each asked on its own, as the Timeline shows them.
  const allowed = useAllowedNamespaces();
  const changesIn = !namespace || namespace === "all" ? allowed : NO_NAMESPACES;
  const changes = useChanges({ namespace, limit: CHANGES }, { enabled: changesIn.length === 0 });
  const allowedChanges = useNamespacesChanges(changesIn, CHANGES);
  const across = useMemo(() => (changesIn.length ? { changes: allowedChanges, several: changesIn.length > 1 } : undefined), [changesIn.length, allowedChanges]);
  // The other clusters lists show; their problems join this cluster's.
  const { others: listClusters } = useListClusters();
  const otherProblems = useOtherClustersProblems(listClusters, namespace);
  // Every cluster's check (the one Other clusters shows) knows sooner than a problems call that a cluster doesn't answer.
  const { data: clusterChecks } = useClustersProblems(listClusters.length > 0);
  const href = useProblemHref();
  const [showAll, setShowAll] = useState(false);

  const own = useMemo(() => problemsData?.data ?? [], [problemsData]);
  const problems = useMemo(() => (listClusters.length
    ? mergeProblems([own.map((p) => ({ ...p, cluster: currentContext })), ...otherProblems.map((o) => o.data?.data ?? [])])
    : own), [own, listClusters.length, otherProblems, currentContext]);
  const alerts = useMemo(() => problemsData?.alerts ?? [], [problemsData]);
  // What the Overview shows counts as seen, so the bell shows only what started after; the bell is this cluster's.
  const { markSeen } = useProblemInbox();
  useEffect(() => { if (problemsData) markSeen(own, alerts); }, [problemsData, own, alerts, markSeen]);
  const total = problems.length + alerts.length;
  const errors = problems.filter((p) => p.summary.tone === "error").length + alerts.filter((a) => a.tone === "error").length;

  // Before the first answer the page doesn't know, and says nothing is wrong only after it asked.
  const checking = !problemsData && !problemsError;
  const failed = !!problemsError && !problemsData;
  const unavailable = problemsData?.unavailable ?? [];
  // Lists that got no answer while the others did: not a permission, and asking again may find their problems.
  const unanswered = useMemo(() => [...new Set([...(problemsData?.unanswered ?? []), ...otherProblems.flatMap((o) => o.data?.unanswered ?? [])])], [problemsData, otherProblems]);
  // Allowed namespaces whose problems didn't come.
  const notChecked = problemsData?.notChecked ?? [];
  const rateLimited = !!problemsData?.notCheckedRateLimited;
  // What wasn't checked: kinds the user may not list, here or in the other
  // clusters, and clusters whose problems haven't come or didn't come.
  const down = (cluster: string) => !!clusterChecks?.some((x) => x.context === cluster && answeredDown(x));
  const othersFailed = otherProblems.filter((o) => !o.data && (o.error || down(o.cluster)));
  const othersPending = otherProblems.filter((o) => !o.data && !o.error && !down(o.cluster)).length;
  const unchecked = [...new Set([...unavailable, ...otherProblems.flatMap((o) => o.data?.unavailable ?? [])])];
  const complete = unchecked.length === 0 && unanswered.length === 0 && notChecked.length === 0 && othersPending === 0 && othersFailed.length === 0;
  const checkedClusters = 1 + otherProblems.filter((o) => o.data).length;
  const healthy = !!problemsData && total === 0 && complete;
  // Alerts that name no object sort with the objects' problems: errors first, then the newest.
  const rows = useMemo(() => withAlerts(problems, alerts), [problems, alerts]);
  const shown = showAll ? rows : rows.slice(0, SHOWN_PROBLEMS);
  const withLogs = new Set(problems.filter((p) => lastRunTarget(p)).slice(0, ROWS_WITH_LOGS).map(rowKey));
  const explained = problemsToExplain(shown.flatMap((r) => (r.problem ? [r.problem] : [])), rowKey);
  const scope = namespace && namespace !== "all" ? namespace : undefined;
  const retry = () => void problemsQuery.refetch();
  // Allowed namespaces that didn't answer leave their problems out: the headline says of how many it counts.
  const someNamespaces = !scope && notChecked.length > 0 && allowed.length > notChecked.length;
  const headline = total
    ? listClusters.length && checkedClusters > 1
      ? t("overview.headlineClusters", { count: total, clusters: checkedClusters })
      : someNamespaces
        ? t("overview.headlineSomeNamespaces", { count: total, checked: allowed.length - notChecked.length, namespaces: allowed.length })
        : t(scope ? "overview.headlineIn" : "overview.headline", { count: total, namespace: scope })
    : unchecked.length
      ? t("overview.cantCheckHeadline", { kinds: kindsText(unchecked) })
      : unanswered.length
        ? t("overview.unansweredHeadline", { kinds: kindsText(unanswered) })
        : notChecked.length
        ? t(rateLimited ? "overview.namespacesRateLimited" : "overview.namespacesNotChecked", { namespaces: joinWords(notChecked) })
        : othersFailed.length
          ? t("overview.clustersFailedHeadline", { count: othersFailed.length, clusters: listClusters.length + 1 })
          : othersPending
            ? t("overview.clustersPendingHeadline", { count: othersPending })
            : t(scope ? "overview.allGoodIn" : "overview.allGoodHeadline", { namespace: scope });

  return (
    <div className="mx-auto max-w-[1400px] space-y-4">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        {currentContext ? (
          <>
            <h1 className="text-lg font-semibold text-content">{title.name}</h1>
            {title.renamed && <span className="font-mono text-xs text-content-tertiary">{currentContext}</span>}
          </>
        ) : (
          <h1 className="flex items-center"><span className="sr-only">{t("overview.loadingCluster")}</span><span aria-hidden className="kg-skeleton inline-block h-5 w-40" /></h1>
        )}
        {info?.version && <span className="text-sm text-content-tertiary">{info.providerDisplayName ?? info.provider} {info.version}</span>}
        {checking ? (
          <span aria-hidden className="kg-skeleton inline-block h-3.5 w-44 self-center" />
        ) : (
          <span role="status" className={cn("text-sm", failed ? "text-content-secondary" : errors ? "text-status-error" : total ? "text-status-warning" : "text-content-secondary")}>
            {failed ? t("overview.couldNotCheck") : headline}
          </span>
        )}
      </header>

      {currentContext && <OtherClusters current={currentContext} />}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 space-y-4">
          <Panel id="needs-attention" title={<>{t("overview.needsAttention")}{total > 0 && <span className="font-normal text-content-tertiary">{total}</span>}</>}>
            {listClusters.length > 0 && currentContext && (
              // Each cluster the list covers, and those whose problems didn't come.
              <ul aria-label={t("overview.clustersCovered")} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-border px-4 py-2 text-xs">
                {[{ cluster: currentContext, isLoading: checking, error: null as Error | null, unavailable }, ...otherProblems.map((o) => ({ ...o, unavailable: o.data?.unavailable ?? [] }))].map((c) => {
                  const noAnswer = c.isLoading && down(c.cluster);
                  return (
                    <li key={c.cluster} className="inline-flex min-w-0 items-center gap-1.5">
                      <ClusterTag name={c.cluster} className="max-w-[14rem] text-content-secondary" />
                      {c.error
                        ? <span className="text-status-error" title={c.error.message}>{clusterErrorText(c.error)}</span>
                        : noAnswer
                          ? <span className="text-status-error">{t("plainError.clusterNoAnswer")}</span>
                          : c.isLoading
                            ? <span className="text-content-tertiary">{t("resourceList.clusters.loading")}</span>
                            : c.cluster !== currentContext && c.unavailable.length > 0 && (
                              <span className="text-status-warning" title={c.unavailable.join(", ")}>{t("overview.clusterCantList", { kinds: kindsText(c.unavailable, 1) })}</span>
                            )}
                    </li>
                  );
                })}
              </ul>
            )}
            {checking ? (
              <PanelSkeleton className="h-10" />
            ) : failed ? (
              <ListErrorPanel compact title={t("overview.couldNotCheck")} error={{ error: problemsError, onRetry: retry }} />
            ) : (
              <>
                {problemsError ? <StaleNotice title={t("overview.couldNotRefresh")} error={{ error: problemsError, onRetry: retry, updatedAt: problemsQuery.dataUpdatedAt }} /> : null}
                {total === 0 && !complete ? (
                  <NotChecked
                    unavailable={unavailable}
                    unchecked={unchecked}
                    unanswered={unanswered}
                    notChecked={notChecked}
                    rateLimited={rateLimited}
                    scope={scope}
                    pending={othersPending}
                    failed={othersFailed.length}
                    clusters={listClusters.length + 1}
                    checkedClusters={checkedClusters}
                    onRetry={() => {
                      if (notChecked.length || problemsData?.unanswered?.length) retry();
                      othersFailed.forEach((o) => o.refetch?.());
                      otherProblems.filter((o) => o.data?.unanswered?.length).forEach((o) => o.refetch?.());
                    }}
                  />
                ) : total === 0 ? (
                  <div className="flex items-center gap-3 px-4 py-5">
                    <CheckCircle2 className="size-5 text-status-success" aria-hidden />
                    <div>
                      <p className="text-sm font-medium text-content">{t("overview.nothingNeedsAttention")}</p>
                      {/* Nodes are checked for the whole cluster only. */}
                      <p className="text-xs text-content-tertiary">{scope ? t("overview.healthyDetailIn", { namespace: scope }) : t("overview.healthyDetail")}</p>
                    </div>
                  </div>
                ) : (
                  <>
                    <ul className="divide-y divide-border/70">
                      {shown.map(({ problem: p, alert: a }) => (p
                        ? <ProblemItem key={rowKey(p)} p={p} href={href} showLog={withLogs.has(rowKey(p))} explain={explained.has(rowKey(p))} />
                        : <AlertItem key={`alert/${a.name}/${a.namespace ?? ""}/${JSON.stringify(a.labels)}`} alert={a} />))}
                    </ul>
                    {rows.length > shown.length && (
                      <button type="button" onClick={() => setShowAll(true)} className="w-full border-t border-border px-4 py-2 text-left text-xs text-content-link hover:bg-surface-hover">
                        {t("overview.showMore", { count: total - shown.length })}
                      </button>
                    )}
                  </>
                )}
              </>
            )}
            {unavailable.length > 0 && total > 0 && (
              <p className="border-t border-border px-4 py-2 text-xs text-content-tertiary">{t("overview.cantSee", { kinds: unavailable.join(", ") })}</p>
            )}
            {unanswered.length > 0 && total > 0 && (
              <p className="border-t border-border px-4 py-2 text-xs text-content-tertiary">{t("overview.unanswered", { kinds: unanswered.join(", ") })}</p>
            )}
            {notChecked.length > 0 && total > 0 && (
              <p className="border-t border-border px-4 py-2 text-xs text-content-tertiary">{t(rateLimited ? "overview.namespacesRateLimitedNote" : "overview.namespacesNotCheckedNote", { namespaces: joinWords(notChecked) })}</p>
            )}
          </Panel>
          {healthy && <LastDeploys changes={across ? allowedChanges.changes : changes.data?.changes ?? []} />}
        </div>

        {/* A div, not an aside: the column is the page's own content, and a
            second unnamed complementary landmark beside the sidebar's fails
            axe's landmark-unique. */}
        <div className="order-last space-y-4 lg:order-none lg:row-span-3">
          <PinnedNamespaces />
          <ClusterFacts clusterWide={clusterWide} />
          <RecentChanges changes={{ data: changes.data, error: changes.error, refetch: () => void changes.refetch(), dataUpdatedAt: changes.dataUpdatedAt }} namespace={scope} across={across} />
          <RecentlyOpened />
        </div>

        <div className="min-w-0 space-y-4">
          <RollingOut namespace={namespace} />
          <WorthALook namespace={namespace} clusterWide={clusterWide} />
        </div>
      </div>
    </div>
  );
});

/**
 * In place of "Nothing needs attention" when not everything was checked:
 * what wasn't and why, and the way to a check that works (a namespace the
 * user can read, or trying a cluster again).
 */
function NotChecked({ unavailable, unchecked, unanswered, notChecked, rateLimited, scope, pending, failed, clusters, checkedClusters, onRetry }: {
  /** This cluster's kinds the user may not list. */
  unavailable: readonly string[];
  /** Those and the other clusters'. */
  unchecked: readonly string[];
  /** Kinds whose list got no answer while the others did, in any of the clusters. */
  unanswered: readonly string[];
  /** Allowed namespaces whose problems didn't come. */
  notChecked: readonly string[];
  /** KubeGlass's rate limit is why they didn't. */
  rateLimited: boolean;
  scope?: string;
  pending: number;
  failed: number;
  clusters: number;
  checkedClusters: number;
  onRetry: () => void;
}) {
  // Forbidden in every namespace, or in this one: another namespace may be readable.
  const namespaced = unavailable.some((k) => !CLUSTER_KINDS.has(k));
  let title: string;
  let detail: string;
  if (unchecked.length) {
    title = namespaced
      ? scope ? t("overview.notChecked.inNamespace", { namespace: scope }) : t("overview.notChecked.allNamespaces")
      : t("overview.cantCheckHeadline", { kinds: kindsText(unchecked) });
    const kinds = unchecked.join(", ");
    detail = namespaced
      ? scope ? t("overview.notChecked.forbiddenIn", { kinds, namespace: scope }) : t("overview.notChecked.forbiddenEverywhere", { kinds })
      : t("overview.notChecked.forbidden", { kinds });
    if (unanswered.length) detail += sentenceGap() + t("overview.notChecked.unanswered", { kinds: unanswered.join(", ") });
    // Pods were read, and none of them, nor anything else read, has a problem.
    else if (!unchecked.includes("pods")) detail += sentenceGap() + t("overview.notChecked.restFine");
  } else if (unanswered.length) {
    title = t("overview.unansweredHeadline", { kinds: kindsText(unanswered) });
    detail = t("overview.notChecked.unanswered", { kinds: unanswered.join(", ") });
    if (!unanswered.includes("pods")) detail += sentenceGap() + t("overview.notChecked.restFine");
  } else if (notChecked.length) {
    title = t(rateLimited ? "overview.namespacesRateLimited" : "overview.namespacesNotChecked", { namespaces: joinWords(notChecked) });
    detail = t("overview.notChecked.namespacesFine");
  } else if (failed) {
    title = t("overview.clustersFailedHeadline", { count: failed, clusters });
    detail = t("overview.notChecked.othersFine", { count: checkedClusters });
  } else {
    title = t("overview.clustersPendingHeadline", { count: pending });
    detail = t("overview.notChecked.soFar", { count: checkedClusters });
  }
  return (
    <div className="flex items-start gap-3 px-4 py-5">
      {pending && !unchecked.length && !notChecked.length && !failed
        ? <Loader2 className="mt-0.5 size-5 shrink-0 animate-spin text-content-tertiary motion-reduce:animate-none" aria-hidden />
        : <EyeOff className="mt-0.5 size-5 shrink-0 text-content-tertiary" aria-hidden />}
      <div className="min-w-0 space-y-1">
        <p className="text-sm font-medium text-content">{title}</p>
        <p className="text-xs text-content-secondary">{detail}</p>
        {namespaced && <NamespaceScopes current={scope} />}
        {!unchecked.length && (failed > 0 || notChecked.length > 0 || unanswered.length > 0) && (
          <Button size="xs" className="mt-2" iconLeft={<RotateCw className="size-3" />} onClick={onRetry}>{t("listState.tryAgain")}</Button>
        )}
      </div>
    </div>
  );
}

/**
 * The namespaces the user has used on this cluster (the allowed ones, the
 * kubeconfig context's, the last picked), as one-click scopes, and the
 * namespace picker, where any namespace can be typed.
 */
function NamespaceScopes({ current }: { current?: string }) {
  const context = useAppStore((s) => s.currentContext);
  // The last used first.
  const recent = useAppStore((s) => s.namespacesByUse?.[s.currentContext] ?? s.recentNamespaces?.[s.currentContext]);
  const setCurrentNamespace = useAppStore((s) => s.setCurrentNamespace);
  const allowed = useAllowedNamespaces();
  const { data: contexts } = useContexts();
  const kubeconfig = contexts?.find((c) => c.name === context)?.namespace;
  const scopes = [...new Set([...allowed, kubeconfig, ...(recent ?? [])])]
    .filter((ns): ns is string => !!ns && ns !== "all" && ns !== current)
    .slice(0, SCOPES);
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-2">
      {scopes.length > 0 && <span className="text-xs text-content-tertiary">{t(current ? "overview.notChecked.otherNamespaces" : "overview.notChecked.yourNamespaces")}</span>}
      {scopes.map((ns) => (
        <button
          key={ns}
          type="button"
          onClick={() => setCurrentNamespace(ns)}
          className="kg-hit inline-flex items-center gap-1 rounded-md bg-surface-inset px-2 py-1 font-mono text-xs text-content-secondary transition-colors hover:bg-accent-subtle hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
        >
          {ns}
          <ArrowRight className="size-3 opacity-50" aria-hidden />
        </button>
      ))}
      <Button size="xs" variant="ghost" onClick={() => window.dispatchEvent(new CustomEvent("kubeglass:open-namespace-picker"))}>
        {t("overview.notChecked.chooseNamespace")}
      </Button>
    </div>
  );
}

export default OverviewPage;
