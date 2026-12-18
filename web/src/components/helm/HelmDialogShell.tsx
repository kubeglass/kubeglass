// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The frame of the install and upgrade dialogs: the whole screen on a
 * phone, a large panel otherwise, with room for an editor. Escape asks to
 * close (unless the editor used it), Ctrl/Cmd+Enter runs the main action.
 */
import { X } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useId } from "react";
import { createPortal } from "react-dom";

import { Button } from "@/components/ui";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { t } from "@/i18n";

export function HelmDialogShell({ title, description, icon, onRequestClose, onSubmit, footer, children }: {
  title: string;
  description?: ReactNode;
  icon?: ReactNode;
  onRequestClose: () => void;
  /** Ctrl/Cmd+Enter. */
  onSubmit?: () => void;
  footer: ReactNode;
  children: ReactNode;
}) {
  const trapRef = useFocusTrap<HTMLDivElement>(true);
  const titleId = useId();
  const descId = useId();

  // Escape after the editor had it (its find widget, a suggestion);
  // Ctrl/Cmd+Enter before, as the values editor would add a line with it.
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.key === "Escape" && !e.defaultPrevented) {
      e.preventDefault();
      onRequestClose();
    }
  });
  const onSubmitKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing && onSubmit) {
      e.preventDefault();
      e.stopPropagation();
      onSubmit();
    }
  });
  useEffect(() => {
    const handler = (e: KeyboardEvent) => onKey(e);
    const submit = (e: KeyboardEvent) => onSubmitKey(e);
    window.addEventListener("keydown", handler);
    window.addEventListener("keydown", submit, true);
    return () => {
      window.removeEventListener("keydown", handler);
      window.removeEventListener("keydown", submit, true);
    };
  }, []);

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center sm:p-6">
      <div className="absolute inset-0 bg-black/50" aria-hidden="true" onClick={onRequestClose} />
      <div
        ref={trapRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        className="relative flex h-full w-full flex-col overflow-hidden border-border bg-surface-elevated shadow-dropdown motion-safe:animate-fade-in sm:h-[min(calc(100dvh-3rem),57.5rem)] sm:max-w-[77.5rem] sm:rounded-xl sm:border"
      >
        <div className="flex shrink-0 items-start gap-3 border-b border-border px-4 py-3 sm:px-5">
          {icon}
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="truncate text-sm font-semibold text-content">{title}</h2>
            {description && <p id={descId} className="mt-0.5 truncate text-xs text-content-secondary">{description}</p>}
          </div>
          {/* The dialog opens on its first field, not on Close. */}
          <Button size="sm" className="px-1.5" onClick={onRequestClose} aria-label={t("common.close")} data-skip-first-focus="">
            <X className="size-4" aria-hidden />
          </Button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col">{children}</div>
        <div className="shrink-0 border-t border-border px-4 py-3 sm:px-5">{footer}</div>
      </div>
    </div>,
    document.body,
  );
}
