// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Page-level error state for failed data queries with contextual icons and retry. */
import {
  ClipboardCopy,
  KeyRound,
  RefreshCw,
  SearchX,
  ServerCrash,
  ShieldX,
  WifiOff,
} from "lucide-react";
import { memo, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";

import { kubeToast } from "@/components/notifications/Toast";
import { Button } from "@/components/ui";
import { sentenceGap, t } from "@/i18n";
import { noteRetry, retriedLately } from "@/lib/auto-retries";
import { writeClipboard } from "@/lib/clipboard";
import { type PlainError, plainError, refusedIdentity } from "@/lib/plain-error";
import { RECOVERY_COPY } from "@/lib/recoveryCopy";
import { cn, errorMessage, formatErrorForIssue } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

const AUTO_RETRY_DELAY_SECONDS = 5;

interface QueryErrorProps {
  /** The error thrown by the query (ApiError, Error, or unknown). */
  error: unknown;
  /** Retry callback - typically `refetch` from React Query. */
  onRetry?: () => void;
  /**
   * The heading in the page's own words, each a whole sentence: failed for
   * any error ("Couldn't load the workloads"), forbidden for a 403 ("You
   * don't have access to the workloads in shop"), notFound for a 404 of
   * one object ("Pod web-1 doesn't exist"). Without them the heading says
   * what kind of failure it was.
   */
  headings?: { failed: string; forbidden?: string; notFound?: string };
  /**
   * Why a 403 happens here, in place of the general words and hint, when
   * the page knows ("Helm keeps releases in Secrets, which …").
   */
  forbiddenCause?: string;
  /** Compact mode for inline/card usage (smaller padding, no copy button). */
  compact?: boolean;
  /**
   * It stands for the whole page (an object's page that couldn't load):
   * its heading is the page's h1, looking the same, for those who move by
   * headings. Otherwise it's a section's h3.
   */
  page?: boolean;
  /** Where to go from here, such as a link back to the list. */
  action?: ReactNode;
  /**
   * What failed to load is one object: a 404 means it doesn't exist (any
   * more). "cluster" for a cluster-scoped one, whose 404 names no namespace.
   */
  object?: boolean | "cluster";
  className?: string;
}

/** Extract numeric status from an ApiError-shaped object. */
function getStatus(error: unknown): number {
  if (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof error.status === "number"
  ) {
    return (error as { status: number }).status;
  }
  return 0;
}

/**
 * The icon, heading and cause for an error: the cause in plain words
 * (plainError, as the lists say it), the heading from headings or else by
 * the kind of failure. For one object, a 404 says it's gone.
 */
function categorize(error: unknown, headings?: QueryErrorProps["headings"], object: boolean | "cluster" = false, forbiddenCause?: string) {
  const plain: PlainError = plainError(error);
  const status = getStatus(error);
  const heading = (fallback: string, forbidden = false) => (forbidden ? headings?.forbidden : undefined) ?? headings?.failed ?? fallback;

  if (status === 401) {
    // The cluster refused the credentials (a sign-in that ended goes to sign in): once renewed, asking again works.
    return { Icon: KeyRound, heading: t("queryError.authenticationRequired"), plain, iconColor: "text-status-warning", retryable: true };
  }
  if (status === 403) {
    // What to do about it: namespaces this account can read, or an admin.
    // Not when Act As or a pasted token is refused: the cause says which.
    const identity = refusedIdentity(error);
    return {
      Icon: ShieldX,
      heading: heading(t("queryError.forbidden"), !identity),
      plain: identity ? plain : { ...plain, cause: forbiddenCause ?? plain.cause + sentenceGap() + t("queryError.forbiddenHint") },
      iconColor: "text-status-warning",
      retryable: false,
    };
  }
  if (status === 404 && object) {
    // Gone, or never there: asking again won't bring it back, and it isn't a bug to report.
    const gone: PlainError = { cause: t(object === "cluster" ? "queryError.notFoundBodyCluster" : "queryError.notFoundBody"), unreachable: false };
    return {
      Icon: SearchX,
      heading: headings?.notFound ?? t("queryError.notFound"),
      plain: gone,
      iconColor: "text-content-tertiary",
      retryable: false,
      gone: true,
    };
  }
  if (plain.unreachable) {
    return { Icon: WifiOff, heading: heading(t("queryError.unreachable")), plain, iconColor: "text-status-error", retryable: true };
  }
  if (status >= 500) {
    return { Icon: ServerCrash, heading: heading(t("queryError.serverError")), plain, iconColor: "text-status-error", retryable: true };
  }
  return { Icon: ServerCrash, heading: heading(t("queryError.failed")), plain, iconColor: "text-status-error", retryable: false };
}

export const QueryError = memo(function QueryError({
  error,
  onRetry,
  headings,
  forbiddenCause,
  compact = false,
  page = false,
  action,
  object = false,
  className,
}: QueryErrorProps) {
  const backendHealthy = useAppStore((state) => state.backendHealthy);
  const [copied, setCopied] = useState(false);
  const [secondsRemaining, setSecondsRemaining] = useState(AUTO_RETRY_DELAY_SECONDS);
  const [autoRetryPaused, setAutoRetryPaused] = useState(false);

  const { Icon, heading, plain, iconColor, retryable, gone = false } = useMemo(
    () => categorize(error, headings, object, forbiddenCause),
    [error, headings, object, forbiddenCause],
  );

  // The same words can come from another cluster, or as another user under
  // Act As, which is another failure: the scope is in the signature.
  const scope = useAppStore((s) => `${s.currentContext}\n${s.impersonation ? `${s.impersonation.user}\n${s.impersonation.groups.join(",")}` : ""}`);
  const signature = useMemo(
    () => `${scope}\n${getStatus(error)}:${headings?.failed ?? ""}:${errorMessage(error)}`,
    [scope, error, headings],
  );

  const canAutoRetry = Boolean(onRetry) && retryable && backendHealthy;

  useEffect(() => {
    setSecondsRemaining(AUTO_RETRY_DELAY_SECONDS);
    setAutoRetryPaused(false);
  }, [signature]);

  useEffect(() => {
    // Once per failure for a while, also across the QueryErrors a page mounts as it asks again.
    if (!canAutoRetry || autoRetryPaused || retriedLately(signature)) {
      return undefined;
    }

    const retryTimer = setTimeout(() => {
      noteRetry(signature);
      onRetry?.();
    }, AUTO_RETRY_DELAY_SECONDS * 1000);

    const countdownTimer = setInterval(() => {
      setSecondsRemaining((current) => (current > 0 ? current - 1 : 0));
    }, 1000);

    return () => {
      clearTimeout(retryTimer);
      clearInterval(countdownTimer);
    };
  }, [autoRetryPaused, canAutoRetry, onRetry, signature]);

  const handleCopy = useCallback(async () => {
    try {
      await writeClipboard(formatErrorForIssue(error));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      kubeToast.error(t("resourceList.copyFailed"));
    }
  }, [error]);

  const handleRetry = useCallback(() => {
    if (!onRetry) return;
    noteRetry(signature);
    setAutoRetryPaused(true);
    onRetry();
  }, [onRetry, signature]);

  const recoveryMessage = useMemo((): ReactNode => {
    if (!onRetry || !retryable) return null;
    if (!backendHealthy) {
      return `${RECOVERY_COPY.waitingTitle}. ${RECOVERY_COPY.autoRecoverDetail}`;
    }
    if (autoRetryPaused) {
      return t("queryError.automaticRetryPausedYou");
    }
    if (retriedLately(signature)) {
      return t("queryError.automaticRetryAlreadyAttempted");
    }
    if (secondsRemaining <= 0) {
      return t("queryError.retryingNow");
    }
    // The countdown ticks; a screen reader hears when it started, once.
    return (
      <>
        <span aria-hidden="true">{t("queryError.retryingAutomaticallyInS", { secondsRemaining })}</span>
        <span className="sr-only">{t("queryError.retryingIn", { count: AUTO_RETRY_DELAY_SECONDS })}</span>
      </>
    );
  }, [autoRetryPaused, backendHealthy, onRetry, retryable, secondsRemaining, signature]);

  // Extract structured fields for the reference line
  const apiErr = error as {
    requestId?: string;
    source?: string;
    errorCode?: string;
    status?: number;
  } | null;

  const Heading = page ? "h1" : "h3";

  // The status is in the detail.
  const refLine = [
    apiErr?.errorCode || null,
    apiErr?.requestId ? `ref:${apiErr.requestId}` : null,
    apiErr?.source || null,
  ].filter(Boolean).join(" · ");

  return (
    <div
      role="alert"
      className={cn(
        "flex flex-col items-center justify-center text-center animate-fade-in",
        compact ? "py-8 px-4" : "py-16 px-6",
        className,
      )}
    >
      {/* Icon */}
      <div
        className={cn(
          "rounded-lg bg-surface-inset flex items-center justify-center mb-3",
          compact ? "w-9 h-9" : "w-12 h-12",
        )}
        aria-hidden="true"
      >
        <Icon className={cn(compact ? "w-4 h-4" : "w-6 h-6", iconColor)} />
      </div>

      {/* Heading */}
      <Heading
        className={cn(
          "kg-section-title justify-center",
          !compact && "text-sm",
        )}
      >
        {heading}
      </Heading>

      {/* Description */}
      <p
        className={cn(
          "text-content-secondary mt-1 max-w-md",
          compact ? "kg-text-small" : "kg-text-body",
        )}
      >
        {plain.cause}
      </p>
      {/* What the server said, and the reference line (error code, request ID, source) with it: for an issue, not for reading. */}
      {(plain.detail || (refLine && !gone)) && (
        <details className="mt-1 max-w-md text-xs text-content-tertiary">
          <summary className="cursor-pointer select-none hover:text-content-secondary">{t("listState.details")}</summary>
          {plain.detail && <p className="mt-1 break-words font-mono">{plain.detail}</p>}
          {refLine && !gone && <p className="mt-1 truncate font-mono select-all">{refLine}</p>}
        </details>
      )}

      {recoveryMessage && (
        <p className="mt-2 text-xs text-content-tertiary" aria-live="polite">
          {recoveryMessage}
        </p>
      )}

      {/* Actions */}
      <div className="flex items-center gap-2 mt-3">
        {action}
        {onRetry && !gone && (
          <Button
            type="button"
            onClick={handleRetry}
            // A refusal asking again won't change isn't the thing to do next.
            variant={retryable ? "primary" : "default"}
            size="sm"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            {canAutoRetry && !autoRetryPaused ? t("queryError.retryNow") : t("queryError.tryAgain")}
          </Button>
        )}
        {canAutoRetry && !compact && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => setAutoRetryPaused((current) => !current)}
          >
            {autoRetryPaused ? t("queryError.resumeAutoRetry") : t("queryError.pauseAutoRetry")}
          </Button>
        )}
        {/* A refusal is the cluster's rules, not a bug to report. */}
        {!compact && !gone && getStatus(error) !== 403 && (
          <Button
            type="button"
            onClick={() => void handleCopy()}
            size="sm"
          >
            <ClipboardCopy className="w-3.5 h-3.5" aria-hidden="true" />
            {copied ? t("queryError.copied") : t("queryError.copyForIssue")}
          </Button>
        )}
      </div>
    </div>
  );
});
