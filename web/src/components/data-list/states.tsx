// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a list shows while it has no rows to show, or rows it couldn't
 * refresh: skeleton rows while loading, the cause and what to do when it
 * failed, a note over rows that are no longer current, and one over rows
 * sorted by a column it doesn't show. A list says it is empty only after
 * the server answered.
 */
import { AlertTriangle, ArrowDown, ArrowRight, ArrowUp, RotateCw } from "lucide-react";
import { Link } from "react-router";

import { Button } from "@/components/ui/Button";
import { t } from "@/i18n";
import { formatTime } from "@/lib/date-format";
import { plainError } from "@/lib/plain-error";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

/** Why a list's rows couldn't be loaded or refreshed. */
export interface ListError {
  error: unknown;
  /** Asks again. */
  onRetry?: () => void;
  /** When the rows still on screen were loaded (ms since the epoch); 0 or unset when there are none. */
  updatedAt?: number;
}

/** "12:04", in the user's 12- or 24-hour clock. */
export function useClockMinutes(ms: number | undefined): string {
  const hour12 = useAppStore((s) => s.timeFormat === "12h");
  if (!ms) return "";
  return formatTime(ms, { hour12 });
}

/** The current cluster on the Clusters page, where it says whether it answers and why not. */
function ClusterStatusLink({ className }: { className?: string }) {
  const context = useAppStore((s) => s.currentContext);
  return (
    <Link to={context ? `/clusters?q=${encodeURIComponent(context)}` : "/clusters"} className={cn("inline-flex items-center gap-1 text-content-link hover:underline", className)}>
      {t("listState.clusterStatus")}
      <ArrowRight className="size-3" aria-hidden />
    </Link>
  );
}

/**
 * In place of the rows when none could be loaded: the cause in plain words,
 * Try again and Cluster status. Compact, it fits a panel of a page.
 */
export function ListErrorPanel({ title, error, compact }: { title: string; error: ListError; compact?: boolean }) {
  const plain = plainError(error.error);
  return (
    <div role="alert" className={cn("flex flex-col items-center gap-2 text-center", compact ? "px-4 py-6" : "px-6 py-14")}>
      <AlertTriangle className="size-5 text-status-error" aria-hidden />
      <p className="text-sm font-medium text-content">{title}</p>
      <p className="max-w-md text-sm text-content-secondary">{plain.cause}</p>
      <div className="mt-1 flex flex-wrap items-center justify-center gap-3 text-sm">
        {error.onRetry && (
          <Button size="sm" iconLeft={<RotateCw className="size-3.5" />} onClick={error.onRetry}>
            {t("listState.tryAgain")}
          </Button>
        )}
        {plain.unreachable && <ClusterStatusLink />}
      </div>
      {plain.detail && (
        <details className="mt-1 max-w-lg text-xs text-content-tertiary">
          <summary className="cursor-pointer select-none hover:text-content-secondary">{t("listState.details")}</summary>
          <p className="mt-1 break-words font-mono">{plain.detail}</p>
        </details>
      )}
    </div>
  );
}

/** Over rows that couldn't be refreshed: the cause, when they are from, Try again and Cluster status. */
export function StaleNotice({ title, error }: { title: string; error: ListError }) {
  const plain = plainError(error.error);
  const at = useClockMinutes(error.updatedAt);
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-status-warning-muted px-3 py-1.5 text-xs">
      <AlertTriangle className="size-3.5 shrink-0 text-status-warning" aria-hidden />
      <span className="min-w-0 text-content">
        <span className="font-medium">{title}</span> <span className="text-content-secondary" title={plain.detail}>{plain.cause}</span>
      </span>
      {at && <span className="rounded-full border border-border bg-surface px-2 py-0.5 tabular-nums text-content-secondary">{t("listState.dataFrom", { time: at })}</span>}
      <span className="ml-auto flex items-center gap-3">
        {error.onRetry && (
          <button type="button" onClick={error.onRetry} className="kg-hit inline-flex items-center gap-1 font-medium text-content-link hover:underline">
            <RotateCw className="size-3" aria-hidden />
            {t("listState.tryAgain")}
          </button>
        )}
        {plain.unreachable && <ClusterStatusLink />}
      </span>
    </div>
  );
}

/**
 * Over rows sorted by a column the list doesn't show: what they are sorted
 * by, and Clear sort, back to the list's own order, when that is another.
 * Its words are in a live region that is in the page before them, which
 * screen readers announce as they come; the button is outside it. Without
 * a column it takes no room.
 */
export function SortNotice({ column, dir, onClear }: { column?: string; dir?: "asc" | "desc"; onClear?: () => void }) {
  const Arrow = dir === "asc" ? ArrowUp : ArrowDown;
  const text = column ? t(dir === "asc" ? "dataList.sortedByAsc" : "dataList.sortedByDesc", { column }) : "";
  return (
    <div className={cn(text && "flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-surface-secondary px-3 py-1.5 text-xs text-content-secondary")}>
      {text && <Arrow className="size-3.5 shrink-0" aria-hidden />}
      <span aria-live="polite" aria-atomic="true" className="min-w-0">{text}</span>
      {text && onClear && (
        <button type="button" onClick={onClear} className="kg-hit ml-auto font-medium text-content-link hover:underline">
          {t("dataList.clearSort")}
        </button>
      )}
    </div>
  );
}

/** Skeleton bars' widths, so the rows don't look stamped out. */
const BAR = ["w-3/4", "w-1/2", "w-2/3", "w-5/12", "w-7/12"];

/**
 * Rows of bars in the list's own grid and at its row height, so the page
 * doesn't move when the rows arrive. Screen readers hear one "Loading".
 * The first `blank` cells (checkbox, toggle) have no bar.
 */
export function SkeletonRows({ template, cells, blank = 0, count = 8 }: { template: string; cells: number; blank?: number; count?: number }) {
  return (
    <div role="status" aria-label={t("listState.loading")}>
      {Array.from({ length: count }, (_, row) => (
        <div key={row} aria-hidden className="kg-list-skeleton-row kg-text-body grid items-center border-b border-border/60" style={{ gridTemplateColumns: template }}>
          {Array.from({ length: cells }, (_, cell) => (
            <div key={cell} className="min-w-0 px-2 py-1.5">
              {/* The checkbox and toggle tracks stay empty; a bar there reads as a dot. */}
              <span className={cn("inline-block h-3 align-middle", cell >= blank && "kg-skeleton", BAR[(row + cell * 3) % BAR.length])} />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** The rows in a list, in the one noun every list uses: "43 items", or "12 of 43" while filtered. */
export function ListCount({ shown, total, className }: { shown: number; total: number; className?: string }) {
  return (
    <span className={cn("tabular-nums", className)}>
      {shown === total ? t("dataList.items", { count: total }) : t("dataList.shownOf", { shown, total })}
    </span>
  );
}
