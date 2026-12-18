// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Determinate and indeterminate progress bar built on `kg-progress`
 * CSS tokens. Supports status colors, gradient variant, and labeling.
 */
import { type HTMLAttributes, type Ref } from "react";

import { cn } from "@/lib/utils";

type ProgressVariant =
  | "default"
  | "success"
  | "warning"
  | "error"
  | "gradient";

type ProgressSize = "sm" | "md" | "lg";

interface ProgressBarProps extends HTMLAttributes<HTMLDivElement> {
  /** Current value (0-max) */
  value?: number;
  /** Maximum value (default: 100) */
  max?: number;
  /** Semantic color variant */
  variant?: ProgressVariant;
  /** Track size */
  size?: ProgressSize;
  /** Accessible label */
  label?: string;
  /** Show percentage text after the bar */
  showValue?: boolean;
  /** Indeterminate (no known value) - shows animated shimmer */
  indeterminate?: boolean;
  /** Forwarded ref */
  ref?: Ref<HTMLDivElement>;
}

const sizeClass: Record<ProgressSize, string> = {
  sm: "kg-progress-sm",
  md: "",
  lg: "kg-progress-lg",
};

export function ProgressBar({
  value = 0,
  max = 100,
  variant = "default",
  size = "md",
  label,
  showValue,
  indeterminate,
  className,
  ref,
  ...rest
}: ProgressBarProps) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  const variantCls = variant !== "default" ? variant : "";

  return (
    <div className={cn("flex items-center gap-2", className)} ref={ref} {...rest}>
      <div
        className={cn("kg-progress flex-1", sizeClass[size])}
        role="progressbar"
        aria-valuenow={indeterminate ? undefined : value}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-label={label}
      >
        <div
          className={cn(
            "kg-progress-bar",
            variantCls,
            indeterminate && "motion-safe:animate-shimmer w-full",
          )}
          style={indeterminate ? undefined : { width: `${pct}%` }}
        />
      </div>
      {showValue && !indeterminate && (
        <span className="text-xs tabular-nums text-content-secondary shrink-0">
          {Math.round(pct)}%
        </span>
      )}
    </div>
  );
}
