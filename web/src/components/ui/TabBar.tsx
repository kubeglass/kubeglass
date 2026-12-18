// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Shared tab bar component for consistent tab navigation across all pages.
 *
 * Two visual variants: "pill" (the default, on hub pages) and "underline"
 * (on standalone tabbed pages).
 *
 * Supports count badges, health dots, group separators, and full keyboard navigation.
 */
import { memo, useCallback, useEffect, useRef } from "react";

import { focusOwnsKeys } from "@/lib/key-scope";
import { cn } from "@/lib/utils";


export interface TabItem {
  id: string;
  label: string;
  icon?: React.ElementType;
  /** Optional count badge */
  count?: number;
  /** Health indicator dot */
  health?: "ok" | "warn" | "error" | null;
  /** When true, renders a visual separator before this tab */
  groupSeparator?: boolean;
}

interface TabBarProps {
  tabs: readonly TabItem[];
  activeTab: string;
  onTabChange: (id: string) => void;
  /** Visual variant: "pill" for hubs, "underline" for standalone pages */
  variant?: "pill" | "underline";
  /** Accessible label for the tablist */
  ariaLabel: string;
  /** Optional resolver for the controlled tabpanel id */
  getPanelId?: (id: string) => string;
  /** Optional trailing content (filters, search, actions) rendered after the tabs */
  trailing?: React.ReactNode;
  className?: string;
  /** The page's main tabs: 1 to 9 switch to them. */
  numberKeys?: boolean;
}


export const TabBar = memo(function TabBar({
  tabs,
  activeTab,
  onTabChange,
  variant = "pill",
  ariaLabel,
  getPanelId = (id) => `panel-${id}`,
  trailing,
  className,
  numberKeys = false,
}: TabBarProps) {
  const tabListRef = useRef<HTMLDivElement>(null);

  // 1-9 switch the page's main tabs (useGlobalKeyboard); tabs inside a tab
  // don't take them, nor does a view with number keys of its own (the log
  // viewer's time ranges) while it has the focus.
  useEffect(() => {
    if (!numberKeys) return;
    const handler = (e: Event) => {
      if (focusOwnsKeys()) return;
      const detail = (e as CustomEvent<{ index: number }>).detail;
      if (detail.index >= 0 && detail.index < tabs.length) {
        const tab = tabs[detail.index];
        if (tab) onTabChange(tab.id);
      }
    };
    window.addEventListener("kubeglass:switch-tab", handler);
    return () => window.removeEventListener("kubeglass:switch-tab", handler);
  }, [tabs, onTabChange, numberKeys]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent, currentIndex: number) => {
      let nextIndex = -1;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        e.preventDefault();
        nextIndex = (currentIndex + 1) % tabs.length;
      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        e.preventDefault();
        nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
      } else if (e.key === "Home") {
        e.preventDefault();
        nextIndex = 0;
      } else if (e.key === "End") {
        e.preventDefault();
        nextIndex = tabs.length - 1;
      }
      if (nextIndex >= 0) {
        const tab = tabs[nextIndex];
        if (tab) {
          onTabChange(tab.id);
          const el = tabListRef.current?.querySelector(
            `[data-tab-index="${nextIndex}"]`,
          ) as HTMLElement | null;
          el?.focus();
        }
      }
    },
    [tabs, onTabChange],
  );

  const isPill = variant === "pill";

  return (
    <div
      className={cn(
        "flex items-center gap-2",
        isPill
          ? "px-4 pt-0.5 pb-1.5 border-b border-border"
          : "border-b border-border",
        className,
      )}
    >
      <div
        ref={tabListRef}
        role="tablist"
        aria-label={ariaLabel}
        // Tabs wrap rather than scroll (WCAG 1.4.10); wrapped rows get a little air between them.
        className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 gap-y-1.5"
      >
        {tabs.map((tab, index) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;

          return (
            <div key={tab.id} className="flex items-center shrink-0">
              {tab.groupSeparator && (
                <div
                  className="w-px h-5 bg-border mx-1 shrink-0"
                  aria-hidden="true"
                />
              )}
              <button
                role="tab"
                id={`tab-${tab.id}`}
                data-tab-index={index}
                aria-selected={isActive}
                aria-controls={getPanelId(tab.id)}
                tabIndex={isActive ? 0 : -1}
                onClick={() => onTabChange(tab.id)}
                onKeyDown={(e) => handleKeyDown(e, index)}
                className={cn(
                  "flex items-center gap-1.5 px-2.5 py-1.5 text-sm font-medium whitespace-nowrap sm:px-3",
                  "transition-colors duration-150 cursor-pointer",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:ring-offset-1",
                  isPill
                    ? cn(
                        "rounded-md",
                        isActive
                          ? "bg-accent-muted text-accent"
                          : "text-content-secondary hover:text-content hover:bg-surface-inset",
                      )
                    : cn(
                        "relative -mb-px border-b-2 rounded-t-md px-2.5 py-2 sm:px-4",
                        isActive
                          ? "border-accent text-accent"
                          : "border-transparent text-content-tertiary hover:text-content-secondary hover:border-border",
                      ),
                )}
              >
                {/* On phones the words alone, so more tabs fit on a line. */}
                {Icon && (
                  <Icon
                    className={cn(
                      "hidden size-4 shrink-0 transition-colors sm:block",
                      isActive
                        ? "text-accent"
                        : isPill
                          ? "text-content-secondary"
                          : "text-content-tertiary",
                    )}
                    aria-hidden="true"
                  />
                )}
                <span>{tab.label}</span>
                {tab.count != null && tab.count > 0 && (
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-xs font-medium tabular-nums transition-colors",
                      isActive
                        ? "bg-accent/10 text-accent"
                        : "bg-surface-inset text-content-tertiary",
                    )}
                  >
                    {tab.health && (
                      <span
                        className={cn(
                          "w-1.5 h-1.5 rounded-full",
                          tab.health === "ok" && "bg-status-success",
                          tab.health === "warn" && "bg-status-warning",
                          tab.health === "error" && "bg-status-error",
                        )}
                      />
                    )}
                    {tab.count > 999 ? "999+" : tab.count}
                  </span>
                )}
              </button>
            </div>
          );
        })}
      </div>
      {trailing && <div className="shrink-0">{trailing}</div>}
    </div>
  );
});
