// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { ArrowRight, Loader2, type LucideIcon, WifiOff } from "lucide-react";
import { memo } from "react";

import { Button } from "@/components/ui";
import { RECOVERY_COPY } from "@/lib/recoveryCopy";
import { cn } from "@/lib/utils";

interface RecoveryAction {
  label: string;
  onClick: () => void;
  icon?: LucideIcon;
}

interface ConnectionRecoveryStateProps {
  variant?: "page" | "overlay";
  /** Neutral while still trying to connect: nothing has failed yet, so nothing is red. */
  tone?: "neutral" | "error";
  title?: string;
  description?: string;
  detail?: string;
  /** The line with the spinner; null for none. */
  statusLabel?: string | null;
  primaryAction?: RecoveryAction & { hint?: string };
  secondaryAction?: RecoveryAction;
  className?: string;
}

export const ConnectionRecoveryState = memo(function ConnectionRecoveryState({
  variant = "page",
  tone = "error",
  title = RECOVERY_COPY.waitingTitle,
  description,
  detail,
  statusLabel = RECOVERY_COPY.autoRecoverStatus,
  primaryAction,
  secondaryAction,
  className,
}: ConnectionRecoveryStateProps) {
  const isOverlay = variant === "overlay";

  return (
    <div
      className={cn(
        isOverlay
          ? "absolute inset-0 z-10 flex items-center justify-center bg-surface animate-fade-in"
          : "flex flex-col items-center justify-center text-center py-20 px-6 max-w-md mx-auto animate-fade-in",
        className,
      )}
      role="status"
      aria-live="polite"
    >
      <div className={cn("flex flex-col items-center text-center", isOverlay ? "max-w-sm px-4 sm:px-6" : "w-full") }>
        {tone === "neutral" ? (
          <Loader2 className={cn("size-6 animate-spin text-content-tertiary", isOverlay ? "mb-3" : "mb-4")} aria-hidden="true" />
        ) : (
          <div className={cn("relative", isOverlay ? "mb-3" : "mb-4")}>
            <div className="w-16 h-16 rounded-2xl bg-status-error/10 border border-status-error/20 flex items-center justify-center">
              <WifiOff className={cn("text-status-error/70", isOverlay ? "w-6 h-6" : "w-7 h-7")} aria-hidden="true" />
            </div>
            <span className="absolute -top-1 -right-1 flex h-3.5 w-3.5">
              <span className="motion-safe:animate-ping absolute inline-flex h-full w-full rounded-full bg-status-error/40" />
              <span className="relative inline-flex rounded-full h-3.5 w-3.5 bg-status-error/60" />
            </span>
          </div>
        )}

        <h2 className={cn("font-semibold text-content", isOverlay ? "text-base mb-1.5" : "text-lg mb-2")}>
          {title}
        </h2>

        {description && (
          <p className={cn("text-content-secondary leading-relaxed", isOverlay ? "text-sm mb-2" : "text-sm mb-1")}>
            {description}
          </p>
        )}

        {detail && (
          <p className={cn("text-content-tertiary leading-relaxed", isOverlay ? "text-xs mb-4" : "text-xs mb-8")}>
            {detail}
          </p>
        )}

        {statusLabel && (
          <div className="flex items-center gap-2 text-content-tertiary text-xs mb-4">
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            <span>{statusLabel}</span>
          </div>
        )}

        {(primaryAction || secondaryAction) && (
          <div className="flex flex-col items-center gap-3 w-full">
            <div className="flex items-center justify-center gap-3 flex-wrap">
              {primaryAction && (
                <button
                  type="button"
                  onClick={primaryAction.onClick}
                  className="group flex items-center gap-2.5 px-4 py-2.5 rounded-xl bg-accent/10 hover:bg-accent/20 border border-accent/20 hover:border-accent/30 text-accent font-medium text-sm transition-all"
                >
                  {primaryAction.icon && <primaryAction.icon className="w-4 h-4 shrink-0" aria-hidden="true" />}
                  {primaryAction.label}
                  <ArrowRight className="w-3.5 h-3.5 shrink-0 transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
                </button>
              )}

              {secondaryAction && (
                <Button
                  type="button"
                  onClick={secondaryAction.onClick}
                  variant="ghost"
                  size="xs"
                  className="gap-2"
                >
                  {secondaryAction.icon && <secondaryAction.icon className="w-3.5 h-3.5" aria-hidden="true" />}
                  {secondaryAction.label}
                </Button>
              )}
            </div>

            {primaryAction?.hint && (
              <p className="text-[0.6875rem] text-content-tertiary">
                {primaryAction.hint}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
});