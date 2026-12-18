// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The timeline: what happened in the cluster, newest first, in one list.
 * The changes people and tools made (internal/changes), Kubernetes events,
 * and containers that stopped. A bulk change comes folded into one row
 * (api.TimelineGroup). Pods and workloads link to their logs at the time.
 * What is broken right now is the Overview's.
 */
import { AlertTriangle, ScrollText } from "lucide-react";
import { Fragment, memo, useCallback, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";

import { helmChangeHref } from "@/components/changes/change-href";
import { ActionPill, byText, ChangeFields } from "@/components/changes/ChangeFields";
import { ChangeMeta } from "@/components/changes/ChangeMeta";
import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { formatLogTime } from "@/components/logs/log-time";
import { QueryError } from "@/components/shared/QueryError";
import { Select } from "@/components/ui";
import { MiddleTruncate } from "@/components/ui/MiddleTruncate";
import { useAllowedNamespaces, usePods } from "@/hooks/kube-query/resource-hooks";
import { type ChangesData, type HistoryState, useChanges } from "@/hooks/observability/useChanges";
import { type TimelineEntry, useTimeline } from "@/hooks/observability/useTimeline";
import { useIsMobile } from "@/hooks/ui/useIsMobile";
import { useScopedHref } from "@/hooks/ui/useScopedHref";
import { useBoolSearchParam, useSearchParam } from "@/hooks/useSearchParam";
import { sentenceGap, t } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { ALL_RECORDS, automaticSinceText, changeAgo, changeWhen, partlyText, recordsNothing, recordsRead, unreadText, unrecordedText } from "@/lib/change-history";
import { formatWhen } from "@/lib/change-text";
import { joinWords } from "@/lib/kinds-text";
import { entryDetail, entryLogsHref, entryText, entryTitle, kindPlural, reasonParts, sourcesMissing, sourcesText } from "@/lib/timeline-text";
import { cn, formatAge, formatClockTime, formatNumber } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

const WINDOWS = ["1h", "6h", "24h", "168h"] as const;
type Show = "all" | "changes" | "events" | "warnings";

const chip = (on: boolean) => cn(
  "kg-badge text-[0.6875rem] cursor-pointer transition-colors",
  on ? "bg-accent-muted text-accent ring-1 ring-accent/30" : "bg-surface-inset text-content-tertiary hover:text-content-secondary",
);

/** A stable key: a change's ID, or the entry's source, time and object. */
const entryKey = (e: TimelineEntry) =>
  e.change ? `change/${e.change.id}` : `${e.source}/${e.timestamp}/${e.resource?.kind}/${e.resource?.namespace}/${e.resource?.name}/${e.title}/${e.detail}`;

/** Each entry's row key; two events can match in everything, so repeats get a number. */
function rowKeys(entries: readonly TimelineEntry[]): WeakMap<TimelineEntry, string> {
  const seen = new Map<string, number>();
  const keys = new WeakMap<TimelineEntry, string>();
  for (const e of entries) {
    const k = entryKey(e);
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    keys.set(e, n ? `${k}#${n}` : k);
  }
  return keys;
}

/** Names a folded run shows in its row before "+2,998". */
const PREVIEW_NAMES = 1;
/** Names its panel lists until "Show all". */
const SHOWN_NAMES = 300;

/** A run of entries about more than one object: a bulk delete, or the same event on many pods. */
const manyObjects = (e: TimelineEntry) => (e.group?.names.length ?? 0) > 1;

/** Who made a change, or the component that reported an event. */
const byLine = (e: TimelineEntry) => (e.change ? byText(e.change) : e.actor ? t("timeline.reportedBy", { actor: e.actor }) : "");

/** When a run began and ended ("From Oct 6, 2026, 06:49:08 to 06:49:48"), or when the entry happened. */
function whenText(e: TimelineEntry, hour12: boolean): string {
  const at = e.change ? changeWhen(e.change, hour12) : formatWhen(e.timestamp, hour12);
  if (!e.group || e.group.since === e.timestamp) return at;
  const from = new Date(e.group.since);
  const to = new Date(e.timestamp);
  const sameDay = from.toDateString() === to.toDateString();
  return t("timeline.group.range", { from: formatWhen(e.group.since, hour12), to: sameDay ? formatClockTime(to, hour12) : at });
}

/**
 * What the Timeline says it holds: KubeGlass's record, and the cluster's
 * own once read, the kinds KubeGlass doesn't record in namespace (or
 * anywhere, with none), and across namespaces those it records in some
 * namespaces only.
 */
function introText(since: string, history: HistoryState | undefined, recording: ChangesData | undefined, namespace: string | undefined): string {
  const unrecorded = unrecordedText(recording?.unrecorded ?? [], recording, namespace);
  if (recordsNothing(recording)) return t("timeline.introEventsOnly") + sentenceGap() + unrecorded;
  return [recordedIntro(since, history), unrecorded, namespace ? "" : partlyText(recording, history)].filter(Boolean).join(sentenceGap());
}

function recordedIntro(since: string, history: HistoryState | undefined): string {
  if (!since) return t("timeline.introNoChanges");
  const ago = formatAge(since);
  switch (recordsRead(history, ALL_RECORDS)) {
    case "read":
      return t("timeline.introHistory", { ago });
    case "reading":
      return t("timeline.introReading", { ago });
    case "unread":
      return t("timeline.introHistory", { ago }) + sentenceGap() + t("changes.noteUnread", { records: unreadText(history) });
  }
  return t("timeline.introRecorded", { ago });
}

/** An event's reason with how many times it happened, "BackOff ×14"; nothing for a change. */
function reasonText(e: TimelineEntry): string {
  // A change that stands for several updates says how many.
  if (e.change) return e.count > 1 ? t("timeline.timesShort", { count: e.count }) : "";
  return e.count > 1 && !e.group ? `${entryTitle(e)} ${t("timeline.timesShort", { count: e.count })}` : entryTitle(e);
}

/** An event's reason, free to wrap between its words: "FailedGet<wbr>ResourceMetric". */
function Reason({ text }: { text: string }) {
  return <>{reasonParts(text).map((part, i) => <Fragment key={i}>{i > 0 && <wbr />}{part}</Fragment>)}</>;
}

/** The first names of a run's objects, and how many more there are. */
function NamesPreview({ entry }: { entry: TimelineEntry }) {
  const names = entry.group?.names ?? [];
  const deleted = entry.change?.action === "deleted";
  return (
    <>
      <span className={cn("truncate font-mono text-content-secondary", deleted && "line-through")} title={names.slice(0, 20).join(", ")}>
        {names.slice(0, PREVIEW_NAMES).join(", ")}
      </span>
      {names.length > PREVIEW_NAMES && (
        <span className="shrink-0 text-xs tabular-nums text-content-tertiary" title={t("timeline.group.andMore", { count: names.length - PREVIEW_NAMES })}>
          {t("timeline.group.more", { count: names.length - PREVIEW_NAMES })}
        </span>
      )}
    </>
  );
}

/** The page of the object an entry is about: a Helm change's release, and none for an object that was deleted. */
function entryHref(e: TimelineEntry): string | undefined {
  const r = e.resource;
  if (!r || e.change?.action === "deleted") return undefined;
  return (e.change && helmChangeHref(e.change)) ?? hrefFor({ kind: r.kind, namespace: r.namespace || undefined, name: r.name });
}

/**
 * The object's name on a phone, cut in the middle as in the wide table so
 * a pod's suffix stays, and a link to the object as the wide Object column
 * is: the name opens the object, the rest of the row the entry's panel.
 */
function PhoneName({ entry: e }: { entry: TimelineEntry }) {
  const scoped = useScopedHref();
  const text = e.resource?.name ?? entryTitle(e);
  const href = entryHref(e);
  // 24 px tall for a finger (WCAG 2.5.8), without making the row taller.
  return href
    ? <Link to={scoped(href)} className="-my-0.5 min-w-0 py-0.5 font-mono text-[0.8125rem] leading-5 text-content-link" title={text}><MiddleTruncate text={text} /></Link>
    : <span className={cn("min-w-0 font-mono text-[0.8125rem] text-content", e.change?.action === "deleted" && "line-through")} title={text}><MiddleTruncate text={text} /></span>;
}

/** Whether a pod is gone, once the pods are known. */
type PodGone = (namespace: string, name: string) => boolean;

/** The link to the logs around the time an entry happened, as the row's panel shows it. */
function LogsLink({ entry, hour12, podGone }: { entry: TimelineEntry; hour12: boolean; podGone?: PodGone }) {
  const scoped = useScopedHref();
  const href = entryLogsHref(entry, podGone);
  if (!href) return null;
  return (
    <Link to={scoped(href)} className="inline-flex items-center gap-1 text-xs text-content-link hover:underline">
      <ScrollText className="size-3.5" aria-hidden />
      {t("timeline.logsAt", { time: formatLogTime(entry.timestamp, { hour12 }) })}
    </Link>
  );
}

/** Under a folded run: what it comes to, the newest change's fields, and every object it touched. */
const RunDetails = memo(function RunDetails({ entry, hour12 }: { entry: TimelineEntry; hour12: boolean }) {
  const [all, setAll] = useState(false);
  const g = entry.group!;
  const r = entry.resource!;
  const c = entry.change;
  const names = all ? g.names : g.names.slice(0, SHOWN_NAMES);
  const linked = c?.action !== "deleted";
  const scoped = useScopedHref();
  return (
    <div className="space-y-2">
      <p className="text-xs text-content-secondary">{entryText(entry)}</p>
      {c?.action === "updated" && (c.fields?.length ?? 0) > 0 && (
        <div>
          <p className="mb-1 text-[0.6875rem] text-content-tertiary">{t("timeline.group.newest", { name: c.name })}</p>
          <ChangeFields change={c} />
        </div>
      )}
      {g.names.length > 1 && (
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the list scrolls, and deleted objects have no links to tab to, so it takes focus for the keyboard to scroll it (WCAG 2.1.1)
        <ul tabIndex={0} aria-label={kindPlural(r.kind)} className="flex max-h-40 flex-wrap gap-x-3 gap-y-1 overflow-y-auto font-mono text-xs text-content-secondary">
          {names.map((name) => {
            const href = linked ? hrefFor({ kind: r.kind, namespace: r.namespace || undefined, name }) : undefined;
            return (
              <li key={name}>
                {href ? <Link to={scoped(href)} className="hover:text-accent hover:underline">{name}</Link> : name}
              </li>
            );
          })}
        </ul>
      )}
      {names.length < g.names.length && (
        <button type="button" className="text-xs text-content-link hover:underline" onClick={() => setAll(true)}>
          {t("timeline.group.showAll", { count: g.names.length })}
        </button>
      )}
      <p className="text-[0.6875rem] text-content-tertiary">{[byLine(entry), whenText(entry, hour12)].filter(Boolean).join(" · ")}</p>
    </div>
  );
});

/** Under a row: the change's fields or the event's whole message, who and when, and the logs at that time. */
const EntryDetails = memo(function EntryDetails({ entry: e, hour12, podGone }: { entry: TimelineEntry; hour12: boolean; podGone?: PodGone }) {
  if (e.group) return <RunDetails entry={e} hour12={hour12} />;
  return (
    <div className="space-y-2">
      {e.change ? <ChangeFields change={e.change} /> : <p className="whitespace-pre-wrap break-words text-xs text-content-secondary">{entryDetail(e)}</p>}
      {e.change ? (
        <ChangeMeta change={e.change} extra={[changeWhen(e.change, hour12)]} />
      ) : (
        <p className="text-[0.6875rem] text-content-tertiary">
          {[e.count > 1 ? t("timeline.times", { count: e.count }) : "", byLine(e), formatWhen(e.timestamp, hour12)].filter(Boolean).join(" · ")}
        </p>
      )}
      <LogsLink entry={e} hour12={hour12} podGone={podGone} />
    </div>
  );
});

/** The pill that says what kind of entry it is. */
function KindPill({ entry }: { entry: TimelineEntry }) {
  if (entry.change) return <ActionPill action={entry.change.action} kind={entry.change.kind} rollbackTo={entry.change.rollbackTo} />;
  const warn = entry.severity !== "info";
  return (
    <span className={cn("kg-badge text-[0.625rem]", warn ? "bg-status-warning-muted text-status-warning" : "bg-surface-inset text-content-tertiary")}>
      {entry.source === "pod-transition" ? t("timeline.stopped") : warn ? t("timeline.warning") : t("timeline.event")}
    </span>
  );
}

/** The most entries the page asks for, the server's maximum. */
const TIMELINE_LIMIT = 1000;

export default function TimelinePage() {
  const curNs = useAppStore((s) => s.currentNamespace);
  const picked = curNs && curNs !== "all" ? curNs : undefined;
  // Every namespace is the allowed ones when the cluster is limited to some, as in the lists.
  const allowed = useAllowedNamespaces();
  // The namespaces a link names (a project's, an application's), over the
  // top bar's: this page's own parameter, since ?ns= is the app's one namespace.
  const [linkedParam, setLinkedParam] = useSearchParam("namespaces");
  const linked = useMemo(() => {
    const names = linkedParam.split(",").map((n) => n.trim()).filter(Boolean);
    return allowed.length > 0 ? names.filter((n) => allowed.includes(n)) : names;
  }, [linkedParam, allowed]);
  const namespace = linked.length > 0 ? undefined : picked;
  const hour12 = useAppStore((s) => s.timeFormat === "12h");
  const [showParam, setShow] = useSearchParam("show");
  const show: Show = showParam === "changes" || showParam === "events" || showParam === "warnings" ? showParam : "all";
  const [windowParam, setWindow] = useSearchParam("window");
  const window = (WINDOWS as readonly string[]).includes(windowParam) ? windowParam : "6h";
  const [automatic, setAutomatic] = useBoolSearchParam("automatic");
  const { data, isLoading, error, refetch } = useTimeline({ namespace, namespaces: linked.length > 0 ? linked : allowed, window, automatic, limit: TIMELINE_LIMIT, show: show === "all" ? undefined : show });
  // Which kinds KubeGlass records changes to here, which the timeline's answer doesn't say.
  const recording = useChanges({ namespace, limit: 1 });
  // Logs are offered for pods that are still there; a deleted pod's link would lead nowhere.
  const { data: pods } = usePods(namespace);
  const podNames = useMemo(() => (pods ? new Set(pods.map((p) => `${p.metadata.namespace ?? ""}/${p.metadata.name}`)) : undefined), [pods]);
  const podGone = useCallback<PodGone>((ns, name) => !!podNames && !podNames.has(`${ns}/${name}`), [podNames]);

  // The server picks what show asks for before it cuts the list; this is
  // for the moment the previous answer stays on screen.
  const entries = useMemo(() => {
    const all = data?.entries ?? [];
    if (show === "changes") return all.filter((e) => e.source === "change");
    if (show === "events") return all.filter((e) => e.source === "event");
    if (show === "warnings") return all.filter((e) => e.severity !== "info");
    return all;
  }, [data, show]);

  const keys = useMemo(() => rowKeys(entries), [entries]);
  const isMobile = useIsMobile();
  const navigate = useNavigate();
  const scoped = useScopedHref();
  const columns = useMemo<TableColumn<TimelineEntry>[]>(() => [
    // A phone shows the first column and the time: the object, and what happened to it under its name.
    ...(isMobile ? [{
      key: "event", width: "minmax(0, 1fr)", label: t("timeline.object"),
      render: (e: TimelineEntry) => (
        <span className="block min-w-0 py-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <KindPill entry={e} />
            {manyObjects(e) ? <NamesPreview entry={e} /> : <PhoneName entry={e} />}
          </span>
          {/* Across namespaces, its namespace too, as the wide table's badge says. */}
          <span className="block truncate text-xs text-content-tertiary">{[e.resource?.kind, !namespace && e.resource?.namespace, reasonText(e), entryText(e)].filter(Boolean).join(" · ")}</span>
        </span>
      ),
      sortValue: (e: TimelineEntry) => e.resource?.name ?? entryTitle(e),
      searchValue: (e: TimelineEntry) => `${e.resource?.kind ?? ""} ${e.resource?.name ?? ""} ${entryTitle(e)} ${entryText(e)} ${e.group?.names.join(" ") ?? ""}`,
    }] : []),
    {
      key: "time", width: "6rem", mobile: true, priority: 1, label: t("timeline.when"),
      render: (e) => <span className="text-xs text-content-tertiary" title={whenText(e, hour12)}>{e.change?.timeEstimated ? changeAgo(e.change) : t("timeline.ago", { ago: formatAge(e.timestamp) })}</span>,
      sortValue: (e) => e.timestamp,
    },
    {
      // Reasons wrap between their words rather than lose their ends.
      key: "what", width: "minmax(10rem, 1.5fr)", priority: 1, label: t("timeline.what"), wrap: true,
      render: (e) => (
        <span className="flex min-w-0 items-baseline gap-2">
          <KindPill entry={e} />
          {e.change && e.count > 1 && (
            <span className="text-xs tabular-nums text-content-tertiary" title={t("changes.updates", { count: e.count })}>{t("timeline.timesShort", { count: e.count })}</span>
          )}
          {!e.change && (
            <span className="min-w-0 text-xs text-content-secondary">
              <Reason text={entryTitle(e)} />
              {e.count > 1 && !e.group && (
                <span className="ml-1 tabular-nums text-content-tertiary" title={t("timeline.times", { count: e.count })}>{t("timeline.timesShort", { count: e.count })}</span>
              )}
            </span>
          )}
        </span>
      ),
      sortValue: (e) => entryTitle(e),
      searchValue: (e) => `${e.source} ${entryTitle(e)} ${e.severity}`,
    },
    {
      key: "object", width: "minmax(16rem, 2fr)", priority: 1, label: t("timeline.object"),
      render: (e) => {
        const r = e.resource;
        if (!r) return <span className="text-content-tertiary">–</span>;
        const href = entryHref(e);
        return (
          <span className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-[0.6875rem] text-content-tertiary">{r.kind}</span>
            {manyObjects(e)
              ? <NamesPreview entry={e} />
              : href
                // Cut in the middle, so a pod's suffix stays.
                ? <Link to={scoped(href)} className="min-w-0 font-mono text-content hover:text-accent" title={r.name}><MiddleTruncate text={r.name} /></Link>
                : <span className={cn("min-w-0 font-mono text-content-secondary", e.change?.action === "deleted" && "line-through")} title={r.name}><MiddleTruncate text={r.name} /></span>}
            {!namespace && r.namespace && <span className="kg-badge shrink-0 bg-surface-inset font-mono text-[0.625rem] text-content-tertiary">{r.namespace}</span>}
          </span>
        );
      },
      sortValue: (e) => `${e.resource?.kind}/${e.group?.names[0] ?? e.resource?.name}`,
      searchValue: (e) => `${e.resource?.kind ?? ""} ${e.group?.names.join(" ") ?? e.resource?.name ?? ""} ${e.resource?.namespace ?? ""}`,
    },
    {
      key: "detail", width: "minmax(14rem, 2.5fr)", priority: 2, label: t("timeline.detail"),
      render: (e) => <span className="block truncate text-xs text-content-secondary" title={entryText(e)}>{entryText(e)}</span>,
      searchValue: (e) => `${entryText(e)} ${(e.change?.fields ?? []).map((f) => f.path).join(" ")}`,
    },
    {
      key: "by", width: "minmax(8rem, 1fr)", priority: 3, label: t("timeline.by"),
      render: (e) => {
        const c = e.change;
        if (!c) return e.actor ? <span className="font-mono text-xs text-content-tertiary" title={e.actor}>{e.actor}</span> : <span className="text-content-tertiary">–</span>;
        return c.user
          ? <span className="text-xs text-content">{c.user}{c.manager && <span className="ml-1 font-mono text-content-tertiary">{c.manager}</span>}</span>
          : <span className="font-mono text-xs text-content-tertiary" title={c.manager}>{c.manager ?? "–"}</span>;
      },
      sortValue: (e) => e.change?.user ?? e.change?.manager ?? e.actor ?? "",
      searchValue: (e) => [e.change?.user, e.change?.manager, e.actor].filter(Boolean).join(" "),
    },
  ], [namespace, hour12, isMobile, scoped]);

  // l, as in k9s: the logs around the time of the row's event or change; o
  // opens the object the row is about, which Enter (it opens the row's
  // details) doesn't.
  const entryKeys = useCallback((ev: KeyboardEvent, row: TimelineEntry | undefined) => {
    if ((ev.key !== "l" && ev.key !== "o") || ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey || !row) return false;
    const href = ev.key === "l" ? entryLogsHref(row, podGone) : manyObjects(row) ? undefined : entryHref(row);
    if (!href) return false;
    ev.preventDefault();
    void navigate(scoped(href));
    return true;
  }, [navigate, podGone, scoped]);

  if (error && !data) return <QueryError error={error} onRetry={() => void refetch()} headings={{ failed: t("timeline.errorLoad") }} />;

  const since = data?.changesSince && !data.changesSince.startsWith("0001") ? data.changesSince : "";
  // What of events and containers that stopped couldn't be read: an empty list then isn't "nothing happened".
  const unread = sourcesText(data?.sources);
  const missing = show !== "changes" && sourcesMissing(data?.sources);
  const toolbar = (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <div className="flex items-center gap-px rounded-md bg-surface-inset p-px" role="group" aria-label={t("timeline.showLabel")}>
        {(["all", "changes", "events", "warnings"] as const).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={show === s}
            onClick={() => setShow(s === "all" ? "" : s)}
            className={cn("rounded-[5px] px-2 py-0.5 text-[0.6875rem] font-medium", show === s ? "bg-surface-elevated text-content shadow-sm" : "text-content-tertiary hover:text-content-secondary")}
          >
            {t(`timeline.show.${s}`)}
          </button>
        ))}
      </div>
      <Select
        value={window}
        onChange={(v) => setWindow(v === "6h" ? "" : v)}
        aria-label={t("timeline.windowLabel")}
        className="h-7 py-0 pl-2 pr-7 text-[0.6875rem]"
        options={WINDOWS.map((w) => ({ value: w, label: t(`timeline.window.${w}`) }))}
      />
      {(show === "all" || show === "changes") && (
        <button type="button" className={chip(automatic)} aria-pressed={automatic} onClick={() => setAutomatic(!automatic)}>
          {t("timeline.includeAutomaticChanges")}
        </button>
      )}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 animate-fade-in">
      <p className="text-xs text-content-tertiary">
        {/* Until the answer comes, nothing is known of what is recorded. */}
        {data ? [introText(since, data.changesHistory, recording.data, namespace), automatic ? automaticSinceText(data.changesAutomaticSince) : ""].filter(Boolean).join(sentenceGap()) : "\u00a0"}
      </p>
      {linked.length > 0 && (
        <p role="status" aria-label={t("timeline.linkedLabel")} className="flex flex-wrap items-center gap-2 text-xs text-content-secondary">
          <span>{t("timeline.inNamespaces", { namespaces: joinWords(linked) })}</span>
          <button type="button" onClick={() => setLinkedParam("")} className="text-content-link hover:underline">
            {picked ? t("timeline.showPickedInstead", { namespace: picked }) : t("timeline.showEveryNamespace")}
          </button>
        </p>
      )}
      {data && data.total > data.entries.length && (
        <p className="flex items-start gap-1.5 text-xs text-content-secondary">
          <AlertTriangle className="mt-px size-3.5 shrink-0 text-status-warning" aria-hidden />
          <span>{t("timeline.newestOf", { shown: formatNumber(data.entries.length), total: formatNumber(data.total) })}</span>
        </p>
      )}
      {unread && (
        <p className="flex items-start gap-1.5 text-xs text-content-secondary">
          <AlertTriangle className="mt-px size-3.5 shrink-0 text-status-warning" aria-hidden />
          <span>{unread}</span>
        </p>
      )}
      <DataTable<TimelineEntry>
        tableId="timeline"
        columns={columns}
        data={entries}
        filterKey={`${show}\n${window}\n${automatic}`}
        defaultSort={{ column: "" }}
        isLoading={isLoading}
        rowKey={(e) => keys.get(e) ?? entryKey(e)}
        rowTone={(e) => (e.severity === "error" ? "error" : e.severity === "warning" && !e.change ? "warn" : undefined)}
        toolbar={toolbar}
        renderExpandedRow={(e) => <EntryDetails entry={e} hour12={hour12} podGone={podGone} />}
        rowActions={(e) => {
          const href = entryLogsHref(e, podGone);
          if (!href) return null;
          const label = t("timeline.logsAt", { time: formatLogTime(e.timestamp, { hour12 }) });
          return (
            <Link to={scoped(href)} className="kg-list-action kg-list-action-icon" aria-label={label} title={`${label} (l)`}>
              <ScrollText className="size-3.5" aria-hidden />
            </Link>
          );
        }}
        extraKeys={entryKeys}
        keyHints={[t("timeline.openKey"), t("timeline.logsKey")]}
        emptyMessage={show === "warnings" ? t(missing ? "timeline.noWarningsPartly" : "timeline.noWarnings") : t(missing ? "timeline.emptyPartly" : "timeline.empty")}
        filterPlaceholder={t("timeline.filter")}
        exportName="timeline"
      />
    </div>
  );
}
