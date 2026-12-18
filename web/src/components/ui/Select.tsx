// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Styled select wrapping native `<select>` with kg-select design tokens. */
import {
  type Ref,
  type SelectHTMLAttributes,
  useCallback,
  useId,
} from "react";

import { cn } from "@/lib/utils";

interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

interface SelectProps
  extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "onChange"> {
  /** Controlled value */
  value: string;
  /** Called with the new value on change */
  onChange: (value: string) => void;
  /** Available options */
  options: SelectOption[];
  /** Visible label text (rendered as `<label>`) */
  label?: string;
  /** Hidden accessible label when no visible label is shown */
  "aria-label"?: string;
  /** Optional placeholder as first disabled option */
  placeholder?: string;
  /** Extra class on the outer wrapper */
  wrapperClassName?: string;
  /** Forwarded ref */
  ref?: Ref<HTMLSelectElement>;
}

export function Select({
  value,
  onChange,
  options,
  label,
  placeholder,
  disabled,
  className,
  wrapperClassName,
  ref,
  ...rest
}: SelectProps) {
  const id = useId();

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLSelectElement>) => {
      onChange(e.target.value);
    },
    [onChange],
  );

  return (
    <div className={cn("inline-flex flex-col gap-1", wrapperClassName)}>
      {label && (
        <label
          htmlFor={id}
          className="text-xs font-medium text-content-secondary"
        >
          {label}
        </label>
      )}
      <select
        ref={ref}
        id={id}
        value={value}
        onChange={handleChange}
        disabled={disabled}
        className={cn("kg-select", className)}
        {...rest}
      >
        {placeholder && (
          <option value="" disabled>
            {placeholder}
          </option>
        )}
        {options.map((opt) => (
          <option key={opt.value} value={opt.value} disabled={opt.disabled}>
            {opt.label}
          </option>
        ))}
      </select>
    </div>
  );
}
