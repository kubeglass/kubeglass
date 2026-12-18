// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Logs of every pod a workload runs, merged in one view by time, as
 * kubectl logs -l app=web --prefix does: its default container, another
 * one, or all of them.
 */
import { memo, useMemo } from "react";
import { useSearchParams } from "react-router";

import { EmptyState } from "@/components/shared/EmptyState";
import { QueryError } from "@/components/shared/QueryError";
import { usePods } from "@/hooks/kube-query";
import { t } from "@/i18n";
import { currentRegistry } from "@/kinds/registry";
import { podOwner } from "@/lib/problems";
import { useTerminalStore } from "@/stores/terminalStore";

import type { LogPod } from "./log-model";
import { LogsSkeleton } from "./LogsSkeleton";
import { LogViewer } from "./LogViewer";
import { OpenInDock } from "./OpenInDock";
import { useLogAddress } from "./useLogAddress";
import { WORKLOAD_LOG_KINDS } from "./workload-log-kinds";

/** How many pods one view streams; the server takes at most 20. */
const MAX_LOG_PODS = 20;

interface PodLike {
  metadata?: {
    name?: string;
    creationTimestamp?: string;
    labels?: Record<string, string>;
    ownerReferences?: { kind?: string; name?: string; controller?: boolean }[];
  };
  status?: { containerStatuses?: { state?: { running?: unknown; terminated?: unknown }; lastState?: { terminated?: unknown } }[] };
}

/** Pods that have logs: a container has run. */
function hasLogs(pod: PodLike): boolean {
  return (pod.status?.containerStatuses ?? []).some((c) => c.state?.running || c.state?.terminated || c.lastState?.terminated);
}

/**
 * The workload's pods with logs, newest first, at most MAX_LOG_PODS, with
 * how many have logs and how many it owns at all.
 */
export function workloadLogPods(pods: readonly PodLike[], kind: string, name: string): { names: string[]; total: number; owned: number } {
  const owned = pods.filter((p) => {
    if (kind === "ReplicaSet") return p.metadata?.ownerReferences?.some((o) => o.kind === "ReplicaSet" && o.name === name);
    const owner = podOwner(p as never);
    return owner.kind === kind && owner.name === name;
  });
  const withLogs = owned.filter(hasLogs);
  const sorted = [...withLogs].sort((a, b) => (b.metadata?.creationTimestamp ?? "").localeCompare(a.metadata?.creationTimestamp ?? ""));
  return { names: sorted.slice(0, MAX_LOG_PODS).map((p) => p.metadata?.name ?? "").sort(), total: withLogs.length, owned: owned.length };
}

export const WorkloadLogs = memo(function WorkloadLogs({ kind, namespace, name, finishedPods = 0, className = "h-[max(400px,calc(100dvh-17rem))]", takeFocus = true }: {
  kind: string;
  namespace: string;
  name: string;
  /** The pods a Job counts as failed or succeeded, which may be gone. */
  finishedPods?: number;
  /** The viewer's height; most of the screen by default. */
  className?: string;
  /** Whether the viewer takes the focus as it opens (see LogViewer). */
  takeFocus?: boolean;
}) {
  const apiKind = WORKLOAD_LOG_KINDS[kind] ?? kind;
  // Its resource and group, for a dock tab with the same logs.
  const kindDef = currentRegistry().resolve(apiKind);
  const [searchParams] = useSearchParams();
  // Its container, range and filter are kept in the address.
  const address = useLogAddress();
  const { data: pods, isLoading, error, refetch } = usePods(namespace);
  const { names, total, owned } = useMemo(() => workloadLogPods(pods ?? [], apiKind, name), [pods, apiKind, name]);
  const shown = useMemo(() => {
    const byName = new Map(((pods ?? []) as LogPod[]).map((p) => [p.metadata?.name, p]));
    return names.flatMap((n) => byName.get(n) ?? []);
  }, [pods, names]);

  if (isLoading) {
    return <div className={className}><LogsSkeleton label={t("workloadLogs.loadingPods")} /></div>;
  }
  // The pods couldn't be listed: not that none has logs.
  if (error && !pods) {
    return <QueryError error={error} onRetry={() => void refetch()} headings={{ failed: t("workloadLogs.podsUnread", { namespace }) }} compact />;
  }
  // No pod at all, or one whose pods were removed (by hand, or with their node), says so.
  if (owned === 0 && finishedPods > 0) {
    return <EmptyState title={t("workloadLogs.podsGone")} description={t("workloadLogs.podsGoneBody", { count: finishedPods })} compact />;
  }
  if (owned === 0) {
    return <EmptyState title={t("workloadLogs.noOwned")} description={t("workloadLogs.noOwnedBody", { kind: apiKind })} compact />;
  }
  if (names.length === 0) {
    return <EmptyState title={t("workloadLogs.noPods")} description={t("workloadLogs.noPodsBody", { kind: apiKind })} compact />;
  }
  return (
    <div className="space-y-1.5">
      {total > names.length && (
        <p className="text-xs text-content-tertiary">{t("workloadLogs.limited", { shown: names.length, total })}</p>
      )}
      <div className={className}>
        {shown.length > 0 && (
          <LogViewer
            namespace={namespace}
            pods={shown}
            label={`${apiKind} ${name}`}
            container={searchParams.get("container") ?? undefined}
            previous={searchParams.get("previous") === "1"}
            at={searchParams.get("at")}
            since={searchParams.get("since")}
            takeFocus={takeFocus}
            address={address}
            toolbarExtra={kindDef && (
              <OpenInDock onOpen={() => useTerminalStore.getState().openObjectTab("workload-logs", { kind: apiKind, plural: kindDef.resource, group: kindDef.group, namespace, name })} />
            )}
          />
        )}
      </div>
    </div>
  );
});
