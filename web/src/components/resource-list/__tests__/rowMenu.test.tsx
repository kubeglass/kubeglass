// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it, vi } from "vitest";

const copied = vi.hoisted(() => ({ text: [] as string[] }));
vi.mock("../copyText", () => ({ copyText: (s: string) => copied.text.push(s) }));

import { useAskAgentDialog } from "@/components/ask-agent/askAgent";
import { scaleAction } from "@/kinds/columns/workloadActions";
import { currentRegistry } from "@/kinds/registry";
import type { Row } from "@/kinds/types";

import { NEEDS } from "../rowAccess";
import { menuItems, type RowCommands, rowMenu } from "../rowMenu";
import type { ObjectActions } from "../useObjectActions";

const pods = currentRegistry().resolve("pods")!;
const actions = { can: {}, canShell: () => false, may: () => false, actionsFor: () => [], kindActions: [] } as unknown as ObjectActions;
const commands = { canForward: () => false, canRevealValues: () => false, owner: () => undefined } as unknown as RowCommands;

describe("rowMenu", () => {
  it("copies a kubectl command with another cluster's context quoted for the shell", () => {
    const row = { obj: { metadata: { name: "web-1", namespace: "shop" } }, cluster: "team $HOME's ctx" } as unknown as Row;
    const entries = rowMenu(row, { kind: pods, actions, commands, extensionActions: [], context: "colima" });
    const kubectl = entries.find((e) => "id" in e && e.id === "kubectl");
    (kubectl as { onSelect: () => void }).onSelect();
    expect(copied.text).toEqual([`kubectl get pods web-1 -n shop --context 'team $HOME'\\''s ctx'`]);
  });

  it("copies a kubectl command with the current cluster's context for a row of this cluster", () => {
    copied.text.length = 0;
    const row = { obj: { metadata: { name: "web-1", namespace: "shop" } } } as unknown as Row;
    const entries = rowMenu(row, { kind: pods, actions, commands, extensionActions: [], context: "colima" });
    (entries.find((e) => "id" in e && e.id === "kubectl") as { onSelect: () => void }).onSelect();
    expect(copied.text).toEqual(["kubectl get pods web-1 -n shop --context colima"]);
  });

  it("marks what the user may not do to the row as refused, with why, and leaves the rest", () => {
    const deployments = { ...currentRegistry().resolve("deployments")!, actions: [scaleAction] };
    const row = { obj: { metadata: { name: "web", namespace: "shop" } } } as unknown as Row;
    const may = { ...actions, may: () => true, actionsFor: () => [scaleAction] } as unknown as ObjectActions;
    const access = (need: { verb: string; subresource?: string }) => (need.verb === "get"
      ? { state: "allowed" as const }
      : { state: "refused" as const, action: "", description: `Needs permission to ${need.verb} deployments.apps${need.subresource ? `/${need.subresource}` : ""} in shop`, title: "" });
    const items = menuItems(rowMenu(row, { kind: deployments, actions: may, commands, extensionActions: [], context: "colima", access }));
    const item = (label: string) => items.find((i) => i.type !== "separator" && i.label === label) as { disabled?: boolean; description?: string };
    expect(item("Scale")).toMatchObject({ disabled: true, description: "Needs permission to update deployments.apps/scale in shop" });
    expect(item("Restart")).toMatchObject({ disabled: true, description: "Needs permission to patch deployments.apps in shop" });
    expect(item("Delete")).toMatchObject({ disabled: true, description: "Needs permission to delete deployments.apps in shop" });
    expect(item("Edit YAML")).toMatchObject({ disabled: true });
    expect(item("View YAML").disabled).toBeUndefined();
    expect(NEEDS.restart.verb).toBe("patch");
  });

  it("asks the agent about the row, on the row's cluster, with what its summary shows wrong", () => {
    const row = { obj: { metadata: { name: "web-1", namespace: "shop" } }, summary: { tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop" }, cluster: "lab-eu" } as unknown as Row;
    const items = menuItems(rowMenu(row, { kind: pods, actions, commands, extensionActions: [], context: "colima", localShell: true }));
    const ask = items.find((i) => i.type !== "separator" && i.label === "Ask your agent") as { disabled?: boolean; onClick: () => void };
    expect(ask.disabled).toBeUndefined();
    ask.onClick();
    expect(useAskAgentDialog.getState().ask).toEqual({
      kind: "Pod", name: "web-1", namespace: "shop", context: "lab-eu",
      problems: [{ kind: "Pod", name: "web-1", namespace: "shop", problem: "CrashLoop", count: undefined }],
    });
    useAskAgentDialog.setState({ ask: null });
  });

  // Without the shell on this computer it stays in the menu, off, with why and what works instead.
  it("holds Ask your agent off without the local shell, saying why and naming Copy for AI", () => {
    const row = { obj: { metadata: { name: "web-1", namespace: "shop" } } } as unknown as Row;
    const item = (localShellOff?: "read_only") => menuItems(rowMenu(row, { kind: pods, actions, commands, extensionActions: [], context: "colima", localShell: false, localShellOff }))
      .find((i) => i.type !== "separator" && i.label === "Ask your agent") as { disabled?: boolean; description?: string };
    expect(item()).toMatchObject({ disabled: true, description: "Needs the shell on this computer: start KubeGlass with --local-shell. Copy for AI copies the object for an AI chat instead." });
    expect(item("read_only")).toMatchObject({ disabled: true, description: "Needs the shell on this computer, which is off: KubeGlass is read-only. Copy for AI copies the object for an AI chat instead." });
  });
});
