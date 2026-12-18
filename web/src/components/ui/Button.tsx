// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Button primitive backed by the `kg-btn*` classes: primary (solid accent),
 * default (bordered), ghost and danger. Handles sizing, loading state, icons
 * and disabled semantics (aria-busy while loading).
 */
import { Loader2 } from "lucide-react";
import { type ButtonHTMLAttributes, type ReactNode, type Ref } from "react";

import { cn } from "@/lib/utils";

type ButtonVariant = "default" | "primary" | "danger" | "ghost";
type ButtonSize = "xs" | "sm" | "md" | "lg";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Visual variant mapped to `kg-btn*` CSS classes */
  variant?: ButtonVariant;
  /** Pre-defined size; each sets padding + font size */
  size?: ButtonSize;
  /** Show a spinner and disable the button */
  loading?: boolean;
  /** Icon rendered before the label */
  iconLeft?: ReactNode;
  /** Icon rendered after the label */
  iconRight?: ReactNode;
  /** Forwarded ref (React 19 ref-as-prop) */
  ref?: Ref<HTMLButtonElement>;
}

const variantClass: Record<ButtonVariant, string> = {
  default: "kg-btn",
  primary: "kg-btn-primary",
  danger: "kg-btn-danger",
  ghost: "kg-btn-ghost",
};

/** Heights 24 / 28 / 32 / 36 px; every variant has the same box at each size. */
const sizeClass: Record<ButtonSize, string> = {
  xs: "min-h-6 px-2 py-0 text-xs gap-1",
  sm: "min-h-7 px-2.5 py-0 text-xs gap-1.5",
  md: "min-h-8 px-3 py-0 gap-1.5",
  lg: "min-h-9 px-4 py-0 text-sm gap-2",
};

/**
 * Low-level button primitive. Use this instead of raw `<button>` elements
 * to ensure visual and behavioral consistency across the app.
 */
export function Button({
  variant = "default",
  size = "md",
  loading = false,
  iconLeft,
  iconRight,
  disabled,
  className,
  children,
  ref,
  ...rest
}: ButtonProps) {
  const isDisabled = disabled || loading;

  return (
    <button
      ref={ref}
      type="button"
      disabled={isDisabled}
      aria-busy={loading || undefined}
      aria-disabled={isDisabled || undefined}
      className={cn(
        variantClass[variant],
        sizeClass[size],
        isDisabled && "opacity-50 pointer-events-none",
        className,
      )}
      {...rest}
    >
      {loading ? (
        <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
      ) : iconLeft ? (
        <span className="shrink-0" aria-hidden="true">{iconLeft}</span>
      ) : null}
      {children}
      {iconRight && !loading && (
        <span className="shrink-0" aria-hidden="true">{iconRight}</span>
      )}
    </button>
  );
}
