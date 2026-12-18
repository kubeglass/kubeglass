// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Standardized text input backed by the `kg-input` design-token class.
 *
 * Wraps a native `<input>` with optional label, error message, and
 * forwarded ref. Use instead of raw `<input className="kg-input …">`
 * to ensure consistent focus rings, label association, and sizing.
 */
import { type InputHTMLAttributes, type Ref, useId } from "react";

import { cn } from "@/lib/utils";

interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  /** Visible label rendered above the input */
  label?: string;
  /** Error message rendered below the input */
  error?: string;
  /** Forwarded ref (React 19 ref-as-prop) */
  ref?: Ref<HTMLInputElement>;
}

export function Input({
  label,
  error,
  className,
  id,
  ref,
  ...rest
}: InputProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const errorId = error ? `${inputId}-error` : undefined;

  return (
    <div className="flex flex-col gap-1">
      {label && (
        <label htmlFor={inputId} className="text-sm font-medium text-content">
          {label}
        </label>
      )}
      <input
        ref={ref}
        id={inputId}
        className={cn(
          "kg-input w-full",
          error && "border-status-error focus-visible:border-status-error",
          className,
        )}
        aria-invalid={error ? true : undefined}
        aria-describedby={errorId}
        {...rest}
      />
      {error && (
        <p id={errorId} className="text-xs text-status-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
