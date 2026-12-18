// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Toasts, built on `sonner`. `kubeToast` shows success, error, warning,
 * info, action and loading toasts from anywhere.
 */
import { CheckCircle2, Info, Loader2, XCircle } from "lucide-react";
import { useEffect } from "react";
import { toast, Toaster } from "sonner";

import { ErrorReason } from "@/components/shared/ErrorReason";
import { t } from "@/i18n";
import type { ApiError } from "@/lib/api";
import { writeClipboard } from "@/lib/clipboard";
import { errorReason } from "@/lib/error-reason";
import { TOAST_DURATION_MS, useAppStore } from "@/stores/appStore";

import { useToastPlacement } from "./toastPlacement";

/**
 * Pre-styled Sonner `<Toaster>` with configurable position and duration.
 *
 * Mount this component once in the app root to enable the
 * {@link kubeToast} imperative API.
 */
export function KubeToaster() {
  const setting = useAppStore((s) => s.toastPosition);
  const duration = useAppStore((s) => s.toastDuration);
  // Clear of an open dialog's buttons.
  const { position, offset, mobileOffset } = useToastPlacement(setting);
  // Esc in the toasts (after Alt+T) is theirs, Sonner folds them away: it is
  // canceled for the dialogs under them, which leave a canceled Esc alone.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && e.target instanceof Element && e.target.closest("[data-sonner-toaster]")) e.preventDefault();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <Toaster
      position={position}
      offset={offset}
      mobileOffset={mobileOffset}
      duration={TOAST_DURATION_MS[duration]}
      gap={8}
      // Sonner adds its Alt+T shortcut to the region's name.
      containerAriaLabel={t("topBar.notifications")}
      toastOptions={{
        className:
          "!bg-[var(--surface-elevated)] !text-[var(--content)] !border !border-[var(--border)] !shadow-lg !rounded-xl !font-sans !text-sm !backdrop-blur-sm",
        descriptionClassName: "!text-[var(--content-tertiary)] !text-xs",
        closeButtonAriaLabel: t("common.close"),
        actionButtonStyle: {
          backgroundColor: "var(--accent)",
          // White on the dark theme's cyan is 2.4:1; the token is made for text on the accent.
          color: "var(--accent-contrast)",
          borderRadius: "0.375rem",
          fontWeight: 500,
          fontSize: "0.75rem",
          padding: "0.25rem 0.625rem",
        },
      }}
      icons={{
        success: <CheckCircle2 className="w-4 h-4 text-status-success motion-safe:animate-check-draw" aria-hidden="true" />,
        error: <XCircle className="w-4 h-4 text-status-error" aria-hidden="true" />,
        info: <Info className="w-4 h-4 text-accent" aria-hidden="true" />,
        loading: <Loader2 className="w-4 h-4 text-accent animate-spin" aria-hidden="true" />,
      }}
    />
  );
}

/** Resolve the effective toast duration: explicit override -> user setting -> fallback. */
function resolveToastDuration(explicitMs: number | undefined, fallbackMs: number): number {
  if (explicitMs !== undefined) return explicitMs;
  try {
    const stored = useAppStore.getState().toastDuration;
    return TOAST_DURATION_MS[stored] ?? fallbackMs;
  } catch {
    return fallbackMs;
  }
}

/**
 * How long a toast stays, or that and a button that goes on from it, such
 * as Open (sonner's action), and a close button, for one that stays until
 * closed (duration Infinity).
 */
type ToastOptions = number | { duration?: number; closeButton?: boolean; action?: { label: string; onClick: () => void } };
const durationOf = (o: ToastOptions | undefined) => (typeof o === "number" ? o : o?.duration);
const actionOf = (o: ToastOptions | undefined) => (typeof o === "object" ? { ...(o.action && { action: o.action }), ...(o.closeButton && { closeButton: true }) } : {});

/** Imperative toast helpers. */
export const kubeToast = {
  /** description goes under the message, for what else happened. */
  success(message: string, duration?: number, description?: string) {
    toast.success(message, { description, duration: resolveToastDuration(duration, 5000) });
  },
  error(message: string, options?: ToastOptions) {
    toast.error(message, { duration: resolveToastDuration(durationOf(options), 8000), ...actionOf(options) });
  },
  /**
   * An error toast for a failed request: what failed and the server's
   * message, with Kubernetes' own reason under it when it sent one (first
   * line, the rest on request). The request id, source and duration are
   * in the report Copy puts on the clipboard, for an issue.
   */
  apiError(prefix: string, error: unknown, duration?: number) {
    const apiErr = error as Partial<ApiError> | null;
    const msg = apiErr?.serverMessage || (error instanceof Error ? error.message : String(error));
    const display = prefix ? `${prefix}: ${msg}` : msg;
    const reason = errorReason(error, msg);
    const description = reason ? <ErrorReason text={reason} /> : undefined;

    if (apiErr?.requestId) {
      toast.error(display, {
        description,
        duration: resolveToastDuration(duration, 10_000),
        action: {
          label: t("common.copy"),
          onClick: () => {
            const report = typeof apiErr.toIssueReport === "function"
              ? apiErr.toIssueReport()
              : `${display}\nRef: ${apiErr.requestId}${apiErr.source ? `\nSource: ${apiErr.source}` : ""}${reason ? `\nDetail: ${reason}` : ""}`;
            void writeClipboard(report).catch(() => toast.error(t("resourceList.copyFailed")));
          },
        },
      });
    } else {
      toast.error(display, { description, duration: resolveToastDuration(duration, reason ? 10_000 : 8000) });
    }
  },
  warning(message: string, options?: ToastOptions) {
    toast.warning(message, { duration: resolveToastDuration(durationOf(options), 6000), ...actionOf(options) });
  },
  /** Says the user may not do something, with why under it when there is a reason. */
  refused(message: string, reason?: string) {
    toast.warning(message, { description: reason, duration: resolveToastDuration(undefined, 8000) });
  },
  info(message: string, duration?: number) {
    toast.info(message, { duration: resolveToastDuration(duration, 5000) });
  },
  action(message: string, actionLabel: string, onAction: () => void) {
    toast(message, {
      action: {
        label: actionLabel,
        onClick: onAction,
      },
    });
  },
  /** Show a spinner toast; pass the returned id back to update its text. */
  loading(message: string, id?: string | number) {
    return toast.loading(message, id !== undefined ? { id } : undefined);
  },
  promise<T>(
    promise: Promise<T>,
    msgs: { loading: string; success: string; error: string }
  ) {
    return toast.promise(promise, msgs);
  },
  /** Dismiss a specific toast by ID, or all toasts if no ID given. */
  dismiss(id?: string | number) {
    if (id !== undefined) toast.dismiss(id);
    else toast.dismiss();
  },
};
