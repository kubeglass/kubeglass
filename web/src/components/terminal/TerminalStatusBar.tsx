// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The line under a dock tab: for a shell, whether it is connected and what
 * it is a shell in (a pod's container, a node or this computer); for logs
 * and YAML, what they are of; and on which cluster. Font, cursor and the
 * rest are in Settings › Terminal.
 */
import { t } from "@/i18n";
import { useClusterColorOf } from "@/lib/cluster-colors";
import { isShellSession } from "@/lib/terminal/dock";
import { cn } from "@/lib/utils";
import { useTerminalStore } from "@/stores/terminalStore";

import { DockTabIcon } from "./DockTabIcon";

interface TerminalStatusBarProps {
  /** Session ID to display info for. Shows nothing when null. */
  sessionId: string | null;
}

export function TerminalStatusBar({ sessionId }: TerminalStatusBarProps) {
  const session = useTerminalStore((s) => (sessionId ? s.sessions.find((x) => x.id === sessionId) : undefined));
  const colorOf = useClusterColorOf();
  if (!session) return null;

  const connected = session.connected && !session.disconnected;
  const where = session.type === "node-shell"
    ? t("terminalTypePicker.nodeShell")
    : session.type === "local-shell"
      ? t("terminalTypePicker.localShell")
      : session.label;

  const object = session.object;
  return (
    <div className="flex h-[22px] shrink-0 select-none items-center gap-3 border-t border-border bg-surface-inset/50 px-2 text-xs text-content-tertiary">
      {isShellSession(session) ? (
        <span className={cn("flex shrink-0 items-center gap-1.5", connected ? "text-content-secondary" : "text-status-warning")}>
          <span aria-hidden className={cn("size-1.5 rounded-full", connected ? "bg-status-success" : "animate-pulse bg-status-warning")} />
          {connected ? t("common.connected") : t("common.disconnected")}
        </span>
      ) : (
        <span className="flex shrink-0 items-center gap-1.5 text-content-secondary">
          <DockTabIcon type={session.type} className="size-3" />
          {session.type === "yaml-edit" ? t("dock.tabKind.yaml") : t("dock.tabKind.logs")}
        </span>
      )}
      {object ? (
        <span className="min-w-0 truncate font-mono" title={[object.kind, object.namespace, object.name].filter(Boolean).join(" ")}>
          {object.kind} {object.namespace && <span>{object.namespace}/</span>}<span className="text-content-secondary">{object.name}</span>
        </span>
      ) : session.pod ? (
        <span className="min-w-0 truncate font-mono" title={[session.namespace, session.pod, session.container].filter(Boolean).join("/")}>
          {session.namespace && <span>{session.namespace}/</span>}
          <span className="text-content-secondary">{session.pod}</span>
          {session.container && <span>/{session.container}</span>}
        </span>
      ) : (
        <span className="min-w-0 truncate">{where}</span>
      )}
      {session.clusterDisplayName && (
        <span className="ml-auto flex min-w-0 max-w-[50%] items-center gap-1.5" title={session.clusterContext}>
          <span aria-hidden className="size-1.5 rounded-full" style={{ backgroundColor: colorOf(session.clusterContext).border }} />
          <span className="truncate">{session.clusterDisplayName}</span>
        </span>
      )}
    </div>
  );
}
