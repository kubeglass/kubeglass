// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Audit log viewer - filterable, auto-refreshing table of recent mutating
 * operations captured by the audit middleware.
 */
import {
  CheckCircle2,
  CircleHelp,
  Loader2,
  PlayCircle,
  ScrollText,
  ShieldX,
  XCircle,
} from "lucide-react";
import { Fragment, memo, type Ref, useCallback, useMemo, useRef, useState } from "react";

import { DataFreshness } from "@/components/shared/DataFreshness";
import { EmptyState } from "@/components/shared/EmptyState";
import { Button, Select, ShareButton } from "@/components/ui";
import { InlineError } from "@/components/ui/InlineError";
import { MiddleTruncate } from "@/components/ui/MiddleTruncate";
import { SearchInput } from "@/components/ui/SearchInput";
import { VirtualList } from "@/components/virtual-list";
import { useClusterNameOf } from "@/hooks/cluster/useClusterName";
import { useIsInsideHub } from "@/hooks/cluster/useHubContext";
import { useContexts } from "@/hooks/kube-query";
import type { AuditEvent, AuditFilters } from "@/hooks/observability/useAuditLog";
import { useAuditEvents } from "@/hooks/observability/useAuditLog";
import { useIsMobile } from "@/hooks/ui/useIsMobile";
import { SERVER_SEARCH_DELAY_MS, useDraftSearchParam } from "@/hooks/useDraftSearchParam";
import { useSearchParam } from "@/hooks/useSearchParam";
import { t } from "@/i18n";
import { cn, formatAge } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
// Result badge

const resultConfig = {
  success: {
    icon: CheckCircle2,
    get label() { return t("auditLog.success"); },
    className: "bg-status-success-muted text-status-success",
  },
  failure: {
    icon: XCircle,
    get label() { return t("auditLog.failure"); },
    className: "bg-status-error-muted text-status-error",
  },
  denied: {
    icon: ShieldX,
    get label() { return t("auditLog.denied"); },
    className: "bg-status-warning-muted text-status-warning",
  },
  // A Helm operation that runs in the background: its start, and its end
  // when KubeGlass stopped before it did.
  accepted: {
    icon: PlayCircle,
    get label() { return t("auditLog.accepted"); },
    className: "bg-status-info-muted text-status-info",
  },
  unknown: {
    icon: CircleHelp,
    get label() { return t("auditLog.unknown"); },
    className: "bg-status-warning-muted text-status-warning",
  },
} as const;

export function ResultBadge({ result }: { result: string }) {
  const cfg = resultConfig[result as keyof typeof resultConfig] ?? resultConfig.failure;
  const Icon = cfg.icon;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium",
        cfg.className,
      )}
    >
      <Icon className="h-3 w-3" />
      {cfg.label}
    </span>
  );
}

// Action badge

/** Actions that remove or disrupt something stand out; the rest read as plain labels. */
const DISRUPTIVE = new Set(["delete", "drain", "evict", "terminate", "abort", "untaint"]);

function ActionBadge({ action }: { action: string }) {
  const cls = DISRUPTIVE.has(action) ? "bg-status-error-muted text-status-error" : "bg-surface-secondary text-content-secondary";
  const label = actionLabel(action);
  // shrink-0: beside a long name in a phone's row it keeps its width.
  return (
    <span className={cn("w-fit max-w-full shrink-0 truncate rounded-full px-2 py-0.5 text-xs font-medium", cls)} title={label}>
      {label}
    </span>
  );
}

/** The actions the server records (internal/audit/describe.go), KubeGlass's own included. */
const actionOptions = [
  "create", "update", "patch", "delete", "apply_yaml", "scale", "restart", "rollback", "revert",
  "cordon", "uncordon", "drain", "cancel_drain", "evict", "taint", "untaint", "debug",
  "suspend", "resume", "trigger", "sync", "refresh", "terminate", "promote", "abort", "retry",
  "upload", "upload_check", "mkdir", "exec", "port_forward",
];
const KNOWN_ACTIONS = new Set(actionOptions);
const resultOptions = Object.keys(resultConfig) as (keyof typeof resultConfig)[];

/** An action in words; one this build doesn't know, as the server spells it. */
function actionLabel(action: string): string {
  return KNOWN_ACTIONS.has(action) ? t(`auditLog.actions.${action}`) : action;
}

