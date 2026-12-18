// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Ask your agent on an object's page, and in the command palette while the
 * page is open: the agent CLI picked in Settings › AI clients, started in a
 * terminal tab on this computer with a prompt about the object and the
 * problems the page shows. Without the shell on this computer it is held
 * off, with why and Copy for AI named as what works instead, on hover, on
 * focus and on a tap.
 */
import { Bot } from "lucide-react";
import { memo, useCallback, useId, useMemo } from "react";

import { agentProblems, askAgentRefusal, useAskAgentDialog } from "@/components/ask-agent/askAgent";
import { kubeToast } from "@/components/notifications/Toast";
import { Button, Tooltip } from "@/components/ui";
import { useProblems } from "@/hooks/cluster/useProblems";
import { useClusterInfo } from "@/hooks/kube-query";
import { t } from "@/i18n";
import type { Summary } from "@/kinds/types";
import { agentLabel } from "@/lib/ask-agent";
import { problemRowsAbout } from "@/lib/copy-for-ai";
import { type PageCommand, usePageCommand } from "@/lib/page-commands";
import { useAppStore } from "@/stores/appStore";

export const AskAgentButton = memo(function AskAgentButton({ kind, name, namespace, object, summary, unavailable, offline }: {
  /** The object's Kind, as its apiVersion/kind say. */
  kind: string;
  name: string;
  namespace: string;
  /** The object as the page has it; without it there is nothing to ask about. */
  object: unknown;
  summary?: Summary | null;
  /** Why the object can't be asked about (it was deleted). */
  unavailable?: string;
  /** Why KubeGlass can't run a command now (it doesn't answer). */
  offline?: string;
}) {
  const context = useAppStore((s) => s.currentContext);
  const agent = useAppStore((s) => agentLabel(s.askAgent));
  const { data: clusterInfo } = useClusterInfo();
  // The problem banner's query: the same rows, read once.
  const { data: problems } = useProblems(namespace, !!object);
  const off = unavailable ?? (object ? undefined : t("askAgent.noObject")) ?? askAgentRefusal(clusterInfo) ?? offline;
  const open = useCallback(() => {
    const rows = problemRowsAbout(problems?.data, kind, namespace, name);
    useAskAgentDialog.getState().open({
      kind, name, namespace: namespace || undefined, context,
      problems: agentProblems(rows, { kind, name, namespace, summary }),
    });
  }, [problems?.data, kind, namespace, name, context, summary]);

  // Named as the button; off, it says why, as the button's tooltip does.
  const commandId = useId();
  const what = `${kind}/${name}`;
  const pageCommand = useMemo<PageCommand>(() => ({
    label: t("askAgent.label"),
    description: what,
    words: "ask agent ai assistant claude code codex gemini cli mcp",
    icon: Bot,
    run: off ? () => kubeToast.refused(t("askAgent.refused", { object: what }), off) : open,
  }), [what, off, open]);
  usePageCommand(commandId, pageCommand);

  // Off, it is held rather than disabled, as the header's actions are: Tab
  // reaches it, the focus or a tap shows why, and pressing it does nothing.
  const button = (
    <Button
      size="xs"
      onClick={off ? undefined : open}
      aria-disabled={off ? true : undefined}
      className={off ? "!cursor-not-allowed !opacity-50" : undefined}
      title={off ? undefined : t("askAgent.title", { agent })}
      iconLeft={<Bot className="size-3.5" aria-hidden />}
    >
      {t("askAgent.label")}
    </Button>
  );
  return off ? <Tooltip content={off} placement="bottom-end" tap>{button}</Tooltip> : button;
});
