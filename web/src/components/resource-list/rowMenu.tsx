// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a row's menu offers, in the order a hand looks for it, each item
 * with the list key that does the same: the row's ⋯ menu and its right-click
 * (Shift+F10) menu are built here, so the two and the keys always agree.
 */
import { ArrowLeftRight, ArrowUpRight, Bot, Copy, Eye, FileCode, FileText, History, Network, PanelBottomOpen, Pencil, RotateCw, ScrollText, SquareTerminal, Trash2 } from "lucide-react";

import { askAgentRefusal, useAskAgentDialog } from "@/components/ask-agent/askAgent";
import { actionIcon } from "@/components/extensions/actionDisplay";
import type { MenuItem } from "@/components/ui/DropdownMenu";
import { t } from "@/i18n";
import type { ActionNeed, KindDef, Row } from "@/kinds/types";
import { builtinKey, menuShortcut } from "@/lib/extension-keys";
import { type ExtensionAction, shellWord, whenMatches, worksOnOtherCluster } from "@/lib/extensions";
import type { LocalShellOff } from "@/types/cluster";

import { copyText } from "./copyText";
import { NEEDS, type RowAnswer } from "./rowAccess";
import { keyLabel, type MenuCommand, type MenuEntry, tidy } from "./RowContextMenu";
import { actionObject, objectScene, runExtensionAction } from "./runExtensionAction";
import type { ObjectActions } from "./useObjectActions";

/** What the list page does for a row; the menu and the keys call the same. */
export interface RowCommands {
  open(row: Row): void;
  /** A tab of the object (beside the list on wide screens), with more of its address. */
  show(row: Row, tab: string, more?: Record<string, string>): void;
  /** The object's logs (a pod's, or a workload's pods') in a dock tab, which stays open while the page changes. */
  dockLogs(row: Row): void;
  /** The object's YAML to edit in a dock tab. */
  dockYaml(row: Row): void;
  /** Port forward is offered (a pod, a Service, or a workload with pods) and opens it. */
  canForward(row: Row): boolean;
  forward(row: Row): void;
  /** The object that controls this one (a pod's ReplicaSet, a ReplicaSet's Deployment). */
  owner(row: Row): { kind: string; name: string } | undefined;
  goToOwner(row: Row): void;
  /** x on a Secret: its values, if the user may read them. */
  canRevealValues(row: Row): boolean;
}

const icon = (Icon: typeof Copy) => <Icon className="size-3.5" />;

