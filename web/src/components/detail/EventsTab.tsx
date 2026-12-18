// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { AlertTriangle, CheckCircle2, Loader2 } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { QueryError } from "@/components/shared/QueryError";
import { Button } from "@/components/ui/Button";
import { MiddleTruncate } from "@/components/ui/MiddleTruncate";
import { SearchInput } from "@/components/ui/SearchInput";
import { type ProblemRow, useProblems } from "@/hooks/cluster/useProblems";
import { useResourceEvents } from "@/hooks/kube-query";
import { useLastError } from "@/hooks/useLastError";
import { t } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { eventTypeText } from "@/kinds/status";
import { formatDateTime } from "@/lib/date-format";
import { cn, formatAge } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import type { KubeEvent } from "@/types/kubernetes";

import { detailKeyOf, KEY_HINTS } from "./detailKeys";

/** Color mapping for event types - extracted to module scope to avoid per-render allocation. */
const typeColor: Record<string, string> = {
  Normal: "text-status-success",
  Warning: "text-status-warning",
};

/** Row-level tinting for enhanced mode - subtle background by event type. */
const typeRowBg: Record<string, string> = {
  Normal: "",
  Warning: "bg-status-warning/4 dark:bg-status-warning/3",
};

/** Type badge styling for enhanced mode. */
const typeBadge: Record<string, { bg: string; text: string; icon: typeof CheckCircle2 }> = {
  Normal: { bg: "bg-status-success/10 dark:bg-status-success/15", text: "text-status-success", icon: CheckCircle2 },
  Warning: { bg: "bg-status-warning/10 dark:bg-status-warning/15", text: "text-status-warning", icon: AlertTriangle },
};

/**
 * Reason-to-color mapping for well-known event reasons: what went well, what
 * failed and what warns. Progress (ScalingReplicaSet, Pulling) stays in the
 * plain text color: blue or the accent was the color of the links beside
 * it (the same #60a5fa in the dark theme), and read as one.
 */
const reasonColor: Record<string, string> = {
  Scheduled: "text-status-success",
  Pulled: "text-status-success",
  Created: "text-status-success",
  Started: "text-status-success",
  SuccessfulCreate: "text-status-success",
  Killing: "text-status-error",
  BackOff: "text-status-error",
  Failed: "text-status-error",
  FailedScheduling: "text-status-error",
  Unhealthy: "text-status-error",
  FailedMount: "text-status-error",
  FailedAttachVolume: "text-status-error",
  NodeNotReady: "text-status-warning",
  EvictionThresholdMet: "text-status-warning",
};

/** Kinds whose events the server can gather from what they own, down to the pods. */
const OWNERS = new Set(["Deployment", "ReplicaSet", "StatefulSet", "DaemonSet", "Job", "CronJob", "Rollout"]);

/** Which object an event is about, linked when it isn't the page's own. */
function EventObject({ e, kind, name }: { e: KubeEvent; kind?: string; name: string }) {
  const o = e.involvedObject;
  if (o.kind === kind && o.name === name) return <span className="text-content-tertiary">{o.kind}</span>;
  const href = hrefFor({ kind: o.kind, namespace: o.namespace ?? e.namespace, name: o.name });
  // A pod's name is cut in the middle, so the suffix that tells replicas apart stays; the whole name is the title.
  const label = <><span className="shrink-0 text-content-tertiary">{o.kind}</span> <MiddleTruncate className="font-mono" text={o.name} /></>;
  const box = "flex max-w-[16rem] min-w-0 items-baseline gap-1";
  // In the link color and 24 px tall for a finger (WCAG 2.5.8), as the Events list's Object link: on a touch screen there is no hover to show it.
  return href
    ? <Link to={href} className={cn(box, "-my-0.5 py-0.5 leading-5 text-content-link hover:underline")} title={`${o.kind}/${o.name}`}>{label}</Link>
    : <span className={box} title={`${o.kind}/${o.name}`}>{label}</span>;
}

/**
 * Whether the problems list has a row about the object: its own, one for
 * objects alike that names it, or a workload's row whose evidence it is
 * (the pod a Deployment's row quotes, a failed Job's newest failed pod).
 */
export function hasProblemRow(rows: readonly ProblemRow[] | undefined, kind: string | undefined, namespace: string, name: string): boolean {
  if (!kind || !rows) return false;
  return rows.some((r) => (r.namespace ?? "") === namespace && (
    (r.kind === kind && (r.name === name || !!r.alike?.names.includes(name)))
    || (r.from?.kind === kind && r.from.name === name)
    || (kind === "Pod" && r.lastRun?.pod === name)
  ));
}

/**
 * Whether an event has every word of the filter in its type, reason,
 * message or object, ignoring case; a word that starts with ! hides the
 * events that have the rest of it, as in a list's filter.
 */
