// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * TerminalTypePicker - choosing what a new dock tab runs.
 *
 * Renders a card-based picker: Local Shell, Pod Exec, Pod logs and Node
 * Shell. Supports full keyboard navigation (arrow keys + Enter). Asked for
 * (the + button, the new tab key) it is a dialog that takes the focus and keeps it; when
 * an empty panel offers it on its own it takes nothing, so the page's keys
 * (j and k in a list) go on working.
 */
import {
  ChevronRight,
  Container,
  Keyboard,
  ScrollText,
  Server,
  TerminalSquare,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";

import { Kbd } from "@/components/ui";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { t } from "@/i18n";
import { HOLDS_NO_CHANGE } from "@/lib/key-scope";
import { localShellRefusal } from "@/lib/localShell";
import { cn } from "@/lib/utils";
import type { LocalShellOff } from "@/types/cluster";
import type { TerminalType } from "@/types/terminal";
interface TypeOption {
  readonly type: TerminalType;
  readonly label: string;
  readonly description: string;
  readonly icon: React.ElementType;
  readonly iconColor: string;
  readonly bgFrom: string;
  readonly bgTo: string;
  readonly hoverColor: string;
  readonly ringColor: string;
  readonly badge?: string;
}

const TYPE_OPTIONS: TypeOption[] = [
  {
    type: "local-shell",
    get label() { return t("terminalTypePicker.localShell"); },
    get description() { return t("terminalTypePicker.fullTerminalOnYour"); },
    icon: TerminalSquare,
    iconColor: "text-accent-purple",
    bgFrom: "from-accent-purple/20",
    bgTo: "to-accent-purple/10",
    hoverColor: "group-hover:text-accent-purple",
    ringColor: "ring-accent-purple/20",
  },
  {
    type: "pod-exec",
    get label() { return t("terminalTypePicker.podExec"); },
    get description() { return t("terminalTypePicker.executeAShellIn"); },
    icon: Container,
    iconColor: "text-accent",
    bgFrom: "from-accent/20",
    bgTo: "to-accent/10",
    hoverColor: "group-hover:text-accent",
    ringColor: "ring-accent/20",
  },
  {
    type: "pod-logs",
    get label() { return t("terminalTypePicker.podLogs"); },
    get description() { return t("terminalTypePicker.podLogsBody"); },
    icon: ScrollText,
    iconColor: "text-accent-teal",
    bgFrom: "from-accent-teal/20",
    bgTo: "to-accent-teal/10",
    hoverColor: "group-hover:text-accent-teal",
    ringColor: "ring-accent-teal/20",
  },
  {
    type: "node-shell",
    get label() { return t("terminalTypePicker.nodeShell"); },
    get description() { return t("terminalTypePicker.rootShellOnA"); },
    icon: Server,
    iconColor: "text-chart-4",
    bgFrom: "from-chart-4/20",
    bgTo: "to-chart-4/10",
    hoverColor: "group-hover:text-chart-4",
    ringColor: "ring-chart-4/20",
  },
];

interface TerminalTypePickerProps {
  localShellEnabled: boolean;
  /** Why the server kept the shell on this computer off though KubeGlass was started with --local-shell. */
  localShellOff?: LocalShellOff;
  nodeShellEnabled: boolean;
  /** Why no shell may open here (a read-only cluster); every shell is off then, logs stay. */
  shellsOff?: string;
  onSelect: (type: TerminalType) => void;
  onClose: () => void;
  /**
   * A dialog that takes the focus (the default), or, when the panel offers
   * it unasked, a part of the panel that leaves the focus where it is.
   */
  modal?: boolean;
}

export const TerminalTypePicker = memo(function TerminalTypePicker({
  localShellEnabled,
  localShellOff,
  nodeShellEnabled,
  shellsOff,
  onSelect,
  onClose,
  modal = true,
}: TerminalTypePickerProps) {
  const isOptionDisabled = useCallback(
    (option: TypeOption) =>
      (!!shellsOff && option.type !== "pod-logs") || (option.type === "local-shell" && !localShellEnabled) || (option.type === "node-shell" && !nodeShellEnabled),
    [shellsOff, localShellEnabled, nodeShellEnabled],
  );
  // -1 when every option is off: then none looks chosen.
  const firstEnabledIndex = TYPE_OPTIONS.findIndex((o) => !isOptionDisabled(o));
  const [focusedIndex, setFocusedIndex] = useState(firstEnabledIndex);
  // Over the dock only, not the page: the page above it stays in use.
  const dialogRef = useFocusTrap<HTMLDivElement>(modal, { modal: false });
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const moveFocus = useCallback((direction: 1 | -1) => {
    const count = TYPE_OPTIONS.length;
    let nextIndex = focusedIndex;

    for (let step = 0; step < count; step++) {
      nextIndex = (nextIndex + direction + count) % count;
      const option = TYPE_OPTIONS[nextIndex];
      if (option && !isOptionDisabled(option)) {
        setFocusedIndex(nextIndex);
        optionRefs.current[nextIndex]?.focus();
        return;
      }
    }
  }, [focusedIndex, isOptionDisabled]);

  // Asked for, it focuses the first option; offered, it leaves the focus alone.
  useEffect(() => {
    if (!modal) return;
    const frame = requestAnimationFrame(() => {
      optionRefs.current[firstEnabledIndex]?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [firstEnabledIndex, modal]);

  useEffect(() => {
    setFocusedIndex(firstEnabledIndex);
  }, [firstEnabledIndex]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      switch (e.key) {
        case "ArrowDown":
        case "ArrowRight": {
          e.preventDefault();
          moveFocus(1);
          break;
        }
        case "ArrowUp":
        case "ArrowLeft": {
          e.preventDefault();
          moveFocus(-1);
          break;
        }
        case "Enter":
        case " ": {
          e.preventDefault();
          const option = TYPE_OPTIONS[focusedIndex];
          if (option && !isOptionDisabled(option)) onSelect(option.type);
          break;
        }
        case "Escape":
          e.preventDefault();
          onClose();
          break;
      }
    },
    [focusedIndex, isOptionDisabled, moveFocus, onSelect, onClose],
  );

  // In a dock wider than it is tall (the default on a desktop) the options
  // stand side by side, so the chooser fits the dock's height. Taller than
  // the dock all the same, it scrolls from its top: its box grows the
  // centering wrapper (min-h-full) rather than spilling past the top edge.
  return (
    <div
      className={cn("@container absolute inset-0 z-10 overflow-y-auto p-3", modal ? "bg-surface/90 backdrop-blur-sm" : "bg-surface")}
      role={modal ? "dialog" : "group"}
      {...{ [HOLDS_NO_CHANGE]: modal ? "" : undefined }}
      aria-label={t("dock.newTab")}
      onKeyDown={handleKeyDown}
      onClick={(event) => {
        // A click beside the chooser, on the backdrop or the box that centers it.
        if (modal && (event.target === event.currentTarget || (event.target as HTMLElement).hasAttribute("data-backdrop"))) onClose();
      }}
    >
      <div className="flex min-h-full" data-backdrop="">
      <div
        ref={dialogRef}
        className="kg-dropdown-surface m-auto bg-surface-elevated border border-border rounded-2xl shadow-dropdown w-full max-w-100 @4xl:max-w-4xl flex flex-col shrink-0 animate-fade-in overflow-hidden"
      >
        {/* Gradient accent bar */}
        <div className="h-1 bg-gradient-to-r from-purple-500 via-accent to-orange-500 shrink-0" />

        {/* Header */}
        <div className="flex items-center justify-between px-5 pt-4 pb-2 @4xl:pt-3">
          <div>
            <h2 className="text-base font-semibold text-content">
              {t("dock.newTab")}
            </h2>
            {shellsOff ? (
              <p className="kg-text-small text-status-warning mt-0.5" role="status">{shellsOff}</p>
            ) : (
              <p className="text-xs text-content-tertiary mt-0.5">
                {t("dock.newTabHint")}
              </p>
            )}
          </div>
          <button
            onClick={onClose}
            className="inline-flex items-center justify-center w-7 h-7 rounded-lg text-content-tertiary hover:text-content hover:bg-surface-inset transition-all cursor-pointer"
            aria-label={t("common.close")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Options */}
        <div className="px-3 pb-2 @4xl:grid @4xl:grid-cols-4 @4xl:gap-2" role="listbox" aria-label={t("terminalTypePicker.terminalTypes")}>
          {TYPE_OPTIONS.map((opt, i) => {
            const Icon = opt.icon;
            const isLocal = opt.type === "local-shell";
            const showSectionDivider = opt.type === "pod-exec";
            const isFocused = focusedIndex === i;
            const isDisabled = isOptionDisabled(opt);

            return (
              <div key={opt.type} className="@4xl:flex">
                {/* Section divider before cluster options; side by side, the options need none. */}
                {showSectionDivider && (
                  <div className="flex items-center gap-2.5 px-2 pt-2 pb-1.5 @4xl:hidden">
                    <div className="flex-1 h-px bg-border" />
                    <span className="text-xs text-content-tertiary font-medium">
                      {t("common.cluster")}
                    </span>
                    <div className="flex-1 h-px bg-border" />
                  </div>
                )}

                <button
                  ref={(el) => {
                    optionRefs.current[i] = el;
                  }}
                  role="option"
                  aria-selected={isFocused}
                  aria-disabled={isDisabled}
                  disabled={isDisabled}
                  onClick={() => {
                    if (!isDisabled) onSelect(opt.type);
                  }}
                  className={cn(
                    "w-full flex items-center gap-3.5 px-3.5 py-3 rounded-xl transition-all cursor-pointer group",
                    // Side by side, the icon goes beside the label, so the row is as short as the dock.
                    "@4xl:grid @4xl:grid-cols-[auto_minmax(0,1fr)] @4xl:items-start @4xl:gap-x-2.5 @4xl:px-3 @4xl:py-2",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus",
                    isFocused
                      ? "bg-surface-inset ring-1 ring-accent/30"
                      : "hover:bg-surface-inset",
                    isDisabled && "opacity-60 cursor-not-allowed hover:bg-transparent",
                  )}
                  tabIndex={isFocused ? 0 : -1}
                >
                  {/* Icon */}
                  <div
                    className={cn(
                      "w-10 h-10 rounded-xl bg-gradient-to-br flex items-center justify-center shrink-0 ring-1 transition-shadow @4xl:size-8 @4xl:rounded-lg",
                      opt.bgFrom,
                      opt.bgTo,
                      opt.ringColor,
                      isFocused && "shadow-sm",
                    )}
                  >
                    <Icon className={cn("w-5 h-5", opt.iconColor)} />
                  </div>

                  {/* Text; a long word, such as the node shell hint's variable, wraps inside the card. */}
                  <div className="flex-1 text-left min-w-0 wrap-anywhere">
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          "text-sm font-medium text-content transition-colors",
                          opt.hoverColor,
                        )}
                      >
                        {opt.label}
                      </span>
                      {opt.badge && (
                        <span className="text-xs font-bold px-1.5 py-0.5 rounded-full bg-accent/10 text-accent leading-none">
                          {opt.badge}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-content-tertiary mt-0.5 leading-snug">
                      {opt.description}
                    </p>
                    {isLocal && !localShellEnabled && (
                      <p className="text-xs text-status-warning mt-0.5">
                        {localShellRefusal(localShellOff) ?? t("terminalTypePicker.notAvailableBackendLocal")}
                      </p>
                    )}
                    {opt.type === "node-shell" && !nodeShellEnabled && (
                      <p className="text-xs text-status-warning mt-0.5">
                        {t("terminalTypePicker.nodeShellOff")}
                      </p>
                    )}
                  </div>

                  {/* Arrow indicator */}
                  <ChevronRight
                    className={cn(
                      "w-4 h-4 shrink-0 transition-all @4xl:hidden",
                      isFocused
                        ? "text-content-secondary translate-x-0 opacity-100"
                        : "text-content-tertiary -translate-x-1 opacity-0 group-hover:translate-x-0 group-hover:opacity-70",
                    )}
                  />
                </button>
              </div>
            );
          })}
        </div>

        {/* Footer with keyboard hints; side by side the cards say it, and the dock has no room for it. */}
        <div className="px-4 py-2.5 border-t border-border flex items-center gap-4 text-xs text-content-tertiary @4xl:hidden">
          <Keyboard className="w-3 h-3 shrink-0 opacity-50" />
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-1">
              <Kbd className="text-content-tertiary">
                ↑
              </Kbd>
              <Kbd className="text-content-tertiary">
                ↓
              </Kbd>
              <span className="ml-0.5">{t("terminalTypePicker.navigate")}</span>
            </span>
            <span className="flex items-center gap-1">
              <Kbd className="text-content-tertiary">
                ⏎
              </Kbd>
              <span className="ml-0.5">{t("terminalTypePicker.select")}</span>
            </span>
            <span className="flex items-center gap-1">
              <Kbd className="text-content-tertiary">{/* i18n-ignore */}
                esc
              </Kbd>
              <span className="ml-0.5">{t("common.close")}</span>
            </span>
          </div>
        </div>
      </div>
      </div>
    </div>
  );
});
