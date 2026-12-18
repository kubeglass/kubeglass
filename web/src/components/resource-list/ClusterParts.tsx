// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a list that shows several clusters says about each: how many rows
 * it has, that it is still loading, or why it has none, in the sentences
 * failed requests get everywhere (lib/plain-error). The strip sits over
 * the list; a heading starts each cluster's rows when they are grouped.
 */
import { Layers, Loader2 } from "lucide-react";
import { memo } from "react";

import { ClusterTag } from "@/components/cluster/ClusterTag";
import { t } from "@/i18n";
import type { ClusterListState } from "@/kinds/useObjects";
import { plainError } from "@/lib/plain-error";
import { cn } from "@/lib/utils";

/** Why a cluster's part of the list didn't load, in a sentence. */
export function clusterErrorText(error: Error): string {
  return plainError(error).cause;
}

/**
 * One cluster's count, or why it has none. A cluster the health check
 * found down says so while its list is still timing out.
 */
function ClusterState({ state, down }: { state: ClusterListState; down?: boolean }) {
  if (state.loading && down) return <span className="text-status-error">{t("plainError.clusterNoAnswer")}</span>;
  if (state.loading) {
    return (
      <span className="inline-flex items-center gap-1 text-content-tertiary">
        <Loader2 className="size-3 animate-spin" aria-hidden />
        {t("resourceList.clusters.loading")}
      </span>
    );
  }
  if (state.error) return <span className="text-status-error" title={state.error.message}>{clusterErrorText(state.error)}</span>;
  return <span className="tabular-nums text-content-tertiary">{t("resourceList.count", { count: state.count })}</span>;
}

/** Every cluster the list shows, with its count or why it has none, and the switch that groups the rows. */
export const ClusterStrip = memo(function ClusterStrip({ states, current, grouped, onGroup, down }: {
  states: ClusterListState[];
  current: string;
  grouped: boolean;
  onGroup: (on: boolean) => void;
  /** Clusters the health check found down. */
  down?: ReadonlySet<string>;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
      <ul aria-label={t("resourceList.clusters.label")} className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
        {states.map((s) => (
          <li key={s.cluster} className="inline-flex min-w-0 items-center gap-1.5">
            <ClusterTag name={s.cluster} className="max-w-[14rem] text-content" />
            {s.cluster === current && <span className="text-content-tertiary">{t("resourceList.clusters.current")}</span>}
            <ClusterState state={s} down={down?.has(s.cluster)} />
          </li>
        ))}
      </ul>
      <button
        type="button"
        aria-pressed={grouped}
        onClick={() => onGroup(!grouped)}
        className={cn(
          "ml-auto inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5",
          grouped ? "border-accent bg-accent-muted text-accent" : "border-border text-content-secondary hover:text-content",
        )}
      >
        <Layers className="size-3.5" aria-hidden />
        {t("resourceList.clusters.group")}
      </button>
    </div>
  );
});

/** The heading over one cluster's rows, when the list groups them. */
export function ClusterHeading({ cluster, rows, current, state }: { cluster: string; rows: number; current: boolean; state?: ClusterListState }) {
  return (
    <>
      <ClusterTag name={cluster} className="font-medium text-content" />
      {current && <span className="text-content-tertiary">{t("resourceList.clusters.current")}</span>}
      <span className="tabular-nums text-content-tertiary">{t("resourceList.count", { count: rows })}</span>
      {state?.error && <span className="text-status-error" title={state.error.message}>{clusterErrorText(state.error)}</span>}
    </>
  );
}