export function eventMatches(e: KubeEvent, words: readonly string[]): boolean {
  if (!words.length) return true;
  const o = e.involvedObject;
  const text = `${e.type} ${eventTypeText(e.type)} ${e.reason} ${e.message} ${o.kind}/${o.name}`.toLowerCase();
  return words.every((w) => (w.length > 1 && w.startsWith("!") ? !text.includes(w.slice(1)) : text.includes(w)));
}

/**
 * Events tab for resource detail views: the events about one resource, and
 * for workloads also those of their ReplicaSets, Jobs and pods, which is
 * where image pulls, crashes and scheduling failures are reported.
 *
 * Warnings only (z, as on the Events list) hides the Normal events. It is
 * on when the tab opens on an object with a problem that has Warning
 * events, so the BackOff isn't under the Pulled and Started lines; the
 * filter keeps the events with every word typed.
 */
export const EventsTab = memo(function EventsTab({ namespace, kind, name, uid }: { namespace: string; kind?: string; name: string; uid?: string }) {
  const owner = !!kind && OWNERS.has(kind);
  const query = useResourceEvents(namespace, kind, name, { includeOwned: owner, uid });
  const { data: events, isLoading, refetch } = query;
  // A refusal or a failed load says so, as kubectl describe leaves Events
  // out rather than saying there are none; a failed refresh keeps the rows.
  const error = useLastError(query, `${namespace}/${kind ?? ""}/${name}/${uid ?? ""}`);
  const eventEnhancedColors = useAppStore((s) => s.eventEnhancedColors);
  const { data: problems } = useProblems(namespace);
  const rootRef = useRef<HTMLDivElement>(null);

  // What was chosen is for this object: another one opens on its own default.
  const id = `${namespace}/${kind ?? ""}/${name}`;
  const [choice, setChoice] = useState<{ id: string; warnings?: boolean; text: string }>({ id, text: "" });
  const mine = choice.id === id ? choice : { id, text: "" };
  const all = events ?? [];
  const warningCount = all.filter((e) => e.type === "Warning").length;
  const warningsOnly = mine.warnings ?? (warningCount > 0 && hasProblemRow(problems?.data, kind, namespace, name));
  const words = mine.text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = all.filter((e) => (!warningsOnly || e.type === "Warning") && eventMatches(e, words));
  const setWarnings = (on: boolean) => setChoice({ ...mine, warnings: on });
  const setText = (text: string) => setChoice({ ...mine, text });
  const showAll = () => setChoice({ id, warnings: false, text: "" });

  // z on the object's own page; in the pane beside a list, z is the list's.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (detailKeyOf(e) !== "z" || rootRef.current?.closest("[data-detail-pane]")) return;
      e.preventDefault();
      setChoice({ ...mine, warnings: !warningsOnly });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (error && !events) {
    return <QueryError error={error} onRetry={() => void refetch()} headings={{ failed: t("eventsTab.errorLoad") }} compact />;
  }

  const narrowed = all.length > 0 && filtered.length < all.length;
  const empty = !isLoading && filtered.length === 0;
  const emptyText = all.length > 0
    ? (warningsOnly && !words.length ? t("eventsTab.noWarnings") : t("resourceList.noMatch", { query: mine.text.trim() }))
    : t(owner ? "eventsTab.noEventsOwned" : "eventsTab.noEventsForThis");
  const emptyAction = all.length > 0 && <Button size="sm" className="mt-2" onClick={showAll}>{t("eventsTab.showAll", { count: all.length })}</Button>;

  return (
    <div ref={rootRef} className="kg-card-flat overflow-hidden">
      {all.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
          <button
            type="button"
            onClick={() => setWarnings(!warningsOnly)}
            aria-pressed={warningsOnly}
            aria-keyshortcuts={KEY_HINTS.z.aria}
            title={t("eventsTab.warningsOnlyTitle", { key: KEY_HINTS.z.label })}
            disabled={warningCount === 0 && !warningsOnly}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs disabled:opacity-50",
              warningsOnly ? "border-status-warning bg-status-warning-muted text-status-warning" : "border-border text-content-secondary hover:border-status-warning",
            )}
          >
            <AlertTriangle className="size-3.5" aria-hidden />
            {t("eventsTab.warningsOnly", { count: warningCount })}
          </button>
          <SearchInput
            value={mine.text}
            onChange={setText}
            placeholder={t("eventsTab.filterPlaceholder")}
            aria-label={t("eventsTab.filterLabel")}
            wrapperClassName="min-w-0 max-w-xs flex-1"
          />
          {narrowed && <span className="text-xs text-content-tertiary" role="status">{t("eventsTab.shownOf", { shown: filtered.length, total: all.length })}</span>}
        </div>
      )}
      {isLoading && (
        <div className="py-8 text-center text-content-tertiary text-sm">
          <Loader2 className="w-4 h-4 animate-spin mx-auto mb-2" /> {t("eventsTab.loadingEvents")}
        </div>
      )}
      {/* Narrower than the medium width (a phone), each event is a stacked row: the table's
          Reason and Message would be cut off past the card's edge. */}
      <ul className="divide-y divide-border @md:hidden" aria-label={t("eventsTab.resourceEvents")}>
        {filtered.map((e: KubeEvent) => (
          <li key={e.deduplicationKey} className={cn("space-y-1 px-3 py-2 text-xs", rowLook(e, eventEnhancedColors))}>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <EventTime e={e} />
              <EventType e={e} enhanced={eventEnhancedColors} />
              <EventReason e={e} enhanced={eventEnhancedColors} />
            </div>
            <p className={cn("break-words", messageTone(e))}>{e.message}</p>
            {owner && <div className="text-content-secondary"><EventObject e={e} kind={kind} name={name} /></div>}
          </li>
        ))}
        {empty && <li className="py-8 text-center text-content-tertiary text-xs">{emptyText}{emptyAction && <div>{emptyAction}</div>}</li>}
      </ul>
      <table className="hidden w-full text-sm @md:table" role="table" aria-label={t("eventsTab.resourceEvents")}>
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className="py-2 px-3 text-left text-xs font-medium text-content-tertiary">{t("eventsTab.time")}</th>
            <th scope="col" className="py-2 px-3 text-left text-xs font-medium text-content-tertiary">{t("common.type")}</th>
            {owner && <th scope="col" className="py-2 px-3 text-left text-xs font-medium text-content-tertiary">{t("eventsTab.object")}</th>}
            <th scope="col" className="py-2 px-3 text-left text-xs font-medium text-content-tertiary">{t("common.reason")}</th>
            <th scope="col" className="py-2 px-3 text-left text-xs font-medium text-content-tertiary">{t("common.message")}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {filtered.map((e: KubeEvent) => (
            <tr key={e.deduplicationKey} className={cn("transition-colors", rowLook(e, eventEnhancedColors))}>
              {/* A warning row's border and badge say so; its text keeps the contrast of the others. */}
              <td className="py-2 px-3">
                <EventTime e={e} />
              </td>
              <td className="py-2 px-3">
                <EventType e={e} enhanced={eventEnhancedColors} />
              </td>
              {owner && (
                <td className="py-2 px-3 text-xs text-content-secondary">
                  <EventObject e={e} kind={kind} name={name} />
                </td>
              )}
              <td className="py-2 px-3">
                <EventReason e={e} enhanced={eventEnhancedColors} />
              </td>
              <td className={cn("py-2 px-3 text-xs", messageTone(e))}>
                {e.message}
              </td>
            </tr>
          ))}
          {empty && (
            <tr>
              <td colSpan={owner ? 5 : 4} className="py-8 text-center text-content-tertiary text-xs">{emptyText}{emptyAction && <div>{emptyAction}</div>}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
});

