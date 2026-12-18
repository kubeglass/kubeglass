// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The panel a shell tab shows over its terminal when there is no shell to
 * open (NoShell) or the cluster refused one (ShellRefused): what happened,
 * what it means, and what can be done instead.
 */
import { type LucideIcon, TerminalSquare } from "lucide-react";
import type { ReactNode } from "react";

export function ShellPanel({ icon: Icon = TerminalSquare, title, body, children }: {
  icon?: LucideIcon;
  title: string;
  body: string;
  children: ReactNode;
}) {
  return (
    <div className="absolute inset-0 z-20 flex items-center justify-center overflow-y-auto bg-surface p-4">
      <div className="max-w-md space-y-3 text-center" role="status">
        <div className="mx-auto flex size-10 items-center justify-center rounded-lg bg-status-warning-muted text-status-warning">
          <Icon className="size-5" aria-hidden />
        </div>
        <h3 className="text-sm font-semibold text-content">{title}</h3>
        <p className="text-xs leading-relaxed text-content-secondary">{body}</p>
        {children}
      </div>
    </div>
  );
}
