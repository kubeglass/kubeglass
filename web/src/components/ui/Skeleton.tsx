// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Animated loading placeholder with text, circle, and rectangle variants. */
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
type SkeletonVariant = "rect" | "circle" | "text";

interface SkeletonProps {
  /** Shape preset */
  variant?: SkeletonVariant;
  /** Number of text lines (only applies to variant="text") */
  lines?: number;
  /** Extra Tailwind classes for sizing, spacing, etc. */
  className?: string;
  /**
   * Part of a larger loading area that already says "Loading" (a list, a
   * panel): no announcement of its own, so a screen reader hears it once.
   */
  quiet?: boolean;
}

const variantClass: Record<SkeletonVariant, string> = {
  rect: "rounded",
  circle: "rounded-full",
  text: "rounded h-3",
};

/**
 * Animated shimmer placeholder for loading states, visible on every
 * surface in both themes (.kg-skeleton tints the text color).
 *
 * Use instead of raw `<div className="kg-skeleton …">` to ensure
 * consistent shape presets and accessible hidden-text.
 */
export function Skeleton({ variant = "rect", lines, className, quiet }: SkeletonProps) {
  const a11y = quiet ? { "aria-hidden": true } : { role: "status", "aria-label": t("skeleton.loading") };
  if (variant === "text" && lines && lines > 1) {
    return (
      <div className="space-y-2" {...a11y}>
        {Array.from({ length: lines }, (_, i) => (
          <div
            key={i}
            className={cn(
              "kg-skeleton",
              variantClass.text,
              // Last line is shorter for realistic text appearance
              i === lines - 1 ? "w-3/4" : "w-full",
              className,
            )}
          />
        ))}
      </div>
    );
  }

  return <div {...a11y} className={cn("kg-skeleton", variantClass[variant], className)} />;
}
