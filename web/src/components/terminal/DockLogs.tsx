// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A dock tab with logs: a pod's (its containers, merged) or a workload's
 * (its pods), in the same viewer as the Logs tab of their pages, so they can
 * stay open beside a shell while the page changes. A tab reads its own
 * cluster, whichever one the app shows (useTabCluster).
 */
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { type LogPod } from "@/components/logs/log-model";
import { LogViewer } from "@/components/logs/LogViewer";
import { workloadLogPods } from "@/components/logs/WorkloadLogs";
import { EmptyState } from "@/components/shared/EmptyState";
import { usePods } from "@/hooks/kube-query";
import { t } from "@/i18n";
import { apiClient, ApiError, P } from "@/lib/api";
import type { TerminalSession } from "@/types/terminal";

import { useTabCluster } from "./dockTabs";

const isNotFound = (err: unknown) => err instanceof ApiError && err.status === 404;

export function DockLogs({ session }: { session: TerminalSession }) {
  const cluster = useTabCluster(session);
  return (
    <div className="h-full min-h-0 p-1" data-dock-content="">
      {session.type === "workload-logs" ? <WorkloadDockLogs session={session} cluster={cluster} /> : <PodDockLogs session={session} cluster={cluster} />}
    </div>
  );
}

/** A pod's logs, read again every 10 s (as the Logs tab does), so a restart switches the run. */
function PodDockLogs({ session, cluster }: { session: TerminalSession; cluster?: string }) {
  const namespace = session.namespace ?? "";
  const podName = session.pod ?? "";
  // The Logs tab's query, so the two share the pod; another cluster's is its own.
  const { data: pod, isLoading, error } = useQuery({
    queryKey: cluster ? ["pod-detail", namespace, podName, cluster] : ["pod-detail", namespace, podName],
    queryFn: async () => {
      const res = await apiClient.get<{ data?: LogPod }>(`/api/v1/namespaces/${P(namespace)}/pods/${P(podName)}`, { cluster });
      return res?.data ?? (res as unknown as LogPod | undefined) ?? null;
    },
    enabled: !!namespace && !!podName,
    refetchInterval: (query) => (isNotFound(query.state.error) ? false : 10_000),
  });
  const pods = useMemo(() => (pod ? [pod] : []), [pod]);
  const gonePods = useMemo(() => (pod && isNotFound(error) ? [podName] : undefined), [pod, error, podName]);

  if (isLoading) return <div className="h-full kg-card-flat animate-pulse" role="status" aria-label={t("multiLog.loadingContainerInfo")} />;
  if (!pod) return <EmptyState title={t("multiLog.podUnavailable")} description={t("multiLog.podUnavailableBody", { name: podName })} compact />;
  return <LogViewer namespace={namespace} pods={pods} container={session.container} gonePods={gonePods} cluster={cluster} docked />;
}

/** A workload's pods' logs, merged, as its Logs tab shows them. */
function WorkloadDockLogs({ session, cluster }: { session: TerminalSession; cluster?: string }) {
  const object = session.object;
  const namespace = object?.namespace ?? "";
  // The app's cluster's pods as its lists have them; another cluster's, read from there.
  const here = usePods(namespace, { enabled: !cluster });
  const there = useQuery({
    queryKey: ["dock-pods", cluster, namespace],
    queryFn: async ({ signal }) => (await apiClient.get<{ data?: LogPod[] }>(`/api/v1/namespaces/${P(namespace)}/pods`, { signal, cluster }))?.data ?? [],
    enabled: !!cluster && !!namespace,
    refetchInterval: 10_000,
  });
  const { data, isLoading } = cluster ? there : here;
  const { names, total, owned } = useMemo(() => workloadLogPods(data ?? [], object?.kind ?? "", object?.name ?? ""), [data, object?.kind, object?.name]);
  const shown = useMemo(() => {
    const byName = new Map(((data ?? []) as LogPod[]).map((p) => [p.metadata?.name, p]));
    return names.flatMap((n) => byName.get(n) ?? []);
  }, [data, names]);

  if (!object) return null;
  if (isLoading) return <div className="h-full kg-card-flat animate-pulse" role="status" aria-label={t("multiLog.loadingContainerInfo")} />;
  if (owned === 0) return <EmptyState title={t("workloadLogs.noOwned")} description={t("workloadLogs.noOwnedBody", { kind: object.kind })} compact />;
  if (shown.length === 0) return <EmptyState title={t("workloadLogs.noPods")} description={t("workloadLogs.noPodsBody", { kind: object.kind })} compact />;
  return (
    <div className="flex h-full min-h-0 flex-col gap-1">
      {total > names.length && <p className="shrink-0 px-1 text-xs text-content-tertiary">{t("workloadLogs.limited", { shown: names.length, total })}</p>}
      <div className="min-h-0 flex-1">
        <LogViewer namespace={namespace} pods={shown} label={`${object.kind} ${object.name}`} cluster={cluster} docked />
      </div>
    </div>
  );
}
