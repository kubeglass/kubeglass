// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Says when a problem starts in the current cluster, or an alert that
 * names no object starts firing (what the bell and the Overview count): a
 * toast, a chime and a desktop notification, each as Settings ›
 * Notifications has it, and none in quiet hours. What is wrong when this
 * browser first sees a cluster isn't news; only what starts after that is,
 * in the namespace in view unless Settings asks for every namespace, and
 * about one object or alert once in TOLD_AGAIN_AFTER. A workload the user
 * just changed through KubeGlass gets SETTLE_MS to come back before it is
 * told.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { kubeToast } from "@/components/notifications/Toast";
import { ALERTS_HREF } from "@/components/problems/ProblemEvidence";
import { problemTitle, useAlikeHref, useProblemHref } from "@/components/problems/ProblemItem";
import { alertInboxKey, ALERTS_KNOWN_KEY, inboxKey, useProblemInbox } from "@/hooks/cluster/useProblemInbox";
import type { AlertRow, ProblemRow } from "@/hooks/cluster/useProblems";
import { t } from "@/i18n";
import { ALERT_FIRING, problemExplanation, problemLabel } from "@/kinds/status";
import { desktopNotify, inQuietHours, playChime } from "@/lib/notify";
import { lastUserChange } from "@/lib/user-changes";
import { useAppStore } from "@/stores/appStore";

/** One object is told about once in this long: a Deployment that flaps isn't news every minute. */
export const TOLD_AGAIN_AFTER = 10 * 60_000;
/** How long a workload the user just changed through KubeGlass has to come back. */
export const SETTLE_MS = 60_000;

/** What the alerts keep between answers, for one tab. */
export interface AlertMemory {
  /** When each object was last told about, by cluster, kind, namespace and name. */
  told: Map<string, number>;
  /** Problems held back while a change the user made settles: by cluster and inboxKey, the row and when it is due. */
  held: Map<string, { row: ProblemRow; due: number }>;
}

interface TellOptions {
  cluster: string;
  /** The namespace in view, "all" for every one. */
  namespace: string;
  allNamespaces: boolean;
  now: number;
  /** When the user last changed the row's object or what it is made of, if just now. */
  changedAt: (row: ProblemRow) => number | undefined;
}

const objectKey = (cluster: string, r: ProblemRow) => `${cluster}/${r.kind}/${r.namespace ?? ""}/${r.name}`;

/**
 * Which problems to tell about now: those that started (fresh) and those
 * held back that are due and still there (rows), in the namespace in view
 * (or objects in none, such as nodes) unless allNamespaces, and not told
 * about in TOLD_AGAIN_AFTER. A problem of an object the user just changed
 * is held until SETTLE_MS after the change. It updates memory.
 */
export function problemsToTell(fresh: readonly ProblemRow[], rows: readonly ProblemRow[], memory: AlertMemory, o: TellOptions): ProblemRow[] {
  const here = new Set(rows.map((r) => `${o.cluster}/${inboxKey(r)}`));
  const candidates = [...fresh];
  for (const [key, { row, due }] of memory.held) {
    if (!here.has(key)) memory.held.delete(key);
    else if (due <= o.now) {
      memory.held.delete(key);
      candidates.push(row);
    }
  }
  const out: ProblemRow[] = [];
  for (const r of candidates) {
    if (!o.allNamespaces && o.namespace !== "all" && r.namespace && r.namespace !== o.namespace) continue;
    const changed = o.changedAt(r);
    if (changed !== undefined && o.now < changed + SETTLE_MS) {
      memory.held.set(`${o.cluster}/${inboxKey(r)}`, { row: r, due: changed + SETTLE_MS });
      continue;
    }
    const key = objectKey(o.cluster, r);
    const last = memory.told.get(key);
    if (last !== undefined && o.now - last < TOLD_AGAIN_AFTER) continue;
    memory.told.set(key, o.now);
    out.push(r);
  }
  for (const [key, at] of memory.told) if (o.now - at >= TOLD_AGAIN_AFTER) memory.told.delete(key);
  return out;
}

/**
 * Which alerts that started firing (fresh) to tell about now: in the
 * namespace in view, or in none, unless allNamespaces, and each not told
 * about in TOLD_AGAIN_AFTER. It updates memory.
 */
export function alertsToTell(fresh: readonly AlertRow[], memory: AlertMemory, o: Omit<TellOptions, "changedAt">): AlertRow[] {
  return fresh.filter((a) => {
    if (!o.allNamespaces && o.namespace !== "all" && a.namespace && a.namespace !== o.namespace) return false;
    const key = `${o.cluster}/${alertInboxKey(a)}`;
    const last = memory.told.get(key);
    if (last !== undefined && o.now - last < TOLD_AGAIN_AFTER) return false;
    memory.told.set(key, o.now);
    return true;
  });
}

/** An object's row that is there only for an alert that names it. */
const onlyAlert = (r: ProblemRow) => r.summary.problem === ALERT_FIRING;

