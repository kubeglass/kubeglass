// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { cn } from "@/lib/utils";

/** A toggle that shows only the clusters in one state, e.g. "2 with problems". */
export function StateFilter({ pressed, onClick, dot, label, className }: { pressed: boolean; onClick: () => void; dot: string; label: string; className?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={pressed}
      className={cn(
        "inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs",
        pressed ? "border-border-focus bg-accent-muted text-content" : "border-border text-content-secondary hover:border-border-secondary hover:text-content",
        className,
      )}
    >
      <span aria-hidden className={cn("size-1.5 rounded-full", dot)} />
      {label}
    </button>
  );
}