/** A row's tint and edge: a warning's, with Settings › Colors › Enhanced event colors. */
function rowLook(e: KubeEvent, enhanced: boolean): string {
  return enhanced
    ? cn(typeRowBg[e.type], "hover:bg-surface-inset/60", e.type === "Warning" && "border-l-2 border-l-status-warning")
    : "hover:bg-surface-inset";
}

/** A warning's message reads a step stronger than a normal event's. */
const messageTone = (e: KubeEvent) => (e.type === "Warning" ? "text-content-secondary" : "text-content-tertiary");

function EventTime({ e }: { e: KubeEvent }) {
  return (
    <time className="font-mono text-xs text-content-tertiary" dateTime={e.lastSeen} title={formatDateTime(e.lastSeen, { seconds: true })}>
      {formatAge(e.lastSeen)}
    </time>
  );
}

function EventType({ e, enhanced }: { e: KubeEvent; enhanced: boolean }) {
  const badge = enhanced ? typeBadge[e.type] : undefined;
  if (badge) {
    const Icon = badge.icon;
    return (
      <span className={cn("inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-xs font-semibold", badge.bg, badge.text)}>
        <Icon className="w-3 h-3" aria-hidden />
        {eventTypeText(e.type)}
      </span>
    );
  }
  return <span className={cn("text-xs font-medium", typeColor[e.type] || "text-content-secondary")}>{eventTypeText(e.type)}</span>;
}

function EventReason({ e, enhanced }: { e: KubeEvent; enhanced: boolean }) {
  return (
    <span className={cn("text-xs font-medium", enhanced ? (reasonColor[e.reason] || "text-content-secondary") : "text-content-secondary")}>
      {e.reason}
      {/* The count says how often it happened: it stays with the colors off. */}
      {e.count != null && e.count > 1 && (
        <span className="ml-1.5 inline-flex items-center justify-center px-1 py-px rounded-full bg-surface-inset text-xs text-content-tertiary font-mono tabular-nums">
          ×{e.count}
        </span>
      )}
    </span>
  );
}