/**
 * The columns of the header, the rows and the skeleton: time, action,
 * object, cluster, user, result, duration. The cluster and the user take
 * room as the object does: context names are long and differ at the end,
 * and users are often email addresses.
 */
const COLUMNS = "grid-cols-[72px_100px_minmax(6rem,1fr)_minmax(7rem,0.8fr)_minmax(7.5rem,0.7fr)_80px_64px]";

/** The cluster filter's value for every cluster's events. */
const ALL_CLUSTERS = "all";

const FilterBar = memo(function FilterBar({
  filters,
  onChange,
  search,
  onSearch,
  cluster,
  clusters,
  onClusterChange,
  searchRef,
  clusterRef,
}: {
  filters: AuditFilters;
  onChange: (next: AuditFilters) => void;
  /** What the search box shows; the address, and the request, follow once typing rests. */
  search: string;
  onSearch: (search: string) => void;
  /** The cluster picked, or ALL_CLUSTERS. */
  cluster: string;
  /** Each cluster's context, and the name it is shown by. */
  clusters: { value: string; label: string }[];
  onClusterChange: (cluster: string) => void;
  searchRef: Ref<HTMLInputElement>;
  clusterRef: Ref<HTMLSelectElement>;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      {/* Free-text search across user + resource */}
      <SearchInput
        ref={searchRef}
        value={search}
        onChange={onSearch}
        placeholder={t("auditLog.filterUserOrResource")}
        aria-label={t("auditLog.filterUserOrResource")}
        wrapperClassName="w-56"
      />

      {/* Action filter */}
      <Select
        aria-label={t("auditLog.filterByAction")}
        value={filters.action ?? ""}
        onChange={(v) => onChange({ ...filters, action: v || undefined })}
        options={[
          { value: "", label: t("auditLog.allActions") },
          ...actionOptions.map((a) => ({ value: a, label: actionLabel(a) })),
        ]}
      />

      {/* Cluster filter: one log holds every cluster's changes. */}
      <Select
        ref={clusterRef}
        aria-label={t("auditLog.filterByCluster")}
        value={cluster}
        onChange={onClusterChange}
        options={[
          ...clusters,
          { value: ALL_CLUSTERS, label: t("auditLog.allClusters") },
        ]}
      />

      {/* Result filter */}
      <Select
        aria-label={t("auditLog.filterByResult")}
        value={filters.result ?? ""}
        onChange={(v) => onChange({ ...filters, result: v || undefined })}
        options={[
          { value: "", label: t("auditLog.allResults") },
          ...resultOptions.map((r) => ({ value: r, label: resultConfig[r].label })),
        ]}
      />
    </div>
  );
});

// Event row

