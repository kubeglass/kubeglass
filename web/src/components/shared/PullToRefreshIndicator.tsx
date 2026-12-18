// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Visual indicator for pull-to-refresh gesture at the top of the main scroll area. */
import { Loader2, RefreshCw } from "lucide-react";
import { memo } from "react";

import { t } from "@/i18n";
interface PullToRefreshIndicatorProps {
  pullDistance: number;
  refreshing: boolean;
}

const THRESHOLD_VISUAL = 32; // px at which the indicator is fully visible

export const PullToRefreshIndicator = memo(function PullToRefreshIndicator({
  pullDistance,
  refreshing,
}: PullToRefreshIndicatorProps) {
  if (pullDistance <= 0 && !refreshing) return null;

  const opacity = refreshing ? 1 : Math.min(pullDistance / THRESHOLD_VISUAL, 1);
  const scale = refreshing ? 1 : 0.6 + Math.min(pullDistance / THRESHOLD_VISUAL, 1) * 0.4;
  const translateY = refreshing ? 0 : Math.min(pullDistance, 48);

  return (
    <div
      className="absolute left-1/2 z-30 flex items-center justify-center pointer-events-none"
      style={{
        top: 8,
        transform: `translateX(-50%) translateY(${translateY}px) scale(${scale})`,
        opacity,
        transition: refreshing ? "all 300ms ease" : pullDistance === 0 ? "all 200ms ease" : "none",
      }}
      aria-hidden={!refreshing}
      role={refreshing ? "status" : undefined}
      aria-label={refreshing ? t("pullToRefresh.refreshingData") : undefined}
    >
      <div className="flex size-9 items-center justify-center rounded-full bg-surface-elevated border border-border shadow-dropdown">
        {refreshing ? (
          <Loader2 className="size-4 text-accent animate-spin" />
        ) : (
          <RefreshCw
            className="size-4 text-content-tertiary"
            style={{
              transform: `rotate(${Math.min(pullDistance / THRESHOLD_VISUAL, 1) * 180}deg)`,
              transition: pullDistance === 0 ? "transform 200ms ease" : "none",
            }}
          />
        )}
      </div>
    </div>
  );
});
