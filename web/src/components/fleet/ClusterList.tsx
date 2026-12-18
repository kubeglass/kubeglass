// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The clusters as rows: health, name, provider, version, nodes and
 * problems; for a cluster that doesn't answer, why and what to do. A row
 * opens to show that cluster's worst problems or the connection checks.
 */
import "@/components/data-list/data-list.css";

import { ChevronRight, Loader2, Pin, PinOff } from "lucide-react";
import { memo, type ReactNode, useEffect, useRef } from "react";
import { Link } from "react-router";

import { ClusterName } from "@/components/cluster/ClusterName";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";

import { ClusterDetails } from "./ClusterDetails";
import { ClusterMarkTags } from "./ClusterMarks";
import { type FleetRow, overviewHref, problemCounts, reasonText, type RowActions, STATE_DOT, stateLabel, unknownText } from "./fleetRows";

const COLUMNS = "grid-cols-[1.75rem_minmax(0,1fr)_auto] @3xl:grid-cols-[1.75rem_minmax(16rem,1.8fr)_minmax(5rem,0.5fr)_minmax(5rem,0.5fr)_minmax(4rem,0.4fr)_minmax(10rem,1.6fr)_6.5rem]";

/** Row actions show on hover and keyboard focus, as in the resource lists. */
const HOVER_ONLY = "opacity-0 transition-opacity group-hover/row:opacity-100 group-data-[focused]/row:opacity-100 focus-visible:opacity-100";

interface ClusterListProps {
  rows: FleetRow[];
  focused?: string;
  expanded: ReadonlySet<string>;
  onFocus: (name: string) => void;
  onToggle: (name: string) => void;
  actions: RowActions;
  /** Rendered in place of the rows when there are none. */
  empty?: ReactNode;
}

export const ClusterList = memo(function ClusterList({ rows, focused, expanded, onFocus, onToggle, actions, empty }: ClusterListProps) {
  return (
    <div role="table" aria-label={t("fleet.clusterList")} className="kg-list @container overflow-clip rounded-lg border border-border bg-surface">
      <div role="row" className={cn("sticky top-0 z-10 hidden items-center border-b border-border bg-surface-secondary text-xs font-medium text-content-secondary @3xl:grid", COLUMNS)}>
        {/* Its name as text, which axe and screen readers read in a header; an aria-label on a span they may not. */}
        <span role="columnheader"><span className="sr-only">{t("fleet.details")}</span></span>
        <span role="columnheader" className="px-2 py-2">{t("fleet.cluster")}</span>
        <span role="columnheader" className="px-2 py-2">{t("fleet.provider")}</span>
        <span role="columnheader" className="px-2 py-2">{t("fleet.version")}</span>
        <span role="columnheader" className="px-2 py-2">{t("fleet.nodes")}</span>
        <span role="columnheader" className="px-2 py-2">{t("fleet.problems")}</span>
        <span role="columnheader" className="sr-only">{t("fleet.actions")}</span>
      </div>
      {rows.length === 0 ? empty : rows.map((row) => (
        <ClusterRow
          key={row.name}
          row={row}
          focused={row.name === focused}
          open={expanded.has(row.name)}
          onFocus={onFocus}
          onToggle={onToggle}
          actions={actions}
        />
      ))}
    </div>
  );
});

interface ClusterRowProps {
  row: FleetRow;
  focused: boolean;
  open: boolean;
  onFocus: (name: string) => void;
  onToggle: (name: string) => void;
  actions: RowActions;
}

