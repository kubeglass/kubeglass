// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What the bell shows: the current cluster's problems and the firing alerts
 * that name no object, as the Overview counts them, and which of them
 * started since you last looked (in the bell's panel or on the Overview).
 * A problem that goes away and comes back is new again. Until this browser
 * has had an answer from a cluster nothing is new: the first one is what
 * was wrong already (ProblemAlerts keeps it as seen). It also says when the
 * answer is missing or incomplete, so the bell doesn't call that all good.
 */
import { useCallback, useMemo } from "react";

import { type AlertRow, type ProblemRow, useProblems } from "@/hooks/cluster/useProblems";
import { ALERT_FIRING, needsAttention } from "@/kinds/status";
import { useAppStore } from "@/stores/appStore";

/**
 * A problem of one object: the same object with another problem counts as
 * new. A row for several alike objects is the problem they share, whichever
 * of them it names.
 */
export const inboxKey = (p: Pick<ProblemRow, "kind" | "namespace" | "name" | "summary" | "alike">) =>
  `${p.kind}/${p.namespace ?? ""}/${p.alike ? `~${p.alike.key}` : p.name}/${p.summary.problem ?? p.summary.state}`;

/** A firing alert that names no object, by its name and labels, as Alertmanager tells alerts apart. */
export const alertInboxKey = (a: Pick<AlertRow, "name" | "namespace" | "labels">) =>
  `Alert/${a.namespace ?? ""}/${a.name}/${Object.keys(a.labels).sort().map((k) => `${k}=${a.labels[k]}`).join(",")}`;

/**
 * In a cluster's seen list: its alerts have been known once in this
 * browser, so a list without an alert in it is from a look when none fired,
 * not from a look before the alerts had come (ProblemAlerts seeds them once).
 */
export const ALERTS_KNOWN_KEY = "Alert:known";

const NONE: readonly never[] = [];
const NO_KINDS: readonly string[] = [];

export function useProblemInbox(enabled = true) {
  const cluster = useAppStore((s) => s.currentContext);
  const seen = useAppStore((s) => s.seenProblems[cluster]);
  const markProblemsSeen = useAppStore((s) => s.markProblemsSeen);
  const { data, isLoading, error, isPlaceholderData, isFetched, refetch } = useProblems("all", enabled);
  const rows = useMemo(() => (data?.data ?? []).filter((r) => needsAttention(r.summary)), [data]);
  const alerts = useMemo<readonly AlertRow[]>(() => data?.alerts ?? NONE, [data]);
  const unseen = useMemo(() => {
    if (!seen) return new Set<string>();
    const was = new Set(seen);
    return new Set([...rows.map(inboxKey), ...alerts.map(alertInboxKey)].filter((k) => !was.has(k)));
  }, [rows, alerts, seen]);
  // Adds list and alertList to what was seen, and forgets what has gone away.
  // An answer without the alerts (not answered yet, or not readable) keeps
  // what was seen of them, the rows they make included.
  const markSeen = useCallback((list: readonly ProblemRow[] = rows, alertList: readonly AlertRow[] = alerts) => {
    if (!cluster) return;
    const prev = useAppStore.getState().seenProblems[cluster] ?? [];
    const current = data ? new Set([...rows.map(inboxKey), ...alerts.map(alertInboxKey)]) : undefined;
    const noAlerts = !!data && (data.unanswered?.includes("alerts") || data.unavailable?.includes("alerts"));
    const fromAlerts = (k: string) => k.startsWith("Alert/") || k.endsWith(`/${ALERT_FIRING}`);
    const keep = current ? prev.filter((k) => k === ALERTS_KNOWN_KEY || current.has(k) || (noAlerts && fromAlerts(k))) : prev;
    const next = [...new Set([...keep, ...list.map(inboxKey), ...alertList.map(alertInboxKey)])];
    if (next.length !== prev.length || next.some((k, i) => k !== prev[i])) markProblemsSeen(cluster, next);
  }, [cluster, rows, alerts, data, markProblemsSeen]);
  // Rows that are this cluster's own answer, not a placeholder from before a switch.
  const settled = isFetched && !isPlaceholderData && !!data;
  return {
    cluster, rows, alerts, unseen, markSeen, isLoading, error, refetch, settled,
    /** Whether an answer came: an error without one means nothing was checked. */
    answered: !!data,
    /** What the answer couldn't check, as the Overview's headline names it. */
    unavailable: data?.unavailable ?? NO_KINDS,
    unanswered: data?.unanswered ?? NO_KINDS,
    notChecked: data?.notChecked ?? NO_KINDS,
    notCheckedRateLimited: !!data?.notCheckedRateLimited,
  };
}
