// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { AlertTriangle, Loader2, PauseCircle, ShieldOff, WifiOff } from "lucide-react";
import { memo } from "react";

import { useHealthCheck } from "@/hooks/cluster/useHealthCheck";
import { t } from "@/i18n";
import { ApiError } from "@/lib/api";
import { cn } from "@/lib/utils";

import { DataFreshness } from "./DataFreshness";
interface PageSyncStatusProps {
  dataUpdatedAt?: number;
  isRefreshing?: boolean;
  isPaused?: boolean;
  pendingLabel?: string;
  pausedLabel?: string;
  idleLabel?: string;
  /** Error from the last fetch; replaces the idle label with what went wrong. */
  error?: unknown;
  className?: string;
}

export const PageSyncStatus = memo(function PageSyncStatus({
  dataUpdatedAt,
  isRefreshing = false,
  isPaused = false,
  pendingLabel,
  pausedLabel = t("pageSync.paused"),
  idleLabel = t("pageSync.current"),
  error,
  className,
}: PageSyncStatusProps) {
  const { data: connHealth, isError: connError } = useHealthCheck();
  // Offline only once a check says so: before the first one answers, the
  // strip showed "offline" for a moment and then collapsed, moving the page.
  const isConnected = connHealth?.healthy !== false && !connError;
  // KubeGlass itself not answering is another wait than its cluster not answering.
  const clusterDown = connHealth?.reason === "cluster";

  if (!isConnected) {
    return (
      <div
        className={cn(
          "flex flex-wrap items-center gap-2 rounded-xl border border-status-error/20 bg-status-error/8 px-3 py-2 text-xs text-status-error",
          className,
        )}
        role="status"
        aria-live="polite"
      >
        <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="font-medium">{t("pageSync.offline")}</span>
        <span className="text-status-error/80">{clusterDown ? t("pageSync.showingTheLastKnown") : t("pageSync.showingUntilKubeglass")}</span>
      </div>
    );
  }

  if (error && !isRefreshing && !pendingLabel) {
    const forbidden = error instanceof ApiError && error.status === 403;
    const Icon = forbidden ? ShieldOff : AlertTriangle;
    return (
      <div
        className={cn(
          "flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-status-warning/20 bg-status-warning/8 px-3 py-2 text-xs text-status-warning",
          className,
        )}
        role="status"
        aria-live="polite"
      >
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="font-medium">{forbidden ? t("pageSync.noAccess") : t("pageSync.refreshFailed")}</span>
        {dataUpdatedAt ? (
          <>
            <span className="text-content-tertiary">•</span>
            <DataFreshness dataUpdatedAt={dataUpdatedAt} className="text-[0.6875rem]" />
          </>
        ) : (
          <span className="text-content-secondary">{forbidden ? t("pageSync.noAccessHint") : t("pageSync.nothingLoadedYet")}</span>
        )}
      </div>
    );
  }

  // Data is live and loaded: nothing to say. Background refreshes don't
  // flash either; the strip only shows while the first data is on its way,
  // when refreshing is paused, or (above) when it failed.
  if (dataUpdatedAt && !pendingLabel && !isPaused) return null;

  const label = pendingLabel ?? (isRefreshing ? t("pageSync.refreshing") : isPaused ? pausedLabel : idleLabel);

  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border border-border bg-surface-elevated px-3 py-2 text-xs text-content-secondary",
        isRefreshing && "border-accent/20 bg-accent/6 text-content",
        isPaused && !isRefreshing && "border-status-warning/20 bg-status-warning/8 text-status-warning",
        className,
      )}
      role="status"
      aria-live="polite"
    >
      {isRefreshing || pendingLabel ? (
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" aria-hidden="true" />
      ) : isPaused ? (
        <PauseCircle className="h-3.5 w-3.5 shrink-0 text-status-warning" aria-hidden="true" />
      ) : (
        <span className="h-2 w-2 shrink-0 rounded-full bg-status-success" aria-hidden="true" />
      )}
      <span className={cn("font-medium", isPaused ? "text-status-warning" : "text-content")}>{label}</span>
      {dataUpdatedAt ? (
        <>
          <span className="text-content-tertiary">•</span>
          <DataFreshness dataUpdatedAt={dataUpdatedAt} className="text-[0.6875rem]" />
        </>
      ) : (
        <span className="text-content-tertiary">{t("pageSync.waitingForTheFirst")}</span>
      )}
    </div>
  );
});