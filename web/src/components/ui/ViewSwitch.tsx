// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A row of buttons switching between the views of one page or tab, such as
 * YAML and Describe. Pages inside a hub use it instead of a second tab row.
 */
import { cn } from "@/lib/utils";

export function ViewSwitch<T extends string>({ value, onChange, options, label, className }: {
  value: T;
  onChange: (v: T) => void;
  options: ReadonlyArray<{ value: T; label: string }>;
  /** What the views are, for screen readers. */
  label: string;
  className?: string;
}) {
  // The buttons wrap on a phone or at 200% zoom rather than run off the side.
  return (
    <div role="group" aria-label={label} className={cn("inline-flex max-w-full shrink-0 flex-wrap rounded-lg border border-border bg-surface-inset p-0.5", className)}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            "rounded-md px-3 py-1 text-xs transition-colors",
            value === o.value ? "bg-surface text-content shadow-sm" : "text-content-tertiary hover:text-content-secondary",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
