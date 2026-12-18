// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Ask your agent, as the object's page, a row's menu and the command
 * palette offer it: the dialog that shows the command before it runs, and
 * why the action is off when it is.
 */
import { create } from "zustand";

import type { ProblemRow } from "@/hooks/cluster/useProblems";
import { t } from "@/i18n";
import type { Summary } from "@/kinds/types";
import type { AgentAsk, AgentProblem } from "@/lib/ask-agent";
import { localShellOffReason } from "@/lib/localShell";
import type { LocalShellOff } from "@/types/cluster";

interface AskAgentState {
  ask: AgentAsk | null;
  open: (ask: AgentAsk) => void;
  close: () => void;
}

/** The one Ask your agent dialog (AskAgentDialog). */
export const useAskAgentDialog = create<AskAgentState>()((set) => ({
  ask: null,
  open: (ask) => set({ ask }),
  close: () => set({ ask: null }),
}));

/**
 * Why Ask your agent is off, naming Copy for AI as what works instead, or
 * undefined when KubeGlass has the shell on this computer (--local-shell).
 */
export function askAgentRefusal(info: { localShellEnabled?: boolean; localShellOff?: LocalShellOff } | undefined): string | undefined {
  if (info?.localShellEnabled === true) return undefined;
  const why = localShellOffReason(info?.localShellOff);
  return why ? t("askAgent.shellOff", { why }) : t("askAgent.needsLocalShell");
}

/**
 * The problems the page shows about the object: the problems list's rows
 * about it (problemRowsAbout), or its own summary's problem without one.
 */
export function agentProblems(rows: readonly ProblemRow[], own: { kind: string; name: string; namespace?: string; summary?: Summary | null }): AgentProblem[] {
  const listed = rows.map((r) => ({ kind: r.kind, name: r.name, namespace: r.namespace || undefined, problem: r.summary.problem ?? r.summary.state, count: r.count }));
  if (listed.length > 0 || !own.summary?.problem) return listed;
  return [{ kind: own.kind, name: own.name, namespace: own.namespace || undefined, problem: own.summary.problem }];
}
