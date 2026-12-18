// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useTerminalStore } from "@/stores/terminalStore";
import type { TerminalSession } from "@/types/terminal";

import { dockFocusTarget, openInDockFromKeys, toggleDockFromButton, toggleDockFromKeys } from "../dockFocus";

const initial = useTerminalStore.getState();

function session(id: string, type: TerminalSession["type"]): TerminalSession {
  return { id, label: id, clusterContext: "c", clusterDisplayName: "c", clusterColor: "#888", type, createdAt: 0, fontSize: 12 };
}

/** The page with a list row and the dock's frame: its tab bar, the active tab's pane and, optionally, the chooser. */
function page({ chooser = false, shell = false } = {}) {
  document.body.innerHTML = `
    <main id="main-content" tabindex="-1"><div role="row" tabindex="0" id="row">a pod</div></main>
    <div class="terminal-panel-frame">
      <div role="tablist"><div role="tab" tabindex="0" aria-selected="true" id="tab">web logs</div></div>
      <div role="tabpanel">${shell ? '<textarea class="xterm-helper-textarea" id="xterm"></textarea>' : '<div id="logs" tabindex="-1">lines</div>'}</div>
      ${chooser ? '<div role="listbox"><button role="option" tabindex="0" id="first">Local shell</button><button role="option" tabindex="-1">Pod logs</button></div>' : ""}
    </div>`;
  for (const el of document.querySelectorAll<HTMLElement>("*")) el.getClientRects = () => [{}] as unknown as DOMRectList;
}

beforeEach(() => {
  useTerminalStore.setState({ sessions: [session("lg", "pod-logs")], activeSessionId: "lg", isPanelOpen: false, isFullscreen: false });
});
afterEach(() => {
  useTerminalStore.setState(initial, true);
  document.body.innerHTML = "";
});

describe("the dock from the keyboard", () => {
  // Shift+E is the YAML "to edit": the focus stayed on the page, whose keys then took what was typed.
  it("opens an object's YAML with the focus in its editor once it shows, and closes back to the row", async () => {
    page();
    const row = document.getElementById("row")!;
    row.focus();
    openInDockFromKeys("yaml-edit", { kind: "ConfigMap", plural: "configmaps", group: "", namespace: "shop", name: "web" }, { cluster: "c" });
    const ts = useTerminalStore.getState();
    expect(ts.isPanelOpen).toBe(true);
    expect(ts.sessions.find((s) => s.id === ts.activeSessionId)?.type).toBe("yaml-edit");
    // The editor's code loads the first time: it shows a few frames later.
    await new Promise((r) => requestAnimationFrame(() => r(undefined)));
    expect(document.activeElement).toBe(row);
    const panel = document.querySelector<HTMLElement>("[role=tabpanel]")!;
    panel.innerHTML = '<div class="monaco-editor"><textarea id="editor"></textarea></div>';
    document.getElementById("editor")!.getClientRects = () => [{}] as unknown as DOMRectList;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(undefined))));
    expect(document.activeElement?.id).toBe("editor");
    toggleDockFromKeys();
    expect(document.activeElement).toBe(row);
  });

  // ⌘` opened the dock and left the focus on the page: 376 Tab presses away.
  it("opens with the focus on the active tab, and closes back to where the focus was", () => {
    page();
    const row = document.getElementById("row")!;
    row.focus();
    toggleDockFromKeys();
    expect(useTerminalStore.getState().isPanelOpen).toBe(true);
    expect(document.activeElement?.id).toBe("tab");
    toggleDockFromKeys();
    expect(useTerminalStore.getState().isPanelOpen).toBe(false);
    expect(document.activeElement).toBe(row);
  });

  it("goes into a dock that is open but doesn't have the focus, without closing it", () => {
    page();
    useTerminalStore.setState({ isPanelOpen: true });
    document.getElementById("row")!.focus();
    toggleDockFromKeys();
    expect(useTerminalStore.getState().isPanelOpen).toBe(true);
    expect(document.activeElement?.id).toBe("tab");
  });

  it("goes to the new tab chooser's first choice, or a shell's terminal", () => {
    page({ chooser: true });
    useTerminalStore.setState({ sessions: [], activeSessionId: null });
    expect(dockFocusTarget()?.id).toBe("first");
    page({ shell: true });
    useTerminalStore.setState({ sessions: [session("sh", "pod-exec")], activeSessionId: "sh" });
    expect(dockFocusTarget()?.id).toBe("xterm");
  });

  it("from the top bar's button, opens with the focus in it and closes with the focus on the button", () => {
    page();
    const button = document.createElement("button");
    document.body.appendChild(button);
    button.getClientRects = () => [{}] as unknown as DOMRectList;
    button.focus();
    toggleDockFromButton(button);
    expect(document.activeElement?.id).toBe("tab");
    // From inside, ⌘` goes back to the button.
    toggleDockFromKeys();
    expect(document.activeElement).toBe(button);
    toggleDockFromButton(button);
    toggleDockFromButton(button);
    expect(useTerminalStore.getState().isPanelOpen).toBe(false);
  });
});
