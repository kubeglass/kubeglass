// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Styled checkbox primitive with `kg-checkbox` design tokens,
 * proper `<label>` association, and density awareness.
 */
import { type ReactNode, type Ref, useCallback, useId } from "react";

import { cn } from "@/lib/utils";

interface CheckboxProps {
  /** Whether the checkbox is checked */
  checked: boolean;
  /** Called with the new state */
  onChange: (checked: boolean) => void;
  /** Simple text label */
  label?: string;
  /** Rich label content (overrides `label` prop) */
  children?: ReactNode;
  /** Hidden accessible label */
  "aria-label"?: string;
  /** Disable the checkbox */
  disabled?: boolean;
  /**
   * It can't be changed, but stays in the tab order, so the reason it
   * names in aria-describedby is read when it has focus (WCAG 2.1.1).
   */
  locked?: boolean;
  /** The element that says more about it, such as why it is locked. */
  "aria-describedby"?: string;
  /** Indeterminate state (e.g. "select all" with partial selection) */
  indeterminate?: boolean;
  /** Extra class on the checkbox input */
  className?: string;
  /** Extra class on the outer wrapper */
  wrapperClassName?: string;
  /** Forwarded ref */
  ref?: Ref<HTMLInputElement>;
}

export function Checkbox({
  checked,
  onChange,
  label,
  children,
  "aria-label": ariaLabel,
  disabled,
  locked = false,
  "aria-describedby": describedBy,
  indeterminate,
  className,
  wrapperClassName,
  ref,
}: CheckboxProps) {
  const id = useId();

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (!locked) onChange(e.target.checked);
    },
    [onChange, locked],
  );

  const setRef = useCallback(
    (el: HTMLInputElement | null) => {
      if (el) el.indeterminate = indeterminate ?? false;
      if (typeof ref === "function") ref(el);
      else if (ref) ref.current = el;
    },
    [indeterminate, ref],
  );

  const labelContent = children ?? label;

  return (
    <div className={cn("inline-flex items-start gap-2", wrapperClassName)}>
      <input
        ref={setRef}
        id={id}
        type="checkbox"
        checked={checked}
        // Locked, handleChange drops the change and React keeps the box as checked says.
        onChange={handleChange}
        disabled={disabled}
        aria-disabled={locked || undefined}
        aria-describedby={describedBy}
        aria-label={labelContent ? undefined : ariaLabel}
        className={cn("kg-checkbox mt-0.5", className)}
      />
      {labelContent && (
        <label
          htmlFor={id}
          className={cn("text-sm text-content leading-tight select-none", locked ? "cursor-not-allowed" : "cursor-pointer")}
        >
          {labelContent}
        </label>
      )}
    </div>
  );
}