export function rowMenu(row: Row, d: {
  kind: KindDef;
  actions: ObjectActions;
  commands: RowCommands;
  /** The extensions file's actions for the kind (actionsForKind); the row keeps those its when: matches. */
  extensionActions: ExtensionAction[];
  context: string;
  /** With --local-shell a command runs in a terminal tab; otherwise it is copied. */
  localShell?: boolean;
  /** Why the server kept the local shell off although it was asked for, which Ask your agent says. */
  localShellOff?: LocalShellOff;
  /**
   * What the user may do to the row (useRowAccess), while its menu is
   * open: a refused item stays, with why under it, and does nothing.
   */
  access?: (need: ActionNeed) => RowAnswer;
}): MenuEntry[] {
  const { kind, actions, commands } = d;
  const gate = (need: ActionNeed | undefined): Pick<MenuCommand, "disabled" | "description"> => {
    const answer = need && d.access?.(need);
    return answer?.state === "refused" ? { disabled: true, description: answer.description } : {};
  };
  const { name, namespace } = row.obj.metadata;
  const pod = kind.kind === "Pod" && !kind.group;
  const owner = commands.owner(row);
  // Another cluster's row: opening it switches to that cluster, which the item says.
  const elsewhere = row.cluster && row.cluster !== d.context ? row.cluster : undefined;
  const entries: MenuEntry[] = [
    { id: "open", label: elsewhere ? t("resourceList.menu.openIn", { cluster: elsewhere }) : t("resourceList.menu.open"), icon: icon(ArrowUpRight), shortcut: "Enter", onSelect: () => commands.open(row) },
  ];
  if (actions.can.logs) entries.push({ id: "logs", label: t("resourceList.logs"), icon: icon(ScrollText), shortcut: "l", ...gate(NEEDS.logs), onSelect: () => commands.show(row, "logs") });
  if (actions.can.logs && pod) entries.push({ id: "previous", label: t("resourceList.menu.previousLogs"), icon: icon(History), shortcut: "p", ...gate(NEEDS.logs), onSelect: () => commands.show(row, "logs", { previous: "1" }) });
  if (actions.can.logs) entries.push({ id: "dockLogs", label: t("resourceList.menu.logsInDock"), icon: icon(PanelBottomOpen), shortcut: "L", ...gate(NEEDS.logs), onSelect: () => commands.dockLogs(row) });
  if (actions.canShell(row)) entries.push({ id: "shell", label: t("resourceList.shell"), icon: icon(SquareTerminal), shortcut: "s", ...gate(NEEDS.shell), onSelect: () => commands.show(row, "shell") });
  if (commands.canForward(row)) entries.push({ id: "forward", label: t("resourceList.menu.portForward"), icon: icon(ArrowLeftRight), shortcut: "F", ...gate(NEEDS.forward), onSelect: () => commands.forward(row) });
  if (commands.canRevealValues(row)) entries.push({ id: "values", label: t("resourceList.menu.showValues"), icon: icon(Eye), shortcut: "x", ...gate(NEEDS.values), onSelect: () => commands.show(row, "overview", { reveal: "1" }) });
  entries.push(
    { type: "separator" },
    { id: "yaml", label: t("resourceList.viewYaml"), icon: icon(FileCode), shortcut: "y", onSelect: () => commands.show(row, "yaml") },
  );
  if (actions.may(row, "delete")) entries.push({ id: "edit", label: t("resourceList.menu.editYaml"), icon: icon(Pencil), shortcut: "e", ...gate(NEEDS.edit), onSelect: () => commands.show(row, "yaml", { view: "edit" }) });
  entries.push({ id: "dockYaml", label: t("resourceList.menu.yamlInDock"), icon: icon(PanelBottomOpen), shortcut: "E", onSelect: () => commands.dockYaml(row) });
  entries.push({ id: "describe", label: t("resourceList.menu.describe"), icon: icon(FileText), shortcut: "d", onSelect: () => commands.show(row, "yaml", { view: "describe" }) });
  if (owner) entries.push({ id: "owner", label: t("resourceList.menu.owner", { kind: owner.kind, name: owner.name }), icon: icon(Network), shortcut: "J", onSelect: () => commands.goToOwner(row) });

  const own = actions.actionsFor([row]);
  const restart = actions.may(row, "restart");
  if (own.length || restart) entries.push({ type: "separator" });
  for (const a of own) {
    entries.push({ id: `kind:${a.id}`, label: a.label(), icon: a.icon ? <a.icon className="size-3.5" /> : undefined, shortcut: a.key, danger: a.danger, ...gate(a.needs), onSelect: () => actions.run(a, [row]) });
  }
  if (restart) entries.push({ id: "restart", label: t("resourceList.restart"), icon: icon(RotateCw), shortcut: "r", ...gate(NEEDS.restart), onSelect: () => void actions.restart([row]) });

  entries.push(
    { type: "separator" },
    { id: "copy", label: t("resourceList.copyName"), icon: icon(Copy), shortcut: "c", onSelect: () => copyText(name) },
    // A context's name can have spaces or $ in it (kubeconfig doesn't limit it), so each word is quoted where it needs to be.
    { id: "kubectl", label: t("resourceList.copyKubectl"), icon: icon(Copy), onSelect: () => copyText(`kubectl get ${kind.id} ${shellWord(name)}${namespace ? ` -n ${shellWord(namespace)}` : ""}${row.cluster || d.context ? ` --context ${shellWord(row.cluster || d.context)}` : ""}`) },
  );
  // The agent CLI picked in Settings, in a local shell tab, on the row's cluster; without the shell, off with why.
  const agentOff = askAgentRefusal({ localShellEnabled: d.localShell, localShellOff: d.localShellOff });
  entries.push({
    id: "askAgent",
    label: t("askAgent.label"),
    icon: icon(Bot),
    ...(agentOff ? { disabled: true, description: agentOff } : {}),
    onSelect: () => useAskAgentDialog.getState().open({
      kind: kind.kind,
      name,
      namespace: namespace || undefined,
      context: elsewhere ?? d.context,
      problems: row.summary?.problem ? [{ kind: kind.kind, name, namespace: namespace || undefined, problem: row.summary.problem, count: row.ownedProblems }] : [],
    }),
  });
  // From the extensions file: a link to open, or a command to run or copy.
  // On another cluster's row, {context} is the row's cluster.
  const cluster = elsewhere ?? d.context;
  const scene = d.extensionActions.length ? objectScene(kind, row.obj, cluster) : undefined;
  const extensionActions = scene ? d.extensionActions.filter((a) => whenMatches(a.when, scene) && (!elsewhere || worksOnOtherCluster(a))) : [];
  if (extensionActions.length) entries.push({ type: "separator" });
  for (const a of extensionActions) {
    // Its key, unless one of the list's own keys takes it there.
    const shortcut = a.key && !builtinKey(a.key, ["lists"]) ? menuShortcut(a.key) : undefined;
    const taken = !!shortcut && actions.kindActions.some((k) => k.key === shortcut);
    entries.push({
      id: `ext:${a.name}`,
      label: a.name,
      icon: actionIcon(a, !!d.localShell),
      shortcut: taken ? undefined : shortcut,
      onSelect: () => runExtensionAction(a, actionObject(kind, row.obj), cluster, !!d.localShell),
    });
  }
  if (actions.may(row, "delete")) {
    entries.push({ type: "separator" }, { id: "delete", label: t("resourceList.delete"), icon: icon(Trash2), shortcut: "Ctrl+d", danger: true, ...gate(NEEDS.delete), onSelect: () => void actions.remove([row]) });
  }
  return tidy(entries);
}

/** The same entries for a DropdownMenu (the row's ⋯ button). */
export function menuItems(entries: MenuEntry[]): MenuItem[] {
  return entries.map((e) => (e.type === "separator"
    ? { type: "separator" as const }
    : { label: e.label, icon: e.icon, onClick: e.onSelect, variant: e.danger ? "danger" as const : undefined, shortcut: e.shortcut ? keyLabel(e.shortcut) : undefined, disabled: e.disabled, description: e.description }));
}
