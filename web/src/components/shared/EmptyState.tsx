// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Reusable empty-state, error, and skeleton placeholder components
 * used across tables, pages, and dashboard cards.
 */
import { Inbox, Search, ServerCrash, Sparkles, WifiOff } from "lucide-react";
import { memo, type ReactNode } from "react";

import { Button, Kbd } from "@/components/ui";
import { currentLocale, t } from "@/i18n";
import { RECOVERY_COPY } from "@/lib/recoveryCopy";
import { cn } from "@/lib/utils";

import { NamespaceSuggestions } from "./NamespaceSuggestions";
interface EmptyStateProps {
  /** Illustration icon - defaults to Inbox */
  icon?: ReactNode;
  /** Main title */
  title: string;
  /** Description text */
  description?: string;
  /** Primary action button */
  action?: {
    label: string;
    onClick: () => void;
    variant?: "primary" | "default";
  };
  /** Secondary action button */
  secondaryAction?: {
    label: string;
    onClick: () => void;
  };
  /** Compact mode for inline usage (tables, cards) */
  compact?: boolean;
  className?: string;
  /** Additional content rendered below actions (e.g. namespace suggestions). */
  children?: ReactNode;
}

/** Configurable empty-state placeholder. */
export const EmptyState = memo(function EmptyState({
  icon,
  title,
  description,
  action,
  secondaryAction,
  compact = false,
  className,
  children,
}: EmptyStateProps) {
  return (
    <div className={cn(
      "flex flex-col items-center justify-center text-center animate-fade-in",
      compact ? "py-4 px-4" : "py-10 px-6",
      className,
    )} role="status">
      <div className={cn(
        "rounded-lg bg-surface-inset flex items-center justify-center mb-3",
        compact ? "w-9 h-9" : "w-12 h-12",
      )} aria-hidden="true">
        {icon ?? <Inbox className={cn(compact ? "w-4 h-4" : "w-6 h-6", "text-content-tertiary")} />}
      </div>
      <h3 className={cn(
        "kg-section-title justify-center",
        !compact && "text-sm",
      )}>
        {title}
      </h3>
      {description && (
        <p className={cn(
          "text-content-secondary mt-1 max-w-md",
          compact ? "kg-text-small" : "kg-text-body",
        )}>
          {description}
        </p>
      )}
      {(action || secondaryAction) && (
        <div className="flex items-center gap-3 mt-4">
          {action && (
            <Button
              type="button"
              onClick={action.onClick}
              variant={action.variant === "primary" ? "primary" : "default"}
            >
              {action.label}
            </Button>
          )}
          {secondaryAction && (
            <Button
              type="button"
              onClick={secondaryAction.onClick}
            >
              {secondaryAction.label}
            </Button>
          )}
        </div>
      )}
      {children}
    </div>
  );
});

/** Empty state shown when a search / filter returns zero results. */
export const NoResults = memo(function NoResults({
  query,
  onClear,
}: {
  query: string;
  onClear: () => void;
}) {
  return (
    <EmptyState
      icon={<Search className="w-6 h-6 text-content-tertiary" />}
      title={t("emptyState.noResultsFound")}
      description={t("emptyState.nothingMatchesTryA", { query })}
      action={{ label: t("emptyState.clearFilter"), onClick: onClear }}
      compact
    >
      <NamespaceSuggestions />
    </EmptyState>
  );
});

/** Empty state shown when the backend connection is lost. */
export const ConnectionError = memo(function ConnectionError({
  onRetry,
  message,
}: {
  onRetry?: () => void;
  message?: string;
}) {
  return (
    <EmptyState
      icon={<WifiOff className="w-7 h-7 text-status-error" />}
      title={RECOVERY_COPY.waitingTitle}
      description={message ?? /* i18n-ignore */ `${RECOVERY_COPY.disconnectedDescription} ${RECOVERY_COPY.autoRecoverDetail}`}
      action={onRetry ? { label: t("emptyState.retryNow"), onClick: onRetry, variant: "primary" } : undefined}
    />
  );
});

/** Empty state shown on unexpected server-side errors. */
export const ServerError = memo(function ServerError({
  onRetry,
  error,
}: {
  onRetry?: () => void;
  error?: string;
}) {
  return (
    <EmptyState
      icon={<ServerCrash className="w-7 h-7 text-status-error" />}
      title={t("emptyState.thatDidnTWork")}
      description={error ?? t("emptyState.theServerReturnedAn")}
      action={onRetry ? { label: t("emptyState.tryAgain"), onClick: onRetry, variant: "primary" } : undefined}
    />
  );
});

/** Full-page loading skeleton with header, tabs, and table rows. */
export const PageSkeleton = memo(function PageSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div className="space-y-3 animate-fade-in" role="status" aria-label={t("emptyState.loading")}>
      {/* Header skeleton */}
      <div className="space-y-2">
        <div className="kg-skeleton h-7 w-48 rounded" />
        <div className="kg-skeleton h-4 w-80 rounded" />
      </div>
      {/* Tabs skeleton */}
      <div className="flex gap-2">
        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="kg-skeleton h-8 w-20 rounded-lg" />
        ))}
      </div>
      {/* Table skeleton */}
      <div className="kg-card-flat overflow-hidden">
        <div className="border-b border-border p-3">
          <div className="kg-skeleton h-8 w-64 rounded" />
        </div>
        {Array.from({ length: rows }).map((_, i) => (
          <div key={i} className="flex items-center gap-4 px-4 py-3 border-b border-border">
            <div className="kg-skeleton h-4 w-4 rounded" />
            <div className="kg-skeleton h-4 flex-1 rounded" style={{ maxWidth: `${30 + ((i * 37) % 40)}%` }} />
            <div className="kg-skeleton h-4 w-20 rounded" />
            <div className="kg-skeleton h-5 w-16 rounded-full" />
            <div className="kg-skeleton h-4 w-16 rounded" />
          </div>
        ))}
      </div>
    </div>
  );
});

/** Compact loading skeleton for dashboard cards / inline sections. */
export const CardSkeleton = memo(function CardSkeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div className="space-y-3 animate-fade-in" role="status" aria-label={t("emptyState.loading")}>
      {Array.from({ length: lines }).map((_, i) => (
        <div key={i} className="kg-skeleton h-4 rounded" style={{ width: `${50 + ((i * 37) % 50)}%` }} />
      ))}
    </div>
  );
});

/**
 * Inline informational notice rendered above tables when the dataset
 * exceeds 1 000 rows, letting the user know virtual scrolling is active.
 */
export const LargeDatasetNotice = memo(function LargeDatasetNotice({ count, type }: { count: number; type: string }) {
  if (count < 1000) return null;
  return (
    <div className="flex items-center gap-2 px-3 py-2 border border-border rounded-lg text-xs text-content-secondary mb-3 animate-fade-in">
      <Sparkles className="w-3.5 h-3.5 shrink-0 text-content-tertiary" />
      <span>
        <strong>{count.toLocaleString(currentLocale())}</strong> {t("emptyState.loadedVirtualScrollingIs", { type })} <Kbd>/</Kbd> {t("emptyState.toFilter")}
      </span>
    </div>
  );
});
