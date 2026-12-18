// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * DataFreshness - Inline indicator showing how recently data was fetched.
 *
 * Displays "Updated Xs ago" with color coding:
 * - Green (under 30s): data is fresh
 * - Default (30 to 120s): normal polling interval
 * - Yellow (over 120s): data may be stale
 */
import { Clock } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
interface DataFreshnessProps {
  /** Epoch ms when data was last updated (from React Query's dataUpdatedAt). */
  dataUpdatedAt: number | undefined;
  /** Optional extra class names. */
  className?: string;
}

function formatElapsed(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 5) return t("common.justNow");
  if (seconds < 60) return t("common.ago", { age: `${seconds}s` });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t("common.ago", { age: `${minutes}m` });
  const hours = Math.floor(minutes / 60);
  return t("common.ago", { age: `${hours}h` });
}

export const DataFreshness = memo(function DataFreshness({
  dataUpdatedAt,
  className,
}: DataFreshnessProps) {
  const [now, setNow] = useState(Date.now());
  const [justRefreshed, setJustRefreshed] = useState(false);
  const prevUpdatedAt = useRef(dataUpdatedAt);

  useEffect(() => {
    if (!dataUpdatedAt) return;
    const interval = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(interval);
  }, [dataUpdatedAt]);

  // Flash briefly when data updates
  useEffect(() => {
    if (dataUpdatedAt && prevUpdatedAt.current && dataUpdatedAt !== prevUpdatedAt.current) {
      setJustRefreshed(true);
      const timer = setTimeout(() => setJustRefreshed(false), 1200);
      prevUpdatedAt.current = dataUpdatedAt;
      return () => clearTimeout(timer);
    }
    prevUpdatedAt.current = dataUpdatedAt;
  }, [dataUpdatedAt]);

  if (!dataUpdatedAt) return null;

  const elapsed = now - dataUpdatedAt;
  const isFresh = elapsed < 30_000;
  const isStale = elapsed > 120_000;
  const isCritical = elapsed > 300_000;

  return (
    <div
      className={cn(
        "flex items-center gap-1 text-xs tabular-nums transition-colors duration-300",
        isCritical
          ? "text-status-error"
          : isStale
            ? "text-status-warning"
            : isFresh
              ? "text-status-success"
              : "text-content-tertiary",
        justRefreshed && "animate-number-pop",
        className,
      )}
      title={t("dataFreshness.dataLastFetched", { elapsed: formatElapsed(elapsed) })}
      aria-label={t("dataFreshness.dataUpdated", { elapsed: formatElapsed(elapsed) })}
    >
      <Clock className="w-3 h-3 shrink-0" aria-hidden="true" />
      <span>{formatElapsed(elapsed)}</span>
    </div>
  );
});
