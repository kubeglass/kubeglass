// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** A key to press, as tooltips, menus and the shortcut list show it: "s", "⇧F", "Ctrl-D". */
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";

export function Kbd({ children, className, ...rest }: ComponentProps<"kbd">) {
  return (
    <kbd {...rest} className={cn("inline-flex min-w-5 items-center justify-center rounded border border-border bg-surface-inset px-1 font-mono text-xs leading-4 text-content-secondary", className)}>
      {children}
    </kbd>
  );
}