const ClusterRow = memo(function ClusterRow({ row, focused, open, onFocus, onToggle, actions }: ClusterRowProps) {
  const ref = useRef<HTMLDivElement>(null);
  const reason = row.state === "unreachable" || row.state === "signIn" || row.state === "slow" || row.state === "refused" ? reasonText(row) : undefined;
  const detailsId = `cluster-details-${row.name.replace(/[^\w-]/g, "_")}`;

  useEffect(() => {
    if (focused) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [focused]);

  const meta = [row.provider, row.version, row.nodes && t("fleet.nodesShort", { ready: row.nodes.ready, total: row.nodes.total })].filter(Boolean).join(" · ");

  return (
    <>
      <div
        ref={ref}
        role="row"
        tabIndex={-1}
        // The pointer marks the row it is over and leaves the cursor where the keys or a click put it, as in the resource lists.
        data-focused={focused || undefined}
        className={cn("kg-list-row group/row relative grid items-start border-b border-border/60 text-[0.8125rem] last:border-b-0", open && "border-b-0", COLUMNS)}
      >
        <div role="cell" aria-hidden className="flex justify-center pt-[0.6875rem] text-content-tertiary">
          <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />
        </div>

        <div role="cell" className="min-w-0 px-2 py-2">
          {/* The button covers the row (kg-list-link), so a click anywhere opens it. */}
          <button
            type="button"
            onClick={() => { onFocus(row.name); onToggle(row.name); }}
            onFocus={() => onFocus(row.name)}
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            className="kg-list-link flex max-w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-left"
          >
            {/* The name keeps its room; the tags after it wrap under it. */}
            <span className="flex min-w-0 max-w-full shrink-0 items-center gap-2">
              <span aria-hidden title={stateLabel(row)} className={cn("size-2 shrink-0 rounded-full", STATE_DOT[row.state])} />
              <ClusterName context={row.name} className="text-content" />
            </span>
            <span className="sr-only">, {stateLabel(row)}</span>
            {row.pinned && <Pin className="size-3 shrink-0 text-content-tertiary" aria-label={t("fleet.pinned")} />}
            {row.current && (
              <span className="shrink-0 rounded border border-border px-1 text-xs leading-4 text-content-secondary">{t("fleet.current")}</span>
            )}
            <ClusterMarkTags name={row.name} />
          </button>
          {/* A narrow list has no columns: what they show goes under the name. */}
          {(reason || meta) && (
            <p className="mt-0.5 text-xs text-content-secondary @3xl:hidden">
              {reason ? <ReasonText reason={reason} /> : meta}
            </p>
          )}
        </div>

        {reason ? (
          <div role="cell" aria-colspan={4} className="hidden min-w-0 px-2 py-2 text-content-secondary @3xl:col-span-4 @3xl:block">
            <ReasonText reason={reason} />
          </div>
        ) : (
          <>
            <div role="cell" className="hidden truncate px-2 py-2 text-content-secondary @3xl:block">{row.provider ?? <Missing />}</div>
            <div role="cell" className="hidden truncate px-2 py-2 tabular-nums text-content-secondary @3xl:block" title={row.fullVersion}>{row.version ?? <Missing />}</div>
            <div role="cell" className="hidden px-2 py-2 tabular-nums @3xl:block">
              {row.nodes ? (
                <span className={row.nodes.ready < row.nodes.total ? "text-status-error" : "text-content-secondary"}>{row.nodes.ready}/{row.nodes.total}</span>
              ) : (
                <Missing title={row.nodesHidden ? t("fleet.nodesHidden") : undefined} />
              )}
            </div>
            <div role="cell" className="min-w-0 px-2 py-2 text-right @3xl:text-left">
              <ProblemCount row={row} />
            </div>
          </>
        )}
        {reason && <span role="cell" className="@3xl:hidden" />}

        <div role="cell" className="kg-list-above hidden items-center justify-end gap-1 py-1.5 pr-2 @3xl:flex">
          {!row.current && row.state !== "unreachable" && row.state !== "refused" && (
            <button
              type="button"
              className={cn("kg-list-action", row.state !== "signIn" && HOVER_ONLY)}
              disabled={actions.switching !== null}
              onClick={() => actions.switchTo(row.name)}
              aria-label={t(row.state === "signIn" ? "fleet.signInTo" : "fleet.switchTo", { name: row.name })}
            >
              {actions.switching === row.name && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              {t(row.state === "signIn" ? "fleet.signIn" : "fleet.switchButton")}
            </button>
          )}
          <button
            type="button"
            className={cn("kg-list-action", HOVER_ONLY)}
            onClick={() => actions.togglePin(row.name)}
            aria-label={t(row.pinned ? "fleet.unpinName" : "fleet.pinName", { name: row.name })}
            title={t(row.pinned ? "fleet.unpinTip" : "fleet.pinTip")}
          >
            {row.pinned ? <PinOff className="size-3.5" aria-hidden /> : <Pin className="size-3.5" aria-hidden />}
          </button>
        </div>
      </div>

      {open && (
        <div role="row" id={detailsId} className="border-b border-border/60 bg-surface-secondary/60 last:border-b-0">
          <div role="cell" aria-colspan={7} className="py-3 pr-4 pl-9 @3xl:pl-[2.75rem]">
            <ClusterDetails row={row} actions={actions} />
          </div>
        </div>
      )}
    </>
  );
});

function Missing({ title }: { title?: string }) {
  return <span className="text-content-tertiary" title={title}>–</span>;
}

function ReasonText({ reason }: { reason: { what: string; next: string } }) {
  return (
    <>
      <span className="text-content">{reason.what}</span>
      {reason.next && <span> {reason.next}</span>}
    </>
  );
}

/** Errors and warnings, linking to the cluster's Overview. */
function ProblemCount({ row }: { row: FleetRow }) {
  if (row.state === "checking") return <span className="text-content-tertiary">{t("fleet.checking")}</span>;
  if (row.state === "unknown") return <span className="text-content-secondary" title={row.unavailable.join(", ") || undefined}>{unknownText(row)}</span>;
  if (row.state === "ok") return <span className="text-content-tertiary">{t("fleet.noProblems")}</span>;
  const parts = problemCounts(row);
  return (
    <Link
      to={overviewHref(row.name)}
      className="kg-list-above inline-flex max-w-full flex-wrap justify-end gap-x-1 hover:underline @3xl:justify-start"
      title={row.partial ? t("fleet.partial") : t("fleet.openOverview", { name: row.name })}
    >
      {parts.map((p, i) => (
        <span key={p.className} className={p.className}>{p.text}{i < parts.length - 1 && ","}</span>
      ))}
      {row.partial && <span className="text-content-tertiary">{t("fleet.partialShort")}</span>}
    </Link>
  );
}
