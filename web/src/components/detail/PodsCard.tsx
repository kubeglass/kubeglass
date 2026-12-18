// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { Box } from "lucide-react";
import { memo, useId, useMemo, useState } from "react";

import { ContainerSquares } from "@/components/shared/ContainerSquares";
import { StatusBadge } from "@/components/shared/StatusBadge";
import { usePods } from "@/hooks/kube-query";
import { useNamespacePodMetrics } from "@/hooks/observability/useMetrics";
import { useNow } from "@/hooks/useNow";
import { t } from "@/i18n";
import { type PodLike, podStatus, SEVERE_POD_PROBLEMS } from "@/lib/pod-status";
import { problemExplanation, problemLabel } from "@/lib/problem-text";
import { formatCores, formatMemoryUsage } from "@/lib/quantity";
import { type LabelSelector, selectorMatches } from "@/lib/selector";
import { cn, formatAge } from "@/lib/utils";

import { DrillableLink } from "./DrillableLink";

/** Rows shown before "Show all". */
const FIRST_ROWS = 10;

/**
 * The columns after Name, which are as wide as their content; Name takes
 * the rest of the row and truncates. The narrower the card, the fewer are
 * shown: below the card width in each `@min-[…]` the column is left out,
 * least useful first (Age, then Namespace or Node, CPU, Memory, Ready),
 * so the table never scrolls sideways. Restarts stay on a phone.
 */
const COL = {
  status: "whitespace-nowrap",
  // Numbers: right-aligned, in figures of one width (.kg-num).
  restarts: "kg-num hidden @min-[20rem]:table-cell",
  ready: "kg-num hidden @min-[26rem]:table-cell",
  memory: "kg-num hidden @min-[30rem]:table-cell",
  cpu: "kg-num hidden @min-[34rem]:table-cell",
  where: "hidden @min-[38rem]:table-cell",
  age: "kg-num hidden @min-[42rem]:table-cell",
} as const;

/**
 * The pods a workload or Service selects, or that run on a node, from the
 * watched pod list, so the card stays live. Pods with problems come first.
 */
