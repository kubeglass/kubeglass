// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { memo } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
interface SkeletonProps {
  className?: string;
  style?: React.CSSProperties;
}

/** Reusable skeleton block - applies the `kg-skeleton` shimmer. */
export const Skeleton = memo(function Skeleton({ className, style }: SkeletonProps) {
  return <div className={cn("kg-skeleton", className)} style={style} />;
});

interface TableSkeletonProps {
  /** Number of columns to render */
  columns?: number;
  /** Number of skeleton rows */
  rows?: number;
  /** Extra className */
  className?: string;
  /** Whether to show a header row skeleton */
  showHeader?: boolean;
}

export const TableSkeleton = memo(function TableSkeleton({
  columns = 5,
  rows = 8,
  className,
  showHeader = true,
}: TableSkeletonProps) {
  // Vary widths deterministically per column for a realistic look
  const widthPresets = ["w-24", "w-32", "w-20", "w-28", "w-16", "w-36"];

  return (
    <div className={cn("overflow-hidden rounded-lg border border-border bg-surface-elevated", className)} role="status" aria-label={t("skeleton.loadingData")} aria-busy="true">
      <table className="w-full text-left text-sm">
        {showHeader && (
          <thead>
            <tr className="border-b border-border bg-surface-secondary/50">
              {Array.from({ length: columns }).map((_, i) => (
                <th key={i} className="px-3 py-2">
                  <Skeleton className={cn("h-3 rounded", widthPresets[i % widthPresets.length])} />
                </th>
              ))}
            </tr>
          </thead>
        )}
        <tbody>
          {Array.from({ length: rows }).map((_, r) => (
            <tr
              key={r}
              className="border-b border-border/50 last:border-0"
            >
              {Array.from({ length: columns }).map((_, c) => (
                <td key={c} className="px-3 py-2">
                  <Skeleton
                    className={cn("h-3.5 rounded", widthPresets[(c + r) % widthPresets.length])}
                    style={{ animationDelay: `${(r * columns + c) * 30}ms` }}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
});

interface PageSkeletonProps {
  /** Number of tab skeletons to show */
  tabs?: number;
  /** Number of table columns */
  columns?: number;
  /** Number of table rows */
  rows?: number;
}

export const TabSkeleton = memo(function TabSkeleton() {
  return (
    <div className="flex flex-col gap-3 p-4 animate-pulse" role="status" aria-label={t("skeleton.loading")}>
      <div className="h-8 w-48 rounded-lg bg-surface-inset" />
      <div className="h-64 rounded-lg bg-surface-inset" />
    </div>
  );
});

export const PageSkeleton = memo(function PageSkeleton({ tabs = 4, columns = 5, rows = 8 }: PageSkeletonProps) {
  return (
    <div className="animate-fade-in space-y-4 min-h-[60vh]" role="status" aria-label={t("skeleton.loadingPageContent")} aria-busy="true">
      {/* Breadcrumb skeleton */}
      <div className="flex items-center gap-2">
        <Skeleton className="h-4 w-16 rounded" />
        <div className="h-4 w-2 rounded bg-content-tertiary/15" />
        <Skeleton className="h-4 w-24 rounded" />
      </div>

      {/* Header skeleton */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Skeleton className="h-8 w-8 rounded-lg" />
          <Skeleton className="h-6 w-40 rounded" />
        </div>
        <Skeleton className="h-5 w-20 rounded" />
      </div>

      {/* Tab bar skeleton */}
      <div className="flex items-center gap-1 border-b border-border pb-px">
        {Array.from({ length: tabs }).map((_, i) => (
          <Skeleton
            key={i}
            className={cn(
              "h-8 rounded-t px-3",
              i === 0 ? "w-24 !bg-accent/10" : "w-20"
            )}
            style={{ animationDelay: `${i * 60}ms` }}
          />
        ))}
      </div>

      {/* Table skeleton */}
      <TableSkeleton columns={columns} rows={rows} />
    </div>
  );
});