const EventRow = memo(function EventRow({ event, clusterName, stacked }: {
  event: AuditEvent;
  /** The name the event's cluster is shown by, as in the cluster switcher. */
  clusterName?: string;
  /** A phone's row: the user and result, the action and object, then when and where, each a line. */
  stacked?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const user = event.ActAsUser ? t("auditLog.userActingAs", { user: event.UserID || "-", as: event.ActAsUser }) : event.UserID || "-";

  const time = (
    <span className="shrink-0 text-content-tertiary text-xs tabular-nums">
      {formatAge(event.timestamp)}
    </span>
  );
  // Cut in the middle: pods of one workload differ at the end, in their hash.
  const objectName = event.Name ? `${event.Namespace ? `${event.Namespace}/` : ""}${event.Name}` : event.Resource;
  const object = (
    <span className="min-w-0 font-mono text-xs text-content-primary" title={objectName}>
      <MiddleTruncate text={objectName} />
    </span>
  );
  // None for a change to KubeGlass itself. Cut in the middle, as names differ at the end.
  const cluster = event.Context ? (
    <span className="min-w-0 text-xs text-content-secondary" title={event.Context}><MiddleTruncate text={clusterName || event.Context} /></span>
  ) : (
    <span className="text-xs text-content-tertiary" title={t("auditLog.noCluster")}>
      <span aria-hidden="true">-</span>
      <span className="sr-only">{t("auditLog.noCluster")}</span>
    </span>
  );
  // On a line of its own whom they acted as, which an email address would
  // push out of sight. Users differ at the end as much as at the start
  // (…:argocd-application-controller, …:argocd-applicationset-controller),
  // more than a cut in the middle of the column keeps: the names wrap.
  const who = (
    <span className="min-w-0 text-xs text-content-secondary" title={user}>
      <span className="block whitespace-normal break-words"><Wrapping text={event.UserID || "-"} /></span>
      {event.ActAsUser && <>{" "}<span className="block whitespace-normal break-words text-content-tertiary"><Wrapping text={t("auditLog.actingAs", { as: event.ActAsUser })} /></span></>}
    </span>
  );

  return (
    <div
      className={cn(
        "group border-b border-border last:border-b-0 transition-colors",
        expanded ? "bg-surface-secondary/60" : "hover:bg-surface-secondary/40",
      )}
    >
      <button
        type="button"
        className={cn("w-full text-left px-4 py-2.5 text-sm", stacked ? "flex flex-col gap-1" : cn("grid gap-3 items-center", COLUMNS))}
        onClick={() => setExpanded((p) => !p)}
        aria-expanded={expanded}
      >
        {stacked ? (
          <>
            <span className="flex min-w-0 items-start justify-between gap-2">{who}<ResultBadge result={event.Result} /></span>
            <span className="flex min-w-0 items-center gap-2"><ActionBadge action={event.Action} />{object}</span>
            <span className="flex min-w-0 items-center gap-1.5">{time}<span aria-hidden="true" className="text-xs text-content-tertiary">·</span>{cluster}</span>
          </>
        ) : (
          <>
            {time}
            <ActionBadge action={event.Action} />
            {object}
            {cluster}
            {who}
            <ResultBadge result={event.Result} />
            {/* Duration */}
            <span className="text-xs text-content-tertiary tabular-nums text-right">
              {event.Duration ? /* i18n-ignore */ `${(event.Duration / 1e6).toFixed(0)}ms` : "-"}
            </span>
          </>
        )}
      </button>

      {/* Expanded details */}
      {expanded && (
        <div className="px-4 pb-3 pt-1 grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-1 text-xs border-t border-border/50 bg-surface-secondary/40">
          <Detail label={t("auditLog.requestId")} value={event.RequestID} />
          <Detail label={t("auditLog.apiGroup")} value={event.APIGroup} />
          <Detail label={t("auditLog.resource")} value={event.Resource} />
          <Detail label={t("auditLog.userGroups")} value={event.UserGroups?.join(", ")} />
          <Detail label={t("auditLog.actAsUser")} value={event.ActAsUser} />
          <Detail label={t("auditLog.actAsGroups")} value={event.ActAsGroups?.join(", ")} />
          {event.ErrorMessage && (
            <div className="sm:col-span-2">
              <Detail label={t("common.error")} value={event.ErrorMessage} error />
            </div>
          )}
          {event.Details && Object.keys(event.Details).length > 0 && (
            <div className="sm:col-span-2 mt-1">
              <span className="text-content-tertiary font-medium">{t("common.details")}</span>
              <div className="mt-0.5 font-mono bg-surface-primary/60 rounded-lg p-2 space-y-0.5">
                {Object.entries(event.Details).map(([k, v]) => (
                  <div key={k}>
                    <span className="text-content-tertiary">{k}:</span>{" "}
                    <span className="text-content-primary">{v}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

/**
 * A user's name with places to wrap where it reads well: after each colon
 * of a service account's "system:serviceaccount:argocd:…", before an
 * email's @. Elsewhere it wraps where it must.
 */
function Wrapping({ text }: { text: string }) {
  return text.split(/(?<=:)|(?=@)/).map((part, i) => <Fragment key={i}>{i > 0 && <wbr />}{part}</Fragment>);
}

function Detail({
  label,
  value,
  error,
}: {
  label: string;
  value?: string;
  error?: boolean;
}) {
  if (!value) return null;
  return (
    <div>
      <span className="text-content-tertiary">{label}: </span>
      <span className={cn("text-content-primary", error && "text-status-error")}>
        {value}
      </span>
    </div>
  );
}

// Empty state

/**
 * No events: none match the filters, none on the cluster picked, or none
 * at all. Under a filter it says so, and on which cluster, with the way
 * back.
 */
function AuditEmptyState({ filtered, cluster, onClearFilters, onAllClusters }: {
  filtered: boolean;
  /** The name of the cluster picked, when the list is one cluster's. */
  cluster?: string;
  onClearFilters: () => void;
  onAllClusters: () => void;
}) {
  const icon = <ScrollText className="size-7 text-content-tertiary" />;
  if (filtered) {
    return <EmptyState icon={icon} title={cluster ? t("auditLog.noMatchOnCluster", { cluster }) : t("auditLog.noMatch")} action={{ label: t("common.clearFilters"), onClick: onClearFilters }} />;
  }
  if (cluster) {
    return (
      <EmptyState
        icon={icon}
        title={t("auditLog.noneOnCluster", { cluster })}
        description={t("auditLog.mutatingOperationsCreateUpdate")}
        action={{ label: t("auditLog.allClusters"), onClick: onAllClusters }}
      />
    );
  }
  return <EmptyState icon={icon} title={t("auditLog.noAuditEventsYet")} description={t("auditLog.mutatingOperationsCreateUpdate")} />;
}

// Main page

export default function AuditLogPage() {
  const isHub = useIsInsideHub();
  const [action, setAction] = useSearchParam("action", "");
  const [result, setResult] = useSearchParam("result", "");
  // The box shows each keystroke; the address, and the request, follow
  // once typing rests, and the box follows the address when it changes
  // from elsewhere (the command palette, back and forward).
  const { draft: search, setDraft: setSearch, committed } = useDraftSearchParam("q", SERVER_SEARCH_DELAY_MS);
  const q = committed.trim();
  // The tab sits in this cluster's Timeline, so it starts on this cluster's
  // changes; ?cluster= picks another, or all.
  const currentContext = useAppStore((s) => s.currentContext);
  const [clusterParam, setClusterParam] = useSearchParam("cluster", "");
  const cluster = clusterParam || currentContext;
  const { data: contexts } = useContexts();
  const nameOf = useClusterNameOf();
  // Seven columns don't fit a phone: each row is stacked there.
  const stacked = useIsMobile();
  const clusters = useMemo(() => {
    const names = (contexts ?? []).map((c) => c.name);
    for (const c of [currentContext, clusterParam]) if (c && c !== ALL_CLUSTERS && !names.includes(c)) names.push(c);
    return names.map((c) => ({ value: c, label: nameOf(c).name }));
  }, [contexts, currentContext, clusterParam, nameOf]);
  const handleCluster = useCallback((next: string) => setClusterParam(next === currentContext ? "" : next), [setClusterParam, currentContext]);

  const filters = useMemo<AuditFilters>(() => ({
    limit: 200,
    ...(action ? { action } : {}),
    ...(result ? { result } : {}),
    ...(q ? { q } : {}),
    ...(cluster && cluster !== ALL_CLUSTERS ? { context: cluster } : {}),
  }), [action, result, q, cluster]);

  const { data, isLoading, isError, refetch, dataUpdatedAt, hasNextPage, fetchNextPage, isFetchingNextPage } = useAuditEvents(filters);

  const handleFilterChange = useCallback((next: AuditFilters) => {
    setAction(next.action ?? "");
    setResult(next.result ?? "");
  }, [setAction, setResult]);
  const searchRef = useRef<HTMLInputElement>(null);
  const clusterRef = useRef<HTMLSelectElement>(null);
  // The action, result and search, and back to the current cluster's
  // events. The button goes with the empty state: focus moves to the search.
  const clearFilters = useCallback(() => {
    setAction("");
    setResult("");
    setSearch("");
    setClusterParam("");
    searchRef.current?.focus();
  }, [setAction, setResult, setSearch, setClusterParam]);

  // Newest first: the pages go back in time, and each is oldest first.
  const events = useMemo(
    () => (data?.pages ?? []).flatMap((page) => page.events.slice().reverse()),
    [data?.pages],
  );
  // How many match in the whole log, of which the pages hold the newest.
  const total = Math.max(data?.pages[0]?.total ?? 0, events.length);

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="shrink-0 border-b border-border bg-surface-primary px-3 sm:px-6 py-4">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-3">
            {!isHub && (
            <h1 className="text-xl font-semibold text-content">
              {t("auditLog.auditLog")}
            </h1>
            )}
            {!isHub && <p className="text-sm text-content-tertiary mt-0.5">{t("auditLog.trackMutatingOperationsPerformed")}</p>}
            {/* What a screen reader hears when the list changes: the count, not every row. */}
            <span role="status" className="text-xs text-content-tertiary tabular-nums">
              {data && (total > events.length ? t("auditLog.shownOfEvents", { shown: events.length, total }) : t("auditLog.n.event", { count: total }))}
            </span>
          </div>

          <div className="flex items-center gap-3">
            {isLoading && (
              <Loader2 className="h-4 w-4 animate-spin text-content-tertiary" />
            )}
            <DataFreshness dataUpdatedAt={dataUpdatedAt} />
            <ShareButton />
          </div>
        </div>

        <FilterBar filters={filters} onChange={handleFilterChange} search={search} onSearch={setSearch} cluster={cluster || ALL_CLUSTERS} clusters={clusters} onClusterChange={handleCluster} searchRef={searchRef} clusterRef={clusterRef} />
      </div>

      {/* Table header + event list. A phone stacks each row instead. */}
      <div className="flex-1 overflow-x-auto min-h-0">
      {/* The columns' least widths, the gaps and the padding: narrower, the list scrolls sideways. */}
      <div className={cn(!stacked && "min-w-[748px]")}>
      {/* Table header */}
      {!stacked && (
        <div className={cn("shrink-0 grid gap-3 px-4 py-2 text-xs font-medium text-content-tertiary border-b border-border bg-surface-secondary/50", COLUMNS)}>
          <span>{t("auditLog.time")}</span>
          <span>{t("auditLog.action")}</span>
          <span>{t("auditLog.resource")}</span>
          <span>{t("auditLog.cluster")}</span>
          <span>{t("auditLog.user")}</span>
          <span>{t("auditLog.result")}</span>
          <span className="text-right">{t("auditLog.duration")}</span>
        </div>
      )}

      {/* Event list */}
      <div className="flex-1 overflow-y-auto">
        {isError && (
          <InlineError
            message={t("auditLog.failedToLoadAudit")}
            detail={t("auditLog.theServerMayNot")}
            onRetry={() => void refetch()}
          />
        )}

        {isLoading && !events.length && (
          <div className="flex flex-col gap-1 px-4 py-3">
            {Array.from({ length: 8 }, (_, i) => (
              stacked ? (
                <div key={i} className="flex flex-col gap-1.5 py-2 animate-pulse" style={{ animationDelay: `${i * 60}ms` }}>
                  <div className="h-3.5 w-1/2 rounded bg-surface-inset" />
                  <div className="h-3.5 w-3/4 rounded bg-surface-inset" />
                </div>
              ) : (
                <div
                  key={i}
                  className={cn("grid gap-3 py-2 animate-pulse", COLUMNS)}
                  style={{ animationDelay: `${i * 60}ms` }}
                >
                  <div className="h-3.5 rounded bg-surface-inset" />
                  <div className="h-3.5 w-16 rounded bg-surface-inset" />
                  <div className="h-3.5 w-3/4 rounded bg-surface-inset" />
                  <div className="h-3.5 w-16 rounded bg-surface-inset" />
                  <div className="h-3.5 w-20 rounded bg-surface-inset" />
                  <div className="h-3.5 w-14 rounded bg-surface-inset" />
                  <div className="h-3.5 w-10 rounded bg-surface-inset ml-auto" />
                </div>
              )
            ))}
          </div>
        )}

        {!isLoading && !isError && events.length === 0 && (
          <AuditEmptyState
            filtered={!!action || !!result || !!q}
            cluster={filters.context && nameOf(filters.context).name}
            onClearFilters={clearFilters}
            onAllClusters={() => {
              setClusterParam(ALL_CLUSTERS);
              clusterRef.current?.focus();
            }}
          />
        )}

        {events.length > 0 && (
          <VirtualList<AuditEvent>
            items={events}
            estimateSize={44}
            renderItem={(event) => <EventRow key={event.seq} event={event} clusterName={event.Context ? nameOf(event.Context).name : undefined} stacked={stacked} />}
            getKey={(event) => event.seq}
            className="h-[calc(100vh-280px)] min-h-[300px]"
            ariaLabel={t("auditLog.auditLogEvents")}
          />
        )}
        {hasNextPage && events.length > 0 && (
          <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-2 text-xs text-content-tertiary">
            <span className="tabular-nums">{t("auditLog.newestOf", { shown: events.length, total })}</span>
            <Button size="xs" loading={isFetchingNextPage} onClick={() => void fetchNextPage()}>{t("auditLog.showOlder")}</Button>
          </div>
        )}
      </div>
      </div>
      </div>
    </div>
  );
}
