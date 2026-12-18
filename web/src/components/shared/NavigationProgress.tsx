// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Thin accent-colored bar at the top of the viewport during route transitions. */
import { useIsFetching } from "@tanstack/react-query";
import { memo, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";

import { t } from "@/i18n";
import { prefersReducedMotion } from "@/lib/motion";

import { useShellNavigationProgress } from "./shellNavigationProgressState";
const SHOW_DELAY_MS = 90;
const COMPLETE_DELAY_MS = 180;
const TICK_MS = 120;


export const NavigationProgress = memo(function NavigationProgress() {
  const location = useLocation();
  const routeKey = `${location.pathname}${location.search}`;
  const activeFetches = useIsFetching();
  const { routeCommittedKey, suspenseFallbackCount } = useShellNavigationProgress();

  const [progress, setProgress] = useState(0);
  const [visible, setVisible] = useState(false);
  const [activeTransitionKey, setActiveTransitionKey] = useState<string | null>(null);
  const prevRouteKey = useRef(routeKey);
  const baselineFetches = useRef(0);
  const showTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const completionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearShowTimer = () => {
    if (!showTimerRef.current) return;
    clearTimeout(showTimerRef.current);
    showTimerRef.current = null;
  };

  const clearCompletionTimer = () => {
    if (!completionTimerRef.current) return;
    clearTimeout(completionTimerRef.current);
    completionTimerRef.current = null;
  };

  useEffect(() => {
    if (routeKey === prevRouteKey.current) return;

    prevRouteKey.current = routeKey;
    baselineFetches.current = activeFetches;
    clearShowTimer();
    clearCompletionTimer();
    setActiveTransitionKey(routeKey);
    setProgress(16);
    setVisible(false);
    showTimerRef.current = setTimeout(() => {
      setVisible(true);
    }, SHOW_DELAY_MS);
  }, [activeFetches, routeKey]);

  useEffect(() => {
    return () => {
      clearShowTimer();
      clearCompletionTimer();
    };
  }, []);

  const hasPendingFetches = activeFetches > baselineFetches.current;
  const reduceMotion = prefersReducedMotion();
  const isPending =
    activeTransitionKey !== null && (
      routeCommittedKey !== activeTransitionKey ||
      suspenseFallbackCount > 0 ||
      hasPendingFetches
    );
  const progressValue = Math.round(progress);
  const progressText = progress >= 100
    ? t("navProgress.ready")
    : progress < 30
      ? t("navProgress.starting")
      : isPending
        ? t("navProgress.loading")
        : t("navProgress.finishing");

  useEffect(() => {
    if (!activeTransitionKey) return;

    if (!isPending) {
      clearShowTimer();

      if (!visible) {
        setActiveTransitionKey(null);
        setProgress(0);
        return;
      }

      clearCompletionTimer();
      setProgress(100);
      completionTimerRef.current = setTimeout(() => {
        setVisible(false);
        setProgress(0);
        setActiveTransitionKey(null);
      }, COMPLETE_DELAY_MS);
      return;
    }

    if (!visible) return;

    clearCompletionTimer();
    const target = routeCommittedKey !== activeTransitionKey || suspenseFallbackCount > 0 ? 78 : 92;
    const interval = setInterval(() => {
      setProgress((current) => {
        if (current >= target) return current;
        const remaining = target - current;
        const step = current < 30 ? 10 : current < 60 ? 6 : 3;
        return Math.min(target, Number((current + Math.min(step, Math.max(1.5, remaining * 0.35))).toFixed(2)));
      });
    }, TICK_MS);

    return () => clearInterval(interval);
  }, [activeTransitionKey, isPending, routeCommittedKey, suspenseFallbackCount, visible]);

  if (!visible && progress === 0) return null;

  return (
    <div
      className="fixed top-0 left-0 right-0 z-[9999] h-[2px] pointer-events-none"
      role="progressbar"
      aria-valuenow={progressValue}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={t("navigationProgress.pageLoading")}
      aria-valuetext={progressText}
    >
      <div
        className="h-full bg-accent will-change-transform"
        aria-hidden="true"
        style={{
          width: "100%",
          transform: `scaleX(${progress / 100})`,
          transformOrigin: "left center",
          transition: progress === 0
            ? "none"
            : reduceMotion
              ? "transform 120ms linear, opacity 120ms linear"
              : progress === 100
                ? "transform 200ms ease-out, opacity 200ms ease-out"
                : "transform 300ms cubic-bezier(0.16, 1, 0.3, 1)",
          opacity: progress === 100 ? 0 : 1,
          boxShadow: reduceMotion ? "none" : "0 0 8px var(--accent)",
        }}
      />
    </div>
  );
});
