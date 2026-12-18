// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Dismissible status banner at the top of the main content area while the
 * connection is down and the page keeps what it loaded: the current
 * cluster answered before, or the page is where people fix the connection.
 */
import { useQueryClient } from "@tanstack/react-query";
import { Hourglass, RefreshCw, WifiOff, X } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";

import { shortWhy } from "@/components/fleet/fleetRows";
import { Button } from "@/components/ui";
import { pageHandlesConnection, useClusterAnswered, useServerReach } from "@/hooks/cluster/useHealthCheck";
import { t } from "@/i18n";
import { isDemoMode } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
/**
 * Connection-lost banner with live elapsed time and retry controls.
 *
 * Renders nothing when the connection is fine or the banner has been
 * dismissed by the user. Always hidden in demo mode since there is no
 * backend to check.
 */
export const ConnectionBanner = memo(function ConnectionBanner() {
  // Hooks must be called unconditionally per Rules of Hooks
  const demo = isDemoMode();
  const { reach, health: data, retrying: isFetching } = useServerReach();
  const queryClient = useQueryClient();

  const backendDown = data?.healthy === false;

  const [dismissed, setDismissed] = useState(false);
  const [secondsAgo, setSecondsAgo] = useState(0);
  const [showRecovery, setShowRecovery] = useState(false);
  const disconnectedAt = useRef<number | null>(null);
  const tickerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const wasDown = useRef(false);
  // Whether the current cluster has answered since this page loaded. A
  // cluster that never answered was not "lost", so the banner says so.
  const answered = useClusterAnswered();
  const currentContext = useAppStore((s) => s.currentContext);
  const location = useLocation();
  const handledHere = pageHandlesConnection(location.pathname, location.search);

  // A new cluster starts fresh: reaching it is not a recovery.
  useEffect(() => {
    wasDown.current = false;
    disconnectedAt.current = null;
    setShowRecovery(false);
    setSecondsAgo(0);
  }, [currentContext]);

  // Track when the backend first went down / recovered
  useEffect(() => {
    if (backendDown) {
      wasDown.current = true;
      if (!disconnectedAt.current) {
        disconnectedAt.current = Date.now();
      }
    } else {
      // Announce recovery if connection was previously down
      if (wasDown.current) {
        setShowRecovery(true);
        const timer = setTimeout(() => setShowRecovery(false), 3000);
        wasDown.current = false;
        disconnectedAt.current = null;
        setSecondsAgo(0);
        setDismissed(false);
        return () => clearTimeout(timer);
      }
      disconnectedAt.current = null;
      setSecondsAgo(0);
      setDismissed(false);
    }
  }, [backendDown]);

  // Tick the "seconds ago" counter while disconnected.
  // Pauses the interval when the tab is in the background to avoid
  // unnecessary timer wake-ups (matches StatusBar.useClock pattern).
  useEffect(() => {
    function startTicker() {
      if (tickerRef.current) clearInterval(tickerRef.current);
      if (backendDown && disconnectedAt.current) {
        tickerRef.current = setInterval(() => {
          if (disconnectedAt.current) {
            setSecondsAgo(Math.floor((Date.now() - disconnectedAt.current) / 1000));
          }
        }, 1000);
      }
    }
    function stopTicker() {
      if (tickerRef.current) {
        clearInterval(tickerRef.current);
        tickerRef.current = null;
      }
    }
    function onVisibility() {
      if (document.visibilityState === "visible") {
        // Immediately sync elapsed time on resume.
        if (disconnectedAt.current) {
          setSecondsAgo(Math.floor((Date.now() - disconnectedAt.current) / 1000));
        }
        startTicker();
      } else {
        stopTicker();
      }
    }

    if (backendDown) {
      startTicker();
      document.addEventListener("visibilitychange", onVisibility);
    } else {
      stopTicker();
    }
    return () => {
      stopTicker();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [backendDown]);

  const handleRetry = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["healthz"] });
  }, [queryClient]);

  // A page with nothing loaded shows the whole state in place of its
  // content; the banner is for the pages that keep theirs.
  if (demo || (!backendDown && !showRecovery) || dismissed || (backendDown && !handledHere && !answered)) return null;

  // Connection restored announcement for screen readers
  if (!backendDown && showRecovery) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex items-center gap-3 px-4 py-2.5 border-b text-sm bg-status-success/10 border-status-success/30 text-status-success animate-fade-in"
      >
        <span className="flex-1 font-medium">{t("connectionBanner.connectionRestored")}</span>
      </div>
    );
  }

  // Why the cluster can't be used, as the status chip and the Clusters page say it: a slow one isn't down.
  const why = data?.reason === "cluster" ? data.why : undefined;
  const slow = why?.reason === "slow";
  const Icon = slow ? Hourglass : WifiOff;
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        "flex items-center gap-3 px-4 py-2.5 border-b text-sm",
        slow ? "bg-status-warning/10 border-status-warning/30 text-status-warning" : "bg-status-error/10 border-status-error/30 text-status-error",
        "animate-fade-in"
      )}
    >
      <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
      <span className="flex-1">
        <strong>
          {reach === "offline" ? t("connectionBanner.offline") :
           slow ? t("connectionBanner.clusterSlow", { name: currentContext }) :
           why && why.reason !== "noAnswer" ? t("connectionBanner.clusterCantBeUsed", { name: currentContext, reason: shortWhy(why) }) :
           data?.reason === "cluster" ? t("connectionBanner.clusterUnreachable", { name: currentContext }) :
           reach === "lost" ? t("app.lostConnection") :
           data?.reason === "network" ? t("connectionBanner.networkUnreachable") :
           data?.reason === "server" ? (data.statusCode ? t("connectionBanner.serverErrorCode", { code: data.statusCode }) : t("connectionBanner.serverError")) :
           data?.reason === "timeout" ? t("connectionBanner.requestTimedOut") :
           t("connectionBanner.connectionLost")}
        </strong>
        {/* Ticks every second of the outage: out of what the status says. */}
        {answered && secondsAgo > 0 && (
          <span className="text-content-secondary ml-1.5" aria-hidden="true">
            {secondsAgo < 60
              ? t("connectionBanner.disconnectedSeconds", { s: secondsAgo })
              : t("connectionBanner.disconnectedMinutes", { m: Math.floor(secondsAgo / 60), s: secondsAgo % 60 })}
          </span>
        )}
        <span className="text-content-tertiary ml-1.5 text-xs">
          {answered ? t("connectionBanner.dataMayBeStale") : t("connectionBanner.retrying")}
        </span>
      </span>
      <Button
        onClick={handleRetry}
        disabled={isFetching}
        aria-label={t("connectionBanner.retryBackendHealthCheck")}
        variant="ghost"
        size="xs"
        className="flex items-center gap-1"
      >
        <RefreshCw className={cn("w-3.5 h-3.5", isFetching && "animate-spin")} />
        {t("connectionBanner.retryNow")}
      </Button>
      <Button
        onClick={() => setDismissed(true)}
        variant="ghost"
        className="p-1"
        aria-label={t("common.dismiss")}
      >
        <X className="w-3.5 h-3.5" />
      </Button>
    </div>
  );
});
