// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Consistent inline error banner for API failures, form validation,
 * and section-level errors.
 */
import { AlertCircle, AlertTriangle, RefreshCw } from "lucide-react";
import { memo, type ReactNode } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";

import { Button } from "./Button";
interface InlineErrorProps {
  /** Error message to display */
  message: string;
  /** Optional retry callback - renders a "Try again" button */
  onRetry?: () => void;
  /** Extra detail shown below the message (e.g. status code, stack) */
  detail?: ReactNode;
  /** Compact mode for tight spaces (table cells, cards) */
  compact?: boolean;
  /** "warning" for what may not have gone wrong, such as an outcome that isn't known. */
  tone?: "error" | "warning";
  className?: string;
}

export const InlineError = memo(function InlineError({
  message,
  onRetry,
  detail,
  compact = false,
  tone = "error",
  className,
}: InlineErrorProps) {
  const warning = tone === "warning";
  const Icon = warning ? AlertTriangle : AlertCircle;
  return (
    <div
      role="alert"
      className={cn(
        "rounded-lg border",
        warning ? "border-status-warning/30 bg-status-warning-muted" : "border-status-error/30 bg-status-error-muted",
        compact ? "px-3 py-2 kg-text-small" : "px-4 py-3 kg-text-body",
        className,
      )}
    >
      <div className="flex items-start gap-2.5">
        <Icon
          className={cn(
            "shrink-0",
            warning ? "text-status-warning" : "text-status-error",
            compact ? "w-3.5 h-3.5 mt-0.5" : "w-4 h-4 mt-0.5",
          )}
          aria-hidden="true"
        />
        <div className="flex-1 min-w-0">
          <p className={cn("font-medium", warning ? "text-content" : "text-status-error")}>{message}</p>
          {detail && (
            <div className="mt-1 text-content-secondary">{detail}</div>
          )}
        </div>
        {onRetry && (
          <Button
            type="button"
            onClick={onRetry}
            variant="ghost"
            size="xs"
            className="shrink-0 gap-1 px-2 py-1 text-status-error hover:text-status-error"
          >
            <RefreshCw className="w-3 h-3" aria-hidden="true" />
            {t("inlineError.tryAgain")}
          </Button>
        )}
      </div>
    </div>
  );
});
