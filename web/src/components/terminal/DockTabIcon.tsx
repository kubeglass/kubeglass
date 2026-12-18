// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The icon of a dock tab, by what it shows, and its name for screen readers. */
import { Container, FileCode, ScrollText, Server, TerminalIcon } from "lucide-react";

import { t } from "@/i18n";
import type { TerminalSession } from "@/types/terminal";

export function DockTabIcon({ type, className = "w-3 h-3" }: { type: TerminalSession["type"]; className?: string }) {
  switch (type) {
    case "node-shell": return <Server className={className} aria-hidden />;
    case "local-shell": return <TerminalIcon className={className} aria-hidden />;
    case "pod-logs":
    case "workload-logs": return <ScrollText className={className} aria-hidden />;
    case "yaml-edit": return <FileCode className={className} aria-hidden />;
    default: return <Container className={className} aria-hidden />;
  }
}

/** The tab's accessible name: "Terminal: web-1", "Logs: web-1", "YAML: Deployment web". */
export function dockTabName(session: Pick<TerminalSession, "type" | "isRecording">, label: string): string {
  switch (session.type) {
    case "pod-logs":
    case "workload-logs": return t("dock.tabAria.logs", { label });
    case "yaml-edit": return t("dock.tabAria.yaml", { label });
    default: return t(session.isRecording ? "terminalTabBar.tabAriaRecording" : "terminalTabBar.tabAria", { label });
  }
}
