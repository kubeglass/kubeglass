// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useQueryClient } from "@tanstack/react-query";
import { FlaskConical, Loader2, RefreshCw } from "lucide-react";
import { memo, type ReactNode, Suspense, useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router";

import { t } from "@/i18n";
import { launchDemoWorkspace } from "@/lib/demo";
import { useAppStore } from "@/stores/appStore";

import { ConnectionRecoveryState } from "./ConnectionRecoveryState";
import { popShellSuspenseFallback, pushShellSuspenseFallback } from "./shellNavigationProgressState";
import { PageSkeleton } from "./TableSkeleton";
interface SuspenseWithTimeoutProps {
  children: ReactNode;
  /** Timeout in ms before showing the "still loading" message. Default: 10000 (10s). */
  timeoutMs?: number;
}

/**
 * A Suspense wrapper that detects slow loads and shows a helpful
 * "still loading" message after a configurable timeout. Prevents
 * users from staring at a skeleton indefinitely with no feedback.
 *
 * When the backend is unreachable, shows a friendly disconnected
 * state instead of a forever-spinning skeleton - so every page in
 * the app automatically communicates the connection problem.
 */
export const SuspenseWithTimeout = memo(function SuspenseWithTimeout({
  children,
  timeoutMs = 10_000,
}: SuspenseWithTimeoutProps) {
  return (
    <Suspense fallback={<TimeoutFallback timeoutMs={timeoutMs} />}>
      {children}
    </Suspense>
  );
});

const TimeoutFallback = memo(function TimeoutFallback({ timeoutMs }: { timeoutMs: number }) {
  const [timedOut, setTimedOut] = useState(false);
  const backendHealthy = useAppStore((s) => s.backendHealthy);

  useEffect(() => {
    pushShellSuspenseFallback();
    return () => popShellSuspenseFallback();
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => setTimedOut(true), timeoutMs);
    return () => clearTimeout(timer);
  }, [timeoutMs]);

  // When all queries are paused by onlineManager, show the
  // disconnected fallback instead of an infinite spinner.
  if (timedOut && !backendHealthy) {
    return <DisconnectedFallback />;
  }

  if (!timedOut) {
    return <PageSkeleton />;
  }

  return (
    <div className="animate-fade-in space-y-4 min-h-[60vh]" role="status" aria-live="polite">
      <PageSkeleton />
      <div className="flex items-center justify-center">
        <div className="rounded-lg border border-border bg-surface-elevated px-4 py-3 text-sm text-content-secondary shadow-card animate-fade-in">
          <p className="flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
            {t("suspense.stillLoadingThisIs")}
          </p>
          <p className="mt-1 text-xs text-content-tertiary">
            {t("suspense.ifThisPersistsCheck")}
          </p>
        </div>
      </div>
    </div>
  );
});

/**
 * Full-page state shown when the backend is unreachable.
 */
const DisconnectedFallback = memo(function DisconnectedFallback() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const handleReload = useCallback(() => {
    window.location.reload();
  }, []);

  const handleExploreDemoMode = useCallback(() => {
    launchDemoWorkspace();
    void queryClient.invalidateQueries();
    void navigate("/");
  }, [queryClient, navigate]);

  return (
    <ConnectionRecoveryState
      description={t("suspense.kubeglassCanTReach")}
      detail={t("suspense.thisPageWillLoad")}
      primaryAction={{
        label: t("suspense.exploreWithSampleData"),
        onClick: handleExploreDemoMode,
        icon: FlaskConical,
        hint: t("suspense.browseTheFullUi"),
      }}
      secondaryAction={{
        label: t("suspense.reloadPage"),
        onClick: handleReload,
        icon: RefreshCw,
      }}
    />
  );
});
