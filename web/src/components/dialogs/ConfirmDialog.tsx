// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Modal confirmation dialog with danger/warning variants, optional type-to-confirm,
 * and an imperative `confirm()` promise API. Given a guard, it says when the
 * cluster is production or GitOps can undo the change, and on production
 * asks for a name before a change that deletes or stops something.
 */
import { AlertTriangle, Trash2, X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { Button, Select } from "@/components/ui";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { useOnChange } from "@/hooks/useOnChange";
import { t, Trans } from "@/i18n";
import type { ChangeGuard } from "@/lib/change-guard";
import type { OwnerTarget } from "@/lib/dependents";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

import { GuardNotices, useGuard } from "./GuardNotices";
import { OwnedObjects } from "./OwnedObjects";

/** How to delete: kubectl delete's --grace-period and --cascade. */
export interface DeleteChoice {
  /** Seconds the containers get to stop; 0 removes the object at once (kubectl delete --force). Unset: the object's own. */
  gracePeriod?: number;
  /** What happens to the objects it owns; unset: background, as kubectl does. */
  propagation?: Cascade;
}

export type Cascade = "Background" | "Foreground" | "Orphan";

/** Which delete options the dialog offers. */
export interface DeleteOptions {
  /** Offer a grace period (pods). */
  gracePeriod?: boolean;
  /** The grace period it starts with: 0 to force. */
  initialGrace?: number;
  /** Offer what happens to owned objects (workloads and anything that owns others). */
  cascade?: boolean;
  /** The object, to list what it owns (one object of a kind that owns others). */
  owner?: OwnerTarget;
}

const CASCADES: Cascade[] = ["Background", "Foreground", "Orphan"];

interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  /** With delete options, the user's choice. */
  onConfirm: (choice: DeleteChoice) => void;
  title?: string;
  description?: string | ReactNode;
  /** Text shown on the confirm button */
  confirmLabel?: string;
  /** Text shown on the cancel button */
  cancelLabel?: string;
  /** "danger" shows a red destructive button, "warning" shows amber */
  variant?: "danger" | "warning" | "default";
  /** If true, user must type this string to confirm (like GitHub delete repos) */
  confirmText?: string;
  /** What the change does to the current cluster, for its production and GitOps notices. */
  guard?: ChangeGuard;
  /** Whether the confirm action is in progress */
  loading?: boolean;
  /** Grace period and cascade fields, for a delete. */
  deleteOptions?: DeleteOptions;
}

/**
 * The grace period typed: undefined when empty (the pod's own), whole
 * seconds 0 or more, or NaN for anything else. kubectl ignores a negative
 * --grace-period; the field asks for it empty instead.
 */
function parseGrace(grace: string): number | undefined {
  const s = grace.trim();
  if (s === "") return undefined;
  const n = Number(s);
  return Number.isInteger(n) && n >= 0 ? n : NaN;
}

/** The grace period and cascade fields of a delete. */
function DeleteFields({ options, grace, setGrace, cascade, setCascade }: {
  options: DeleteOptions;
  grace: string;
  setGrace: (v: string) => void;
  cascade: Cascade;
  setCascade: (v: Cascade) => void;
}) {
  const graceId = useId();
  const graceHintId = useId();
  const seconds = parseGrace(grace);
  const invalid = Number.isNaN(seconds);
  const graceHint = invalid
    ? t("deleteOptions.graceInvalid")
    : seconds === undefined ? t("deleteOptions.graceDefault")
      : seconds === 0 ? t("deleteOptions.graceNow") : t("deleteOptions.graceSeconds", { count: seconds });
  return (
    <div className="space-y-3 rounded-lg border border-border p-3">
      {options.gracePeriod && (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-3">
            <label htmlFor={graceId} className="text-sm font-medium text-content">{t("deleteOptions.grace")}</label>
            {/* Text, not a number field: that reads "2e" or "-" as empty, so the hint couldn't say it's wrong. */}
            <input
              id={graceId}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              value={grace}
              onChange={(e) => setGrace(e.target.value)}
              placeholder={t("deleteOptions.gracePlaceholder")}
              aria-describedby={graceHintId}
              aria-invalid={invalid || undefined}
              className="kg-input h-8 w-28 text-sm tabular-nums"
            />
          </div>
          <p id={graceHintId} className={cn("text-xs", invalid ? "text-status-error" : seconds === 0 ? "text-status-warning" : "text-content-tertiary")}>{graceHint}</p>
        </div>
      )}
      {options.owner && <OwnedObjects owner={options.owner} cascade={cascade} />}
      {options.cascade && (
        <div className="space-y-1">
          <Select
            label={t("deleteOptions.cascade")}
            value={cascade}
            onChange={(v) => setCascade(v as Cascade)}
            options={CASCADES.map((c) => ({ value: c, label: t(`deleteOptions.cascades.${c}`) }))}
            wrapperClassName="flex"
            className="w-full"
          />
          <p className="text-xs text-content-tertiary">{t(`deleteOptions.cascadeHints.${cascade}`)}</p>
        </div>
      )}
    </div>
  );
}

