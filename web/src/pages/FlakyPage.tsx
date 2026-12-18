// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Flaky workloads: pods that keep restarting or failing health checks even
 * when they look fine right now (see lib/flaky).
 */
import { memo, useMemo } from "react";
import { Link } from "react-router";

import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { QueryError } from "@/components/shared/QueryError";
import { usePods, useProbeFailureEvents } from "@/hooks/kube-query";
import { useDraftSearchParam } from "@/hooks/useDraftSearchParam";
import { useNow } from "@/hooks/useNow";
import { sentenceGap, t } from "@/i18n";
import { findFlaky, type FlakyWorkload, type LastExit } from "@/lib/flaky";
import { formatAge, resourceDetailHref } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

const KNOWN_EXIT_CODES = new Set([0, 1, 2, 126, 127, 137, 139, 143]);

/** How a container stopped, in words: "Out of memory", "Killed (exit 137)". */
export function exitText(exit: LastExit): string {
  if (exit.reason === "OOMKilled") return t("flaky.exit.oom");
  if (exit.exitCode === undefined) return exit.reason ?? "";
  const meaning = KNOWN_EXIT_CODES.has(exit.exitCode) ? t(`flaky.exit.code${exit.exitCode}`) : exit.reason ?? t("flaky.exit.other");
  return t("flaky.exit.withCode", { meaning, code: exit.exitCode });
}

/**
 * How often it restarts: per day over the pod's life, or, for a pod
 * younger than a day, how many in how long (14 in 50m, not "about 336 a
 * day"). For a workload, created is its oldest pod's: all of its restarts
 * are in that time.
 */