export const PodsCard = memo(function PodsCard({ namespace, selector, nodeName, every = false }: {
  /** Empty for every namespace (a node's pods). */
  namespace: string;
  selector?: LabelSelector | Record<string, string>;
  nodeName?: string;
  /** Every pod in the namespace, as a NetworkPolicy's empty podSelector picks them. */
  every?: boolean;
}) {
  const ns = namespace || "all";
  const { data: pods, isLoading } = usePods(ns);
  const { data: usage } = useNamespacePodMetrics(ns);
  const now = useNow();
  const [showAll, setShowAll] = useState(false);

  const rows = useMemo(() => {
    const matched = (pods ?? []).filter((p) => every || (nodeName
      ? p.spec?.nodeName === nodeName
      : selectorMatches(selector, p.metadata?.labels)));
    const rank = (problem?: string) => !problem ? 2 : SEVERE_POD_PROBLEMS.has(problem as never) ? 0 : 1;
    return matched
      .map((p) => ({ pod: p, st: podStatus(p as PodLike, now) }))
      .sort((a, b) => rank(a.st.problem) - rank(b.st.problem) || (a.pod.metadata?.name ?? "").localeCompare(b.pod.metadata?.name ?? ""));
  }, [pods, selector, nodeName, every, now]);

  const problems = rows.filter((r) => r.st.problem).length;
  const shown = showAll ? rows : rows.slice(0, FIRST_ROWS);
  const allNamespaces = !namespace;
  const titleId = useId();

  return (
    <section className="@container kg-card-flat p-4 space-y-3" aria-labelledby={titleId}>
      <div className="flex items-center justify-between gap-2">
        <h2 id={titleId} className="kg-section-title">
          <Box className="h-4 w-4" aria-hidden="true" />
          {t("podsCard.title", { n: rows.length })}
        </h2>
        {rows.length > 0 && (
          <span className={cn("text-xs", problems ? "text-status-error" : "text-content-tertiary")}>
            {problems ? t("podsCard.withProblems", { count: problems }) : t("podsCard.allFine")}
          </span>
        )}
      </div>

      {isLoading && !pods ? (
        <div className="space-y-2" role="status" aria-label={t("podsCard.loading")}>
          {[0, 1, 2].map((i) => <div key={i} className="h-7 kg-skeleton" />)}
        </div>
      ) : rows.length === 0 ? (
        <p className="text-xs text-content-tertiary">{nodeName ? t("podsCard.noneOnNode") : t("podsCard.noneSelected")}</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-border text-left text-content-tertiary">
                {/* w-full with max-w-0: the rest of the row, never more */}
                <th scope="col" className="w-full max-w-0 py-1.5 pr-3 font-medium">{t("common.name")}</th>
                <th scope="col" className={cn("py-1.5 pr-3 font-medium", COL.status)}>{t("podsCard.status")}</th>
                <th scope="col" className={cn("py-1.5 pr-3 font-medium", COL.ready)}>{t("podsCard.ready")}</th>
                <th scope="col" className={cn("py-1.5 pr-3 font-medium", COL.restarts)}>{t("podsCard.restarts")}</th>
                <th scope="col" className={cn("py-1.5 pr-3 font-medium", COL.age)}>{t("podsCard.age")}</th>
                <th scope="col" className={cn("py-1.5 pr-3 font-medium", COL.where)}>{allNamespaces ? t("common.namespace") : t("podsCard.node")}</th>
                <th scope="col" className={cn("py-1.5 pr-3 font-medium", COL.cpu)}>{t("podsCard.cpu")}</th>
                <th scope="col" className={cn("py-1.5 font-medium", COL.memory)}>{t("podsCard.memory")}</th>
              </tr>
            </thead>
            <tbody>
              {shown.map(({ pod, st }) => {
                const name = pod.metadata?.name ?? "";
                const podNs = pod.metadata?.namespace ?? "";
                const m = usage?.get(`${podNs}/${name}`);
                return (
                  <tr key={`${podNs}/${name}`} className="border-b border-border/60 align-middle last:border-0">
                    <td className="w-full max-w-0 py-1.5 pr-3">
                      <DrillableLink kind="pod" name={name} namespace={podNs} truncate />
                      {st.problem && (
                        <span
                          className="block truncate text-xs text-status-error"
                          title={[problemExplanation(st.problem), st.message].filter(Boolean).join("\n\n")}
                        >
                          {problemLabel(st.problem)}
                          {st.message && <span className="text-content-tertiary">{` · ${st.message}`}</span>}
                        </span>
                      )}
                    </td>
                    <td className={cn("py-1.5 pr-3", COL.status)}><StatusBadge status={st.reason} /></td>
                    <td className={cn("py-1.5 pr-3 font-mono", COL.ready)}>
                      <ContainerSquares pod={pod as PodLike} text={`${st.ready}/${st.total}`} settled={pod.status?.phase === "Succeeded"} />
                    </td>
                    <td className={cn("py-1.5 pr-3 font-mono", COL.restarts, st.restarts > 0 && "text-status-warning")}>{st.restarts}</td>
                    <td className={cn("py-1.5 pr-3 text-content-tertiary", COL.age)}>{pod.metadata?.creationTimestamp ? formatAge(pod.metadata.creationTimestamp) : "-"}</td>
                    <td className={cn("py-1.5 pr-3", COL.where)}>
                      {allNamespaces
                        ? <span className="block max-w-34 truncate whitespace-nowrap font-mono text-content-secondary" title={podNs}>{podNs}</span>
                        : pod.spec?.nodeName ? <span className="block max-w-40"><DrillableLink kind="node" name={pod.spec.nodeName} truncate /></span> : <span className="text-content-tertiary">-</span>}
                    </td>
                    <td className={cn("py-1.5 pr-3 font-mono text-content-secondary", COL.cpu)}>{m ? formatCores(m.cpuCores) : "-"}</td>
                    <td className={cn("py-1.5 font-mono text-content-secondary", COL.memory)}>{m ? formatMemoryUsage(m.memoryBytes) : "-"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {rows.length > FIRST_ROWS && (
            <button type="button" onClick={() => setShowAll(!showAll)} className="mt-2 text-xs text-accent hover:text-accent/80">
              {showAll ? t("podsCard.showFewer") : t("podsCard.showAll", { n: rows.length })}
            </button>
          )}
        </div>
      )}
    </section>
  );
});
