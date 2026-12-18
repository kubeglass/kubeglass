// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Accessible toggle switch built on `kg-switch` CSS tokens.
 * Uses `role="switch"` + `aria-checked` for screen reader support.
 */
import { type Ref, useCallback, useId } from "react";

import { cn } from "@/lib/utils";

interface SwitchProps {
  /** Whether the switch is on */
  checked: boolean;
  /** Called with the new state */
  onChange: (checked: boolean) => void;
  /** Visible label text */
  label?: string;
  /** Hidden accessible label */
  "aria-label"?: string;
  /** Disable the switch */
  disabled?: boolean;
  /** Extra className on the toggle track */
  className?: string;
  /** Extra class on the outer wrapper */
  wrapperClassName?: string;
  /** Forwarded ref */
  ref?: Ref<HTMLButtonElement>;
}

export function Switch({
  checked,
  onChange,
  label,
  "aria-label": ariaLabel,
  disabled,
  className,
  wrapperClassName,
  ref,
}: SwitchProps) {
  const id = useId();

  const handleClick = useCallback(() => {
    if (!disabled) onChange(!checked);
  }, [checked, disabled, onChange]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        if (!disabled) onChange(!checked);
      }
    },
    [checked, disabled, onChange],
  );

  return (
    <div
      className={cn("inline-flex items-center gap-2", wrapperClassName)}
    >
      <button
        ref={ref}
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label ? undefined : ariaLabel}
        disabled={disabled}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        className={cn("kg-switch", checked && "checked", className)}
      />
      {label && (
        <label
          htmlFor={id}
          className="text-sm text-content-secondary cursor-pointer select-none"
        >
          {label}
        </label>
      )}
    </div>
  );
}
