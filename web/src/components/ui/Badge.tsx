// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Badge with status variants, an optional icon and a dot. Warning, error and
 * info (progress) are tinted; success is ordinary text with a green dot, so
 * healthy things stay quiet. Built on the `kg-badge-*` classes.
 */
import { type HTMLAttributes, type ReactNode, type Ref } from "react";

import { cn } from "@/lib/utils";

export type BadgeVariant =
  | "default"
  | "success"
  | "warning"
  | "error"
  | "info"
  | "accent";

interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  /** Semantic color variant */
  variant?: BadgeVariant;
  /** Optional icon before label */
  icon?: ReactNode;
  /** Show a status dot before the label (always shown for success) */
  dot?: boolean;
  /** Forwarded ref */
  ref?: Ref<HTMLSpanElement>;
}

const variantClass: Record<BadgeVariant, string> = {
  default: "kg-badge kg-badge-default",
  success: "kg-badge kg-badge-success",
  warning: "kg-badge kg-badge-warning",
  error: "kg-badge kg-badge-error",
  info: "kg-badge kg-badge-info",
  accent: "kg-badge kg-badge-accent",
};

export function Badge({
  variant = "default",
  icon,
  dot,
  className,
  children,
  ref,
  ...rest
}: BadgeProps) {
  // Success has no color of its own, so its dot carries the state.
  const showDot = dot || variant === "success";
  return (
    <span ref={ref} className={cn(variantClass[variant], className)} {...rest}>
      {showDot && (
        <span
          className={cn(
            "inline-block w-1.5 h-1.5 rounded-full shrink-0",
            variant === "success" && "bg-status-success",
            variant === "warning" && "bg-status-warning",
            variant === "error" && "bg-status-error",
            variant === "info" && "bg-status-info",
            variant === "accent" && "bg-accent",
            variant === "default" && "bg-content-tertiary",
          )}
          aria-hidden="true"
        />
      )}
      {icon && (
        <span className="shrink-0 [&>svg]:w-3 [&>svg]:h-3" aria-hidden="true">
          {icon}
        </span>
      )}
      {children}
    </span>
  );
}
