// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { ChevronDown, ChevronRight, Home } from "lucide-react";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";

import { Tooltip } from "@/components/ui/Tooltip";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
/** A single segment in the breadcrumb trail. */
interface BreadcrumbItem {
  label: string;
  path?: string;
  /** Sibling items for VS Code-style dropdown navigation. */
  siblings?: { label: string; path: string; active?: boolean }[];
}

interface BreadcrumbProps {
  items: BreadcrumbItem[];
}

/** Breadcrumb navigation with delayed tooltips and staggered fade-in. */
export const Breadcrumb = React.memo(function Breadcrumb({ items }: BreadcrumbProps) {
  const computedItems = useMemo(
    () => items.map((item, i) => ({ ...item, isLast: i === items.length - 1 })),
    [items],
  );

  return (
    // The padding, taken back by the margin, leaves the links' focus rings room inside the clipping edge.
    <nav className="-m-1 flex min-w-0 items-center gap-1.5 overflow-hidden p-1 text-sm text-content-tertiary" aria-label={t("breadcrumb.label")}>
      <ol className="flex items-center gap-1.5 list-none m-0 p-0 min-w-0 whitespace-nowrap">
        {/* Home link - always present; icon only, so a tooltip names it. ui/Tooltip draws in the body, past the nav's clipping. */}
        <li>
          <Tooltip content={t("common.home")} placement="bottom" describes={false}>
            <Link
              to="/"
              className={cn(
                "flex items-center gap-1 rounded-md p-1 -m-1",
                "hover:text-accent hover:bg-accent/5",
                "transition-all duration-150",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:ring-offset-1 focus-visible:ring-offset-surface",
              )}
            >
              <Home className="w-3.5 h-3.5" aria-hidden="true" />
              <span className="sr-only">{t("common.home")}</span>
            </Link>
          </Tooltip>
        </li>

        {computedItems.map((item, i) => (
          <li
            key={`${item.label}-${i}`}
            // On a phone only the first and last steps fit; the last one shortens.
            className={cn("flex items-center gap-1.5 animate-fade-in", i > 0 && !item.isLast && "hidden sm:flex", item.isLast && "min-w-0 [&>span]:truncate")}
            style={{ animationDelay: `${i * 40}ms`, animationFillMode: "backwards" }}
          >
            <ChevronRight className="w-3 h-3 text-content-tertiary/40 flex-shrink-0" aria-hidden="true" />

            {item.siblings && item.siblings.length > 0 ? (
              /* VS Code-style dropdown breadcrumb - click to see siblings */
              <BreadcrumbDropdown item={item} isLast={item.isLast} />
            ) : item.path && !item.isLast ? (
              /* Intermediate link: its text says where it goes. */
              <Link
                to={item.path}
                className={cn(
                  "rounded-md px-1.5 py-0.5 -mx-1.5 -my-0.5",
                  "hover:text-accent hover:bg-accent/5",
                  "transition-all duration-150",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:ring-offset-1 focus-visible:ring-offset-surface",
                )}
              >
                {item.label}
              </Link>
            ) : (
              /* Current page or non-linked segment - no tooltip (avoids redundancy) */
              <span
                className={cn("font-medium", item.isLast ? "text-content" : "text-content-secondary")}
                {...(item.isLast ? { "aria-current": "page" as const } : {})}
              >
                {item.label}
              </span>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
});

/**
 * Click a breadcrumb segment to reveal a dropdown of sibling items.
 * Mirrors VS Code's breadcrumb navigation: hover to preview, click to navigate.
 */
function BreadcrumbDropdown({ item, isLast }: { item: BreadcrumbItem & { isLast: boolean }; isLast: boolean }) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const navigate = useNavigate();

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const handleClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
        setFilter("");
        triggerRef.current?.focus();
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Closes the list only, not the page as well.
        e.preventDefault();
        setOpen(false);
        setFilter("");
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handleClick);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleClick);
      document.removeEventListener("keydown", handleKey);
    };
  }, [open]);

  // Focus filter input when opened
  useEffect(() => {
    if (open) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const filteredSiblings = useMemo(() => {
    if (!item.siblings) return [];
    if (!filter) return item.siblings;
    const lower = filter.toLowerCase();
    return item.siblings.filter((s) => s.label.toLowerCase().includes(lower));
  }, [item.siblings, filter]);

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          "flex items-center gap-0.5 rounded-md px-1.5 py-0.5 -mx-1.5 -my-0.5",
          "hover:text-accent hover:bg-accent/5",
          "transition-all duration-150",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus",
          isLast ? "font-medium text-content" : "text-content-secondary",
          open && "bg-accent/5 text-accent",
        )}
        aria-expanded={open}
        aria-haspopup="listbox"
      >
        <span>{item.label}</span>
        <ChevronDown className={cn("w-3 h-3 transition-transform duration-150", open && "rotate-180")} />
      </button>

      {open && (
        <div
          className={cn(
            "absolute left-0 top-full mt-1 z-50 min-w-[200px] max-w-[min(320px,calc(100vw-1.5rem))]",
            "rounded-lg border border-border/60 bg-surface-elevated shadow-dropdown backdrop-blur-xl",
            "motion-safe:animate-scale-in origin-top-left",
            "overflow-hidden",
          )}
          role="listbox"
          aria-label={t("breadcrumb.siblings", { label: item.label })}
        >
          {/* Filter input */}
          {item.siblings && item.siblings.length > 5 && (
            <div className="px-2 pt-2 pb-1">
              <input
                ref={inputRef}
                type="text"
                placeholder={t("common.filterPlaceholder")}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                className={cn(
                  "w-full px-2 py-1 text-xs rounded bg-surface-inset border border-border/40",
                  "placeholder:text-content-tertiary/50",
                  "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus",
                )}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && filteredSiblings.length === 1 && filteredSiblings[0]?.path) {
                    void navigate(filteredSiblings[0].path);
                    setOpen(false);
                    setFilter("");
                  }
                }}
              />
            </div>
          )}

          {/* Sibling list */}
          <div className="max-h-[240px] overflow-y-auto py-1">
            {filteredSiblings.length === 0 ? (
              <div className="px-3 py-2 text-xs text-content-tertiary">{t("common.noMatches")}</div>
            ) : (
              filteredSiblings.map((sibling) => (
                <button
                  key={sibling.path}
                  onClick={() => {
                    void navigate(sibling.path);
                    setOpen(false);
                    setFilter("");
                  }}
                  className={cn(
                    "flex items-center gap-2 w-full text-left px-3 py-1.5 text-xs",
                    "hover:bg-accent/8 transition-colors",
                    "focus-visible:outline-none focus-visible:bg-accent/8",
                    sibling.active
                      ? "text-accent font-medium bg-accent/5"
                      : "text-content-secondary",
                  )}
                  role="option"
                  aria-selected={sibling.active}
                >
                  {sibling.active && (
                    <span className="w-1.5 h-1.5 rounded-full bg-accent shrink-0" />
                  )}
                  <span className="truncate">{sibling.label}</span>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
