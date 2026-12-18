// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Modal dialog with animation, focus trapping, backdrop dismiss, and ESC support. */
import { X } from "lucide-react";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { useFocusTrap } from "@/hooks/useFocusTrap";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
type DialogSize = "sm" | "md" | "lg" | "xl" | "full";

interface DialogProps {
  /** Whether the dialog is visible */
  open: boolean;
  /** Called when the user requests to close (ESC, backdrop click, X) */
  onClose: () => void;
  /** Optional dialog title rendered in the header */
  title?: string;
  /** Optional description below the title */
  description?: string;
  /** Maximum width preset */
  size?: DialogSize;
  /** Show the built-in close (✕) button */
  showClose?: boolean;
  /** Disable backdrop dismiss (e.g. during loading) */
  preventBackdropClose?: boolean;
  /**
   * A change it started is running: Esc, the X and a click beside it wait,
   * so the dialog can say how it ended. Unlike preventBackdropClose, which
   * leaves Esc and the X to stop a wait.
   */
  busy?: boolean;
  /** Extra className on the dialog panel */
  className?: string;
  children: ReactNode;
}

interface DialogFooterProps {
  className?: string;
  children: ReactNode;
}


const sizeClass: Record<DialogSize, string> = {
  sm: "max-w-sm",
  md: "max-w-md",
  lg: "max-w-lg",
  xl: "max-w-2xl",
  full: "max-w-[calc(100vw-2rem)]",
};


const ANIMATION_MS = 150;


/**
 * The buttons, right-aligned over the dialog's bottom edge. Put it last in
 * the dialog's content: it stays in sight while the content scrolls.
 */
function DialogFooter({ className, children }: DialogFooterProps) {
  return (
    <div
      // Toasts keep clear of it (toastPlacement).
      data-dialog-footer=""
      className={cn(
        "sticky bottom-0 z-[1] -mx-6 -mb-4 mt-4 flex items-center justify-end gap-2 border-t border-border bg-surface-elevated px-6 py-4",
        className,
      )}
    >
      {children}
    </div>
  );
}


/**
 * Accessible modal dialog with entrance/exit animation.
 *
 * Focus is trapped while open and restored on close. The overlay (z-50)
 * blocks the rest of the page. It renders into <body>: inside the page, a
 * parent's stacking context would keep it under the dock.
 *
 * It fits the window at any size or zoom: the panel is at most the window's
 * height less a margin, its content scrolls under the title, and its footer
 * stays at the bottom. Content too tall even for that scrolls the overlay.
 */
const DialogRoot = memo(function Dialog({
  open,
  onClose,
  title,
  description,
  size = "md",
  showClose = true,
  preventBackdropClose = false,
  busy = false,
  className,
  children,
}: DialogProps) {
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const trapRef = useFocusTrap<HTMLDivElement>(open);
  const titleId = useId();
  const descId = useId();

  // Clean up timers on unmount
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  /** Animate out then fire the real onClose. */
  const animateClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    timerRef.current = setTimeout(() => {
      closingRef.current = false;
      setClosing(false);
      timerRef.current = null;
      onClose();
    }, ANIMATION_MS);
  }, [onClose]);

  // ESC key handler; not for a press something in it took first, such as a tooltip it hid.
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        if (!busy) animateClose();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [open, busy, animateClose]);

  if (!open) return null;

  return createPortal(
    <>
      {/* Backdrop */}
      <div
        className={cn(
          "fixed inset-0 z-50 bg-black/50",
          closing ? "motion-safe:animate-fade-out" : "motion-safe:animate-fade-in",
        )}
        aria-hidden="true"
      />

      {/* The overlay scrolls when even the panel's title and footer don't fit; a click beside the panel closes it. */}
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events -- Esc closes it from the keyboard */}
      <div
        className="fixed inset-0 z-50 overflow-y-auto"
        onClick={preventBackdropClose || busy ? undefined : (e) => { if (e.target === e.currentTarget || e.target === e.currentTarget.firstElementChild) animateClose(); }}
      >
        <div className="flex min-h-full items-start justify-center p-4 sm:items-center">
          <div
            ref={trapRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={title ? titleId : undefined}
            aria-describedby={description ? descId : undefined}
            className={cn(
              "relative flex max-h-[calc(100dvh-2rem)] w-full flex-col overflow-hidden rounded-2xl border border-border bg-surface-elevated shadow-dropdown",
              sizeClass[size],
              closing ? "motion-safe:animate-scale-out" : "motion-safe:animate-elastic-in",
              className,
            )}
          >
            {/* Header */}
            {(title || showClose) && (
              <div className="flex shrink-0 items-start gap-4 px-6 pt-5 pb-0">
                {title && (
                  <div className="flex-1 min-w-0">
                    <h2 id={titleId} className="text-base font-semibold text-content">
                      {title}
                    </h2>
                    {description && (
                      <p id={descId} className="kg-text-body text-content-secondary mt-1">{description}</p>
                    )}
                  </div>
                )}
                {showClose && (
                  <button
                    type="button"
                    onClick={animateClose}
                    disabled={busy}
                    aria-label={t("dialog.closeDialog")}
                    // The dialog opens on its own first control (useFocusTrap's SKIP_FIRST_FOCUS): the user came to use it.
                    data-skip-first-focus=""
                    className="w-7 h-7 rounded-lg flex items-center justify-center text-content-tertiary hover:text-content hover:bg-surface-inset focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent transition-colors cursor-pointer shrink-0 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-content-tertiary"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>
            )}

            {/* Body */}
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">{children}</div>
          </div>
        </div>
      </div>
    </>,
    document.body,
  );
});

/**
 * Public API - Dialog plus Dialog.Footer sub-component.
 */
export const Dialog = Object.assign(DialogRoot, { Footer: DialogFooter });
