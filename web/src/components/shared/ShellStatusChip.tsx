// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useIsFetching } from "@tanstack/react-query";
import { Hourglass, Loader2, WifiOff } from "lucide-react";
import { memo } from "react";

import { reachRow, shortReason } from "@/components/fleet/fleetRows";
import { useHealthCheck } from "@/hooks/cluster/useHealthCheck";
import { useLatestDataUpdatedAt } from "@/hooks/useLatestDataUpdatedAt";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";

import { DataFreshness } from "./DataFreshness";
interface ShellStatusChipProps {
  className?: string;
}

export const ShellStatusChip = memo(function ShellStatusChip({ className }: ShellStatusChipProps) {
  const latestDataUpdatedAt = useLatestDataUpdatedAt();
  const activeFetches = useIsFetching();
  const { data: connHealth, isError: connError } = useHealthCheck();

  const isConnected = connHealth?.healthy === true && !connError;
  const isRefreshing = activeFetches > 0;
  const hasFreshData = latestDataUpdatedAt !== undefined;
  const connectedLabel = hasFreshData
    ? (isRefreshing ? t("shellStatus.syncing") : t("shellStatus.live"))
    : t("shellStatus.connecting");
  const connectedDescription = hasFreshData
    ? isRefreshing
      ? t("shellStatus.refreshing")
      : t("shellStatus.current")
    : isRefreshing
      ? t("shellStatus.loadingFirst")
      : t("shellStatus.waitingFirst");

  if (!isConnected) {
    // Why the cluster can't be used, when the server said: a slow one isn't offline.
    const why = connHealth?.reason === "cluster" ? connHealth.why : undefined;
    const slow = why?.reason === "slow";
    const label = why ? t("shellStatus.clusterCantBeUsed", { reason: shortReason(reachRow("", why)) }) : t("shellStatus.clusterOfflineReconnectingIn");
    const Icon = slow ? Hourglass : WifiOff;
    return (
      <div
        className={cn(
          "inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium",
          slow ? "border-status-warning/20 bg-status-warning/8 text-status-warning" : "border-status-error/20 bg-status-error/8 text-status-error",
          className,
        )}
        role="status"
        aria-live="polite"
        aria-label={label}
        title={label}
      >
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{slow ? t("shellStatus.slow") : t("shellStatus.offline")}</span>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "inline-flex h-8 items-center gap-1.5 rounded-full border border-border bg-surface-inset/80 px-2.5 text-xs font-medium text-content-secondary",
        isRefreshing && "border-accent/20 bg-accent/6 text-content",
        className,
      )}
      role="status"
      aria-live="polite"
      aria-label={connectedDescription}
      title={connectedDescription}
    >
      {isRefreshing ? (
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" aria-hidden="true" />
      ) : (
        <span className="h-2 w-2 shrink-0 rounded-full bg-status-success" aria-hidden="true" />
      )}

      <span className="text-xs text-content-tertiary">{connectedLabel}</span>

      {hasFreshData ? (
        <DataFreshness dataUpdatedAt={latestDataUpdatedAt} className="text-xs" />
      ) : (
        <span className="tabular-nums text-content-secondary">{t("shellStatus.waitingForData")}</span>
      )}
    </div>
  );
});