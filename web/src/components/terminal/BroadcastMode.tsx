// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Broadcast: what is typed in one of the shells picked here is typed in the
 * others too. While it is on, the toolbar says how many shells, and its
 * menu picks them, takes them all, or turns broadcast off.
 */
import { Check, ChevronDown, Radio } from "lucide-react";
import { useRef, useState } from "react";

import { t } from "@/i18n";
import { isShellSession } from "@/lib/terminal/dock";
import { cn } from "@/lib/utils";
import { useDockSessions, useTerminalStore } from "@/stores/terminalStore";

import { DockTabIcon } from "./DockTabIcon";
import { ToolbarPopover } from "./ToolbarPopover";

export function BroadcastIndicator() {
  const broadcastMode = useTerminalStore((s) => s.broadcastMode);
  const targets = useTerminalStore((s) => s.broadcastTargets);
  const sessions = useDockSessions();
  const toggleTarget = useTerminalStore((s) => s.toggleBroadcastTarget);
  const setTargets = useTerminalStore((s) => s.setBroadcastTargets);
  const setBroadcastMode = useTerminalStore((s) => s.setBroadcastMode);
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  if (!broadcastMode) return null;
  const shells = sessions.filter(isShellSession);
  const count = targets.filter((id) => shells.some((s) => s.id === id)).length;

  return (
    <>
      <button
        ref={anchor}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={t("broadcast.hint")}
        className="flex h-6 items-center gap-1.5 rounded-full bg-status-error/10 px-2 text-xs font-semibold text-status-error hover:bg-status-error/15"
      >
        <span aria-hidden className="size-1.5 rounded-full bg-current terminal-broadcast-dot" />
        <Radio className="size-3" aria-hidden />
        {t("broadcast.toShells", { count })}
        <ChevronDown className="size-3" aria-hidden />
      </button>
      <ToolbarPopover anchorRef={anchor} open={open} onClose={() => setOpen(false)} width={280} className="py-1">
        <div role="menu" aria-label={t("broadcast.targets")}>
          <p className="px-3 pb-1.5 pt-1 text-xs leading-snug text-content-tertiary">{t("broadcast.hint")}</p>
          {shells.map((s) => {
            const on = targets.includes(s.id);
            return (
              <button
                key={s.id}
                type="button"
                role="menuitemcheckbox"
                aria-checked={on}
                onClick={() => toggleTarget(s.id)}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-content hover:bg-surface-inset"
              >
                <Check className={cn("size-3.5 shrink-0", on ? "text-accent" : "invisible")} aria-hidden />
                <DockTabIcon type={s.type} className="size-3 shrink-0 text-content-tertiary" />
                <span className="min-w-0 truncate font-mono">{s.customLabel || s.label}</span>
              </button>
            );
          })}
          <div role="separator" className="my-1 h-px bg-border/60" />
          <button type="button" role="menuitem" onClick={() => setTargets(shells.map((s) => s.id))} className="flex w-full items-center px-3 py-1.5 pl-8 text-left text-xs text-content hover:bg-surface-inset">
            {t("broadcast.allShells")}
          </button>
          <button type="button" role="menuitem" onClick={() => { setBroadcastMode(false); setOpen(false); }} className="flex w-full items-center px-3 py-1.5 pl-8 text-left text-xs text-status-error hover:bg-status-error/10">
            {t("broadcast.stop")}
          </button>
        </div>
      </ToolbarPopover>
    </>
  );
}