function restartsText(restarts: number, perDay: number, created: string | undefined, now: number) {
  const young = created !== undefined && now - Date.parse(created) < DAY_MS;
  if (young) return t("flaky.restartsIn", { count: restarts, age: formatAge(created) });
  return `${restarts} · ${perDay < 1 ? t("flaky.lessThanDaily") : t("flaky.perDay", { count: Math.round(perDay) })}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const Expanded = memo(function Expanded({ w, now }: { w: FlakyWorkload; now: number }) {
  return (
    <div className="border-y border-border bg-surface-inset/50 px-6 py-4 text-xs">
      <table className="w-full">
        <thead className="text-left text-content-tertiary">
          <tr>
            <th className="pb-1 font-medium">{t("flaky.pod")}</th>
            <th className="pb-1 font-medium">{t("flaky.restarts")}</th>
            <th className="pb-1 font-medium">{t("flaky.lastExit")}</th>
            <th className="pb-1 font-medium">{t("flaky.probeFailures")}</th>
          </tr>
        </thead>
        <tbody>
          {w.pods.map((p) => {
            const href = resourceDetailHref("Pod", w.namespace, p.name);
            return (
              <tr key={p.name} className="align-top">
                <td className="py-1 pr-4">
                  <Link to={href} className="font-mono text-content hover:text-accent">{p.name}</Link>
                  <Link to={`${href}?tab=logs`} className="ml-3 text-content-tertiary hover:text-accent">{t("flaky.logs")}</Link>
                </td>
                <td className="py-1 pr-4 text-content-secondary">{restartsText(p.restarts, p.perDay, p.created, now)}</td>
                <td className="py-1 pr-4 text-content-secondary">
                  {p.lastExit
                    ? t("flaky.exitAgo", { container: p.lastExit.container, what: exitText(p.lastExit), ago: formatAge(p.lastExit.finishedAt) })
                    : "-"}
                </td>
                <td className="py-1 text-content-secondary">
                  {p.probeFailures > 0 && p.lastProbeFailure ? (
                    <>
                      <span>{t("flaky.probeCount", { count: p.probeFailures, ago: formatAge(p.lastProbeFailure) })}</span>
                      <span className="block text-content-tertiary">{p.probeMessage}</span>
                    </>
                  ) : "-"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
});

export default function FlakyPage() {
  const curNs = useAppStore((s) => s.currentNamespace);
  const ns = curNs || "all";
  const pods = usePods(ns);
  const events = useProbeFailureEvents(ns);
  // In the address, so Back to the list keeps it, and the Overview's links (?q=) filter it.
  const { draft: filter, setDraft: setFilter } = useDraftSearchParam("q");
  const now = useNow();
  const { workloads: flaky, nodeRestartOnly } = useMemo(() => findFlaky(pods.data ?? [], events.data ?? [], now), [pods.data, events.data, now]);
  const allNamespaces = ns === "all";

  const columns = useMemo<TableColumn<FlakyWorkload>[]>(() => [
    {
      key: "name", width: "minmax(14rem, 2fr)", label: t("flaky.workload"),
      render: (w) => (
        <div className="min-w-0">
          <span className="flex items-center gap-2">
            <span className="text-xs text-content-tertiary">{w.kind}</span>
            <Link to={resourceDetailHref(w.kind, w.namespace, w.name)} onClick={(e) => e.stopPropagation()} className="truncate font-mono text-content hover:text-accent" title={w.name}>{w.name}</Link>
            {allNamespaces && <span className="kg-badge bg-surface-inset font-mono text-xs text-content-tertiary">{w.namespace}</span>}
          </span>
          {w.inProblems && (
            <Link to="/" onClick={(e) => e.stopPropagation()} className="mt-2 block w-fit text-xs text-status-error hover:underline">{t("flaky.inProblems")}</Link>
          )}
        </div>
      ),
      sortValue: (w) => w.name,
      searchValue: (w) => `${w.name} ${w.namespace} ${w.pods.map((p) => p.name).join(" ")}`,
    },
    {
      key: "restarts", width: "minmax(8rem, 1fr)", mobile: true, label: t("flaky.restarts"),
      render: (w) => w.restarts > 0 ? (
        <span className="text-xs text-content-secondary">{restartsText(w.restarts, w.perDay, w.oldest, now)}</span>
      ) : <span className="text-content-tertiary">-</span>,
      sortValue: (w) => w.perDay,
    },
    {
      key: "lastExit", width: "minmax(10rem, 1.2fr)", label: t("flaky.lastRestart"),
      render: (w) => w.lastExit ? (
        <span className="text-xs text-content-secondary" title={w.lastExit.container}>
          {t("flaky.restartAgo", { ago: formatAge(w.lastExit.finishedAt) })} · {exitText(w.lastExit)}
        </span>
      ) : <span className="text-content-tertiary">-</span>,
      sortValue: (w) => w.lastExit?.finishedAt ?? "",
    },
    {
      key: "probes", width: "minmax(14rem, 2fr)", label: t("flaky.probeFailures"),
      render: (w) => w.probeFailures > 0 && w.lastProbeFailure ? (
        <span className="block max-w-[22rem] truncate text-xs text-content-secondary" title={w.probeMessage}>
          {t("flaky.probeCount", { count: w.probeFailures, ago: formatAge(w.lastProbeFailure) })}
          {w.probeMessage && <span className="text-content-tertiary">{` · ${w.probeMessage}`}</span>}
        </span>
      ) : <span className="text-content-tertiary">-</span>,
      sortValue: (w) => w.probeFailures,
    },
    {
      key: "pods", width: "4.5rem", label: t("flaky.pods"), numeric: true,
      render: (w) => <span className="font-mono text-xs text-content-secondary">{w.pods.length}</span>,
      sortValue: (w) => w.pods.length,
    },
  ], [allNamespaces, now]);

  if (pods.error && !pods.data) return <QueryError error={pods.error} onRetry={() => void pods.refetch()} headings={{ failed: t("flaky.errorLoad") }} />;

  return (
    <div className="space-y-3 animate-fade-in">
      <p className="text-xs text-content-tertiary">
        {t("flaky.intro")}
        {nodeRestartOnly > 0 && sentenceGap() + t("flaky.nodeRestartOnly", { count: nodeRestartOnly })}
      </p>
      <DataTable<FlakyWorkload>
        tableId="flaky"
        columns={columns}
        data={flaky}
        // Ranked by lib/flaky, flakiest first, until a header is clicked.
        defaultSort={{ column: "" }}
        isLoading={pods.isLoading}
        rowKey={(w) => w.id}
        renderExpandedRow={(w) => <Expanded w={w} now={now} />}
        emptyMessage={t("flaky.empty")}
        filterPlaceholder={t("flaky.filter")}
        filter={filter}
        onFilterChange={setFilter}
      />
    </div>
  );
}