export function ProblemAlerts() {
  const { cluster, rows, alerts, unanswered, unavailable, settled } = useProblemInbox();
  // Until the Alertmanager has answered, the server's alerts are [] and unanswered.
  const alertsKnown = !unanswered.includes("alerts") && !unavailable.includes("alerts");
  const objectHref = useProblemHref();
  const alikeHref = useAlikeHref();
  // A row for several alike objects opens their list.
  const href = useCallback((p: ProblemRow) => (p.alike ? alikeHref(p) : objectHref(p)), [alikeHref, objectHref]);
  const navigate = useNavigate();
  const namespace = useAppStore((s) => s.currentNamespace);
  const allNamespaces = useAppStore((s) => s.notifyAllNamespaces);
  const known = useRef(new Map<string, Set<string>>());
  // The alerts of each cluster's last answer that had them, those that name
  // no object and the rows of objects that have only an alert (AlertFiring).
  const knownAlerts = useRef(new Map<string, Set<string>>());
  const knownAlertRows = useRef(new Map<string, Set<string>>());
  const memory = useRef<AlertMemory>({ told: new Map(), held: new Map() });
  // Moves on when a held problem is due, so it is looked at again.
  const [wake, setWake] = useState(0);

  useEffect(() => {
    // The first answer from a cluster is the baseline, so wait for a real one.
    if (!cluster || !settled) return;
    const s = useAppStore.getState();
    // What is wrong when this browser first sees a cluster isn't new, whichever page that is on.
    const keys = new Set(rows.map(inboxKey));
    const alertKeys = alertsKnown ? alerts.map(alertInboxKey) : [];
    const alertRowKeys = alertsKnown ? rows.filter(onlyAlert).map(inboxKey) : [];
    const seen = s.seenProblems[cluster];
    const mark = alertsKnown ? [ALERTS_KNOWN_KEY] : [];
    if (seen === undefined) s.markProblemsSeen(cluster, [...keys, ...alertKeys, ...mark]);
    // The first answer with the alerts in it (they come some seconds after the
    // server starts) is what was firing already too, once per cluster in this
    // browser; the mark says it was done, so an alert that starts while
    // KubeGlass is closed is New after that.
    else if (alertsKnown && !seen.includes(ALERTS_KNOWN_KEY)) s.markProblemsSeen(cluster, [...new Set([...seen, ...alertKeys, ...alertRowKeys, ALERTS_KNOWN_KEY])]);
    const before = known.current.get(cluster);
    known.current.set(cluster, keys);
    const alertsBefore = knownAlerts.current.get(cluster);
    const alertRowsBefore = knownAlertRows.current.get(cluster);
    if (alertsKnown) {
      knownAlerts.current.set(cluster, new Set(alertKeys));
      knownAlertRows.current.set(cluster, new Set(alertRowKeys));
    }
    if (!before) return;
    const now = Date.now();
    // Another namespace picked, or a held problem due: nothing has started, but what was held may be told.
    // A row that has only an alert is new against the last answer that had the alerts, as alerts are.
    const fresh = rows.filter((r) => (onlyAlert(r)
      ? alertsKnown && !!alertRowsBefore && !alertRowsBefore.has(inboxKey(r))
      : !before.has(inboxKey(r))));
    const tell = problemsToTell(fresh, rows, memory.current, {
      cluster, namespace, allNamespaces, now,
      changedAt: (r) => lastUserChange(cluster, r.namespace, r.owner?.name ?? r.name, now),
    });
    const firing = alertsKnown && alertsBefore ? alertsToTell(alerts.filter((a) => !alertsBefore.has(alertInboxKey(a))), memory.current, { cluster, namespace, allNamespaces, now }) : [];
    const due = Math.min(...[...memory.current.held.values()].map((h) => h.due));
    const timer = Number.isFinite(due) ? setTimeout(() => setWake((n) => n + 1), Math.max(0, due - now) + 50) : undefined;
    const count = tell.length + firing.length;
    const first = tell[0];
    const alert = firing[0];
    if (count > 0 && !inQuietHours(s.quietHoursEnabled, s.quietHoursStart, s.quietHoursEnd)) {
      const title = count > 1
        ? t("inbox.startedMany", { count, cluster })
        : first?.alike ? problemTitle(first)
        : first ? t("inbox.started", { name: first.name, problem: problemLabel(first.summary) || first.summary.state })
          : t("inbox.started", { name: alert!.name, problem: t("overview.alertFiring") });
      const tone = first ? first.summary.tone : alert!.tone;
      if (s.toastsEnabled) {
        // Open goes to the problem, or for several to the bell, which lists them.
        const action = {
          label: t("common.open"),
          onClick: count > 1 ? () => useAppStore.getState().setNotificationsPanelOpen(true) : () => void navigate(first ? href(first) : ALERTS_HREF),
        };
        if (tone === "error") kubeToast.error(title, { action });
        else kubeToast.warning(title, { action });
      }
      if (s.soundEnabled) playChime();
      if (s.notifyDesktop && (document.hidden || !document.hasFocus())) {
        const body = count > 1
          ? [...tell.map(problemTitle), ...firing.map((a) => a.name)].slice(0, 5).join(", ")
          : first ? problemExplanation(first.summary) : alert!.summary ?? "";
        const tag = first ? inboxKey(first) : alertInboxKey(alert!);
        desktopNotify(title, body, `kubeglass-${cluster}-${tag}`, () => void navigate(first ? href(first) : ALERTS_HREF));
      }
    }
    return () => clearTimeout(timer);
  }, [cluster, rows, alerts, alertsKnown, settled, href, navigate, namespace, allNamespaces, wake]);

  return null;
}