/** What the fields say, for onConfirm: only what differs from kubectl's defaults. */
function deleteChoice(options: DeleteOptions | undefined, grace: string, cascade: Cascade): DeleteChoice {
  const choice: DeleteChoice = {};
  const seconds = parseGrace(grace);
  if (options?.gracePeriod && seconds !== undefined && !Number.isNaN(seconds)) choice.gracePeriod = seconds;
  if (options?.cascade && cascade !== "Background") choice.propagation = cascade;
  return choice;
}

/**
 * Controlled confirmation dialog.
 *
 * Supports three visual variants (`danger`, `warning`, `default`),
 * an optional type-to-confirm input, and a loading spinner on the
 * confirm button. Focus is trapped inside the dialog while open.
 */
export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title = t("confirmDialog.title"),
  description,
  confirmLabel = t("confirmDialog.confirm"),
  cancelLabel = t("common.cancel"),
  variant = "default",
  confirmText: callerText,
  guard,
  loading = false,
  deleteOptions,
}: ConfirmDialogProps) {
  const { notices, typeText } = useGuard(guard);
  const confirmText = callerText ?? typeText;
  const [typed, setTyped] = useState("");
  const [grace, setGrace] = useState("");
  const [cascade, setCascade] = useState<Cascade>("Background");
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const animateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const trapRef = useFocusTrap<HTMLDivElement>(open);
  const titleId = useId();
  const descId = useId();
  const noticesId = useId();

  // Start fresh each time the dialog opens.
  useOnChange(open, (isOpen) => {
    if (!isOpen) return;
    setTyped("");
    setClosing(false);
    setGrace(deleteOptions?.initialGrace === undefined ? "" : String(deleteOptions.initialGrace));
    setCascade("Background");
  });

  useEffect(() => {
    if (open) {
      closingRef.current = false;
      // Let useFocusTrap handle initial focus - override only when we need
      // a specific element (confirmText input vs cancel button).
      // requestAnimationFrame ensures the DOM is painted first.
      requestAnimationFrame(() => {
        if (confirmText) inputRef.current?.focus();
        else cancelRef.current?.focus();
      });
    }
  }, [open, confirmText]);

  // Clean up animation timer on unmount to prevent stale state updates.
  useEffect(() => {
    return () => {
      if (animateTimerRef.current) clearTimeout(animateTimerRef.current);
    };
  }, []);

  /** Trigger exit animation, then call the provided callback after it completes. */
  const animateOut = useCallback((cb: () => void) => {
    if (closingRef.current) return;          // already closing
    closingRef.current = true;
    setClosing(true);
    animateTimerRef.current = setTimeout(() => {
      closingRef.current = false;
      setClosing(false);
      animateTimerRef.current = null;
      cb();
    }, 150);
  }, []);

  const graceValid = !Number.isNaN(parseGrace(grace));
  const canConfirm = (confirmText ? typed === confirmText : true) && graceValid;

  const triggerClose = useCallback(() => animateOut(onClose), [animateOut, onClose]);

  const triggerConfirm = useCallback(() => {
    if (!canConfirm || loading) return;
    const choice = deleteChoice(deleteOptions, grace, cascade);
    animateOut(() => onConfirm(choice));
  }, [canConfirm, loading, animateOut, onConfirm, deleteOptions, grace, cascade]);

  // Close on Escape. Not on the press that opened it: Esc in a list asks
  // about unsaved work before it closes the pane, and the dialog it opens
  // starts listening while that press is still on its way to the window.
  // Nor on one something in it took first, such as a tooltip it hid.
  useEffect(() => {
    if (!open) return;
    // On the clock key events are stamped with.
    const openedAt = new Event("open").timeStamp;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && e.timeStamp >= openedAt) { e.preventDefault(); triggerClose(); }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [open, triggerClose]);

  if (!open) return null;

  const showDeleteFields = !!deleteOptions && !!(deleteOptions.gracePeriod || deleteOptions.cascade || deleteOptions.owner);
  const hasFields = showDeleteFields || notices.length > 0 || !!confirmText;
  const iconColor = variant === "danger" ? "text-status-error" : variant === "warning" ? "text-status-warning" : "text-accent";
  const iconBg = variant === "danger" ? "bg-status-error-muted" : variant === "warning" ? "bg-status-warning-muted" : "bg-accent-muted";
  const btnClass = variant === "danger"
    ? "bg-status-error hover:bg-status-error/80 text-accent-contrast border-status-error"
    : variant === "warning"
      ? "bg-status-warning hover:bg-status-warning/80 text-accent-contrast border-status-warning"
      : "";

  return (
    <>
      {/* Backdrop */}
      <div
        className={cn("fixed inset-0 z-50 bg-black/50 backdrop-blur-sm", closing ? "motion-safe:animate-fade-out" : "motion-safe:animate-fade-in")}
        aria-hidden="true"
      />

      {/* Dialog: at most the window's height; the fields scroll between the title and the buttons. */}
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- Esc closes it from the keyboard */}
      <div className="fixed inset-0 z-50 overflow-y-auto" onClick={(e) => { if (e.target === e.currentTarget || e.target === e.currentTarget.firstElementChild) triggerClose(); }}>
        <div className="flex min-h-full items-start justify-center p-4 sm:items-center">
          <div
            ref={trapRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={notices.length > 0 ? `${descId} ${noticesId}` : descId}
            className={cn("relative flex max-h-[calc(100dvh-2rem)] w-full max-w-md flex-col bg-surface-elevated border border-border rounded-2xl shadow-dropdown", closing ? "motion-safe:animate-scale-out" : "motion-safe:animate-elastic-in")}>
            {/* Close button */}
            <button
              onClick={triggerClose}
              aria-label={t("confirmDialog.closeDialog")}
              className="absolute top-3 right-3 z-[1] w-7 h-7 rounded-lg flex items-center justify-center text-content-tertiary hover:text-content hover:bg-surface-inset transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:outline-none"
            >
              <X className="w-4 h-4" />
            </button>

            {/* Icon + Title */}
            <div className="flex shrink-0 items-start gap-4 p-4 pb-0">
              <div className={cn("w-10 h-10 rounded-xl flex items-center justify-center shrink-0", iconBg)}>
                {variant === "danger" ? (
                  <Trash2 className={cn("w-5 h-5", iconColor)} />
                ) : (
                  <AlertTriangle className={cn("w-5 h-5", iconColor)} />
                )}
              </div>
              <div className="min-w-0 pt-0.5 pr-6">
                <h3 id={titleId} className="break-words text-base font-semibold text-content">{title}</h3>
                {description && (
                  <div id={descId} className="text-sm text-content-secondary mt-1">
                    {description}
                  </div>
                )}
              </div>
            </div>

            {hasFields && (
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
                {showDeleteFields && deleteOptions && (
                  <DeleteFields options={deleteOptions} grace={grace} setGrace={setGrace} cascade={cascade} setCascade={setCascade} />
                )}

                <GuardNotices notices={notices} id={noticesId} />

                {/* Type-to-confirm */}
                {/* The instruction is the field's label; the field stays empty, as nothing is typed yet. */}
                {confirmText && (
                  <label className="block space-y-2">
                    <span className="block text-xs text-content-secondary">
                      <Trans k="confirmDialog.typeToConfirm" values={{ text: <code className="whitespace-nowrap px-1.5 py-0.5 rounded bg-surface-inset text-status-error font-mono text-xs">{confirmText}</code> }} />
                    </span>
                    <input
                      ref={inputRef}
                      type="text"
                      value={typed}
                      onChange={(e) => setTyped(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter" && canConfirm) triggerConfirm(); }}
                      className={cn(
                        "kg-input w-full text-sm font-mono",
                        typed === confirmText && "border-status-success focus-visible:border-status-success"
                      )}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </label>
                )}
              </div>
            )}

            {/* Actions: in sight however much there is above them. */}
            <div className={cn("flex shrink-0 items-center justify-end gap-3 px-4 pb-4", hasFields ? "pt-2" : "pt-6")}>
              <Button
                ref={cancelRef}
                onClick={triggerClose}
                className="px-4 py-2 text-sm"
                disabled={loading || closing}
              >
                {cancelLabel}
              </Button>
              <Button
                onClick={triggerConfirm}
                disabled={!canConfirm || loading || closing}
                variant={variant === "danger" || variant === "warning" ? "default" : "primary"}
                className={cn(
                  "inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium rounded-[var(--radius-md)] transition-all cursor-pointer border",
                  btnClass,
                  (!canConfirm || loading) && "opacity-50 cursor-not-allowed"
                )}
              >
                {loading && (
                  <svg className="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none">
                    <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" className="opacity-25" />
                    <path d="M4 12a8 8 0 018-8" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                  </svg>
                )}
                {confirmLabel}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

/** Options accepted by the imperative {@link confirm} function. */
interface ConfirmOptions {
  title?: string;
  description?: string | ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: "danger" | "warning" | "default";
  confirmText?: string;
  /** What the change does to the current cluster: see ConfirmDialog. */
  guard?: ChangeGuard;
  /** Grace period and cascade fields: see confirmDelete. */
  deleteOptions?: DeleteOptions;
}

/** false when canceled; the delete options chosen (none for a plain confirm) when confirmed. */
type ConfirmResult = false | DeleteChoice;

type ConfirmResolver = { resolve: (value: ConfirmResult) => void } | null;

/** What the provider shows, and the cluster it was asked on. */
type ConfirmConfig = ConfirmOptions & { open: boolean; cluster?: string };

let globalResolver: ConfirmResolver = null;
let globalSetConfig: ((config: ConfirmConfig) => void) | null = null;

/**
 * Call this from any component to show a confirmation dialog.
 * Returns a promise that resolves to true (confirmed) or false (canceled),
 * once the dialog has closed.
 *
 * If a previous confirmation is still pending, it is automatically
 * rejected (resolved as `false`) before the new one is shown, preventing
 * leaked promises.
 *
 *   const confirmed = await confirm({ title: "Delete pod?", variant: "danger" });
 *   if (confirmed) { ... }
 */
export function confirm(opts: ConfirmOptions): Promise<boolean> {
  return ask(opts).then((r) => r !== false);
}

/**
 * Asks before a delete, with fields for its grace period and cascade, and
 * resolves to what was chosen, or null when the user cancels.
 *
 *   const choice = await confirmDelete({ title, deleteOptions: { gracePeriod: true } });
 *   if (choice) await deleteWith(choice);
 */
export function confirmDelete(opts: ConfirmOptions & { deleteOptions: DeleteOptions }): Promise<DeleteChoice | null> {
  return ask(opts).then((r) => (r === false ? null : r));
}

function ask(opts: ConfirmOptions): Promise<ConfirmResult> {
  return new Promise<ConfirmResult>((resolve) => {
    // Reject the previous pending confirmation (if any) to avoid leaked promises.
    if (globalResolver) {
      globalResolver.resolve(false);
    }
    globalResolver = { resolve };
    globalSetConfig?.({ ...opts, open: true, cluster: useAppStore.getState().currentContext });
  });
}

/** Gives the pending confirmation its answer. */
function answer(result: ConfirmResult) {
  globalResolver?.resolve(result);
  globalResolver = null;
}

/**
 * Provider component that backs the imperative {@link confirm} API.
 *
 * Mount once at the application root. It renders a hidden
 * `<ConfirmDialog>` that is controlled by the module-level
 * `globalSetConfig` / `globalResolver` singletons. A switch to another
 * cluster while it is open cancels it, since the change was asked about the
 * cluster before. The palette and the cluster switcher don't open over it
 * (key-scope's changeDialogOpen), but the browser's Back and Forward can
 * still move the tab to another cluster.
 */
export function ConfirmProvider() {
  const [config, setConfig] = useState<ConfirmConfig>({ open: false });

  useEffect(() => {
    globalSetConfig = setConfig;
    return () => { globalSetConfig = null; };
  }, []);

  // The dialog's own Cancel, Esc and Confirm, at the end of its close
  // animation: it closes, and its focus trap gives the focus back, before
  // the caller gets the answer. A focus the caller gives then (the next
  // repository after a remove) stays, where the closing dialog's trap took
  // it back.
  const handleClose = useCallback(() => {
    flushSync(() => setConfig((c) => ({ ...c, open: false })));
    answer(false);
  }, []);

  const handleConfirm = useCallback((choice: DeleteChoice) => {
    flushSync(() => setConfig((c) => ({ ...c, open: false })));
    answer(choice);
  }, []);

  // Closed in the same update as the switch; the caller gets a cancel.
  useEffect(() => {
    if (!config.open) return;
    const asked = config.cluster;
    return useAppStore.subscribe((s) => {
      if (s.currentContext !== asked) {
        setConfig((c) => ({ ...c, open: false }));
        answer(false);
      }
    });
  }, [config.open, config.cluster]);

  return (
    <ConfirmDialog
      open={config.open}
      onClose={handleClose}
      onConfirm={handleConfirm}
      title={config.title}
      description={config.description}
      confirmLabel={config.confirmLabel}
      cancelLabel={config.cancelLabel}
      variant={config.variant}
      confirmText={config.confirmText}
      guard={config.guard}
      deleteOptions={config.deleteOptions}
    />
  );
}
