// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Ask your agent's command, exactly as it will run: the agent CLI picked in
 * Settings › AI clients, with a prompt about the object, in a new local
 * shell tab when you say so. As with the extensions file's commands, a
 * cluster marked read-only only gets it copied, and a value with a control
 * character can't be run or copied.
 */
import { AlertTriangle, Copy, SquareTerminal } from "lucide-react";
import { useId } from "react";

import { runInLocalShell } from "@/components/extensions/runCommand";
import { copyText } from "@/components/resource-list/copyText";
import { Button, Select } from "@/components/ui";
import { Dialog } from "@/components/ui/Dialog";
import { useOnClusterSwitch } from "@/hooks/cluster/useOnClusterSwitch";
import { t } from "@/i18n";
import { AGENT_CLIS, type AgentAsk, agentCli, agentCommand, agentLabel } from "@/lib/ask-agent";
import { useClusterMarks } from "@/lib/cluster-marks";
import { useAppStore } from "@/stores/appStore";

import { useAskAgentDialog } from "./askAgent";

export function AskAgentDialog() {
  const ask = useAskAgentDialog((s) => s.ask);
  const close = useAskAgentDialog((s) => s.close);
  if (!ask) return null;
  return <AgentDialog key={`${ask.context}/${ask.kind}/${ask.namespace ?? ""}/${ask.name}`} ask={ask} onClose={close} />;
}

function AgentDialog({ ask, onClose }: { ask: AgentAsk; onClose: () => void }) {
  const agent = useAppStore((s) => agentCli(s.askAgent));
  const setAgent = useAppStore((s) => s.setAskAgent);
  const marks = useClusterMarks(ask.context);
  // The shell starts on the open cluster; the prompt names the object's own.
  const shellMarks = useClusterMarks();
  const shellContext = useAppStore((s) => s.currentContext) || ask.context;
  // A cluster marked read-only gets no shells (middleware.ReadOnly) and no commands from one, so the command is only copied.
  const readOnly = marks.readOnly ? ask.context : shellMarks.readOnly ? shellContext : undefined;
  const { command, refused } = agentCommand(agent, ask);
  const safe = refused.length === 0;
  const label = agentLabel(agent);
  const commandId = useId();
  // Its object is the cluster's it opened on: it closes when the tab switches.
  useOnClusterSwitch(true, onClose);

  const run = () => {
    if (!safe || readOnly) return;
    runInLocalShell(command, label);
    onClose();
  };
  const copy = () => {
    if (!safe) return;
    copyText(command);
    onClose();
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={t("askAgent.label")}
      description={readOnly ? t("extensions.run.copyDescription") : t("askAgent.runDescription", { agent: label, context: ask.context || shellContext })}
      size="lg"
    >
      <div className="space-y-3">
        <Select
          label={t("askAgent.agent")}
          value={agent}
          onChange={(v) => setAgent(agentCli(v))}
          options={AGENT_CLIS.map((a) => ({ value: a.id, label: a.label }))}
          className="h-8 text-sm"
        />
        <div>
          <p id={commandId} className="mb-1 text-xs font-medium text-content-secondary">{t("extensions.run.command")}</p>
          {/* Wraps instead of scrolling sideways, so the whole command is in view. */}
          <pre aria-labelledby={commandId} className="max-h-64 overflow-y-auto whitespace-pre-wrap break-all rounded-md border border-border bg-surface-inset p-3 font-mono text-xs text-content">{command}</pre>
        </div>
        <p className="text-xs text-content-secondary">{t("askAgent.needsMcp", { agent: label })}</p>
        {readOnly && <p className="text-xs text-content-secondary">{t("extensions.run.readOnly", { context: readOnly })}</p>}
        {!readOnly && marks.production && (
          <p className="flex items-start gap-2 rounded-md border border-status-error/40 bg-status-error-muted px-3 py-2 text-xs text-content">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-error" aria-hidden />
            <span>{t("askAgent.production", { context: ask.context })}</span>
          </p>
        )}
        {!safe && (
          <p role="alert" className="flex items-start gap-2 rounded-md border border-status-error/40 bg-status-error-muted px-3 py-2 text-xs text-content">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-error" aria-hidden />
            <span>{t("askAgent.refusedControl", { values: refused.join(", ") })}</span>
          </p>
        )}
      </div>
      <Dialog.Footer>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        {readOnly ? (
          <Button variant="primary" onClick={copy} disabled={!safe} iconLeft={<Copy className="size-3.5" />}>{t("common.copy")}</Button>
        ) : (
          <>
            <Button onClick={copy} disabled={!safe} iconLeft={<Copy className="size-3.5" />}>{t("common.copy")}</Button>
            <Button variant="primary" onClick={run} disabled={!safe} iconLeft={<SquareTerminal className="size-3.5" />}>{t("extensions.run.run")}</Button>
          </>
        )}
      </Dialog.Footer>
    </Dialog>
  );
}
