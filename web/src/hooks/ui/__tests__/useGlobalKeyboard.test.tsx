// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ mac: false }));
const toast = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));
vi.mock("@/lib/utils", async (orig) => ({
  ...(await orig<object>()),
  get isMac() { return platform.mac; },
}));

import { HOLDS_NO_CHANGE } from "@/lib/key-scope";
import { isMac } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import { useTerminalStore } from "@/stores/terminalStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

import { useGlobalKeyboard } from "../useGlobalKeyboard";

const press = (target: EventTarget, init: KeyboardEventInit) => target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));

describe("useGlobalKeyboard", () => {
  beforeEach(() => {
    useAppStore.getState().setCommandPaletteOpen(false);
    renderHook(() => useGlobalKeyboard());
  });
  afterEach(() => {
    document.body.innerHTML = "";
    platform.mac = false;
  });

  /** A pod Shell tab's shell (xterm's textarea), outside the dock. */
  function shell() {
    const root = document.createElement("div");
    root.setAttribute("data-terminal-keys", "");
    root.innerHTML = '<div class="xterm"><textarea></textarea></div>';
    document.body.append(root);
    return root.querySelector("textarea")!;
  }

  it("on a Mac takes only ⌘ for its ⌘ keys: Ctrl+K, Ctrl+B, Ctrl+T and Ctrl+\\ stay the shell's and the page's", () => {
    platform.mac = true;
    useTerminalStore.setState({ isPanelOpen: false, layout: "tabs" });
    const sidebar = useAppStore.getState().sidebarOpen;
    for (const target of [shell(), document.body]) {
      for (const key of ["k", "b", "t", "\\", "z"]) {
        expect(press(target, { key, ctrlKey: true }), key).toBe(true);
      }
      expect(press(target, { key: "P", ctrlKey: true, shiftKey: true })).toBe(true);
    }
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    expect(useAppStore.getState().sidebarOpen).toBe(sidebar);
    expect(useTerminalStore.getState().isPanelOpen).toBe(false);
    expect(useTerminalStore.getState().layout).toBe("tabs");
    press(document.body, { key: "k", metaKey: true });
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
  });

  it("opens a terminal tab with a key the browser leaves to the page: Ctrl+Shift+T on a Mac, Ctrl+Shift+` elsewhere", () => {
    useTerminalStore.setState({ isPanelOpen: false });
    // Off a Mac the browser keeps Ctrl+Shift+T (reopen a closed tab).
    press(document.body, { key: "T", ctrlKey: true, shiftKey: true });
    expect(useTerminalStore.getState().isPanelOpen).toBe(false);
    press(document.body, { key: "~", ctrlKey: true, shiftKey: true });
    expect(useTerminalStore.getState().isPanelOpen).toBe(true);

    platform.mac = true;
    useTerminalStore.setState({ isPanelOpen: false });
    press(document.body, { key: "T", ctrlKey: true, shiftKey: true });
    expect(useTerminalStore.getState().isPanelOpen).toBe(true);
    // There Ctrl+Shift+` does what ⌘` does: with the focus in the open panel, it hides it.
    const dock = document.createElement("div");
    dock.className = "terminal-panel-frame";
    const tab = document.createElement("button");
    dock.append(tab);
    document.body.append(dock);
    tab.focus();
    press(tab, { key: "~", ctrlKey: true, shiftKey: true });
    expect(useTerminalStore.getState().isPanelOpen).toBe(false);
    dock.remove();
  });

  // ⌘` on an open dock that didn't have the focus closed it; it goes into it now.
  it("moves the focus into an open dock with ⌘`, and closes it from inside", () => {
    platform.mac = true;
    useTerminalStore.setState({ isPanelOpen: true });
    const dock = document.createElement("div");
    dock.className = "terminal-panel-frame";
    dock.innerHTML = '<div role="tab" tabindex="0" aria-selected="true">logs</div>';
    document.body.append(dock);
    const tab = dock.querySelector<HTMLElement>("[role=tab]")!;
    tab.getClientRects = () => [{}] as unknown as DOMRectList;
    press(document.body, { key: "`", metaKey: true });
    expect(useTerminalStore.getState().isPanelOpen).toBe(true);
    expect(tab).toHaveFocus();
    press(tab, { key: "`", metaKey: true });
    expect(useTerminalStore.getState().isPanelOpen).toBe(false);
    dock.remove();
  });

  it("leaves the single keys to an open dialog, and ? still closes the shortcut list", () => {
    const heard = vi.fn();
    const events = ["kubeglass:focus-filter", "kubeglass:open-namespace-picker", "kubeglass:switch-tab"];
    for (const name of events) window.addEventListener(name, heard);
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    const button = document.createElement("button");
    dialog.append(button);
    document.body.append(dialog);
    for (const key of ["/", ":", ">", "n", "1", "?"]) press(button, { key });
    expect(heard).not.toHaveBeenCalled();
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    expect(useAppStore.getState().shortcutsModalOpen).toBe(false);

    useAppStore.getState().setShortcutsModalOpen(true);
    press(button, { key: "?" });
    expect(useAppStore.getState().shortcutsModalOpen).toBe(false);

    // A dialog out of sight (in the hidden dock) has no keys.
    dialog.style.display = "none";
    press(document.body, { key: "n" });
    expect(heard).toHaveBeenCalledOnce();
    for (const name of events) window.removeEventListener(name, heard);
  });

  // The palette over a delete dialog could switch the cluster, and the dialog then deleted there.
  it("doesn't open the palette over an open dialog, and still closes the palette, itself a dialog", () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    const button = document.createElement("button");
    dialog.append(button);
    document.body.append(dialog);
    press(button, { key: "k", ctrlKey: true });
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    press(button, { key: "P", ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);

    // Open, the palette is the dialog.
    useAppStore.getState().setCommandPaletteOpen(true);
    press(button, { key: "k", ctrlKey: true });
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
  });

  // The shortcut list, the sidebar over the page and the dock's New tab chooser hold nothing to lose.
  it("opens the palette over an overlay that holds no change", () => {
    const overlay = document.createElement("div");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute(HOLDS_NO_CHANGE, "");
    const button = document.createElement("button");
    overlay.append(button);
    document.body.append(overlay);
    press(button, { key: "k", ctrlKey: true });
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
  });

  it("off a Mac leaves Ctrl+K in the palette to the palette, which moves up with it", () => {
    useAppStore.getState().setCommandPaletteOpen(true);
    const palette = document.createElement("div");
    palette.setAttribute("cmdk-root", "");
    const input = document.createElement("input");
    palette.append(input);
    document.body.append(palette);
    expect(press(input, { key: "k", ctrlKey: true })).toBe(true);
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
    press(document.body, { key: "k", ctrlKey: true });
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
  });

  it("off a Mac leaves a shell its Ctrl keys, and Ctrl+Shift+P still opens the palette there", () => {
    useTerminalStore.setState({ isPanelOpen: false, layout: "tabs" });
    const target = shell();
    for (const key of ["k", "b", "t", "\\"]) {
      expect(press(target, { key, ctrlKey: true }), key).toBe(true);
    }
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    expect(useTerminalStore.getState().isPanelOpen).toBe(false);
    press(target, { key: "P", ctrlKey: true, shiftKey: true });
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
    useAppStore.getState().setCommandPaletteOpen(false);
    press(document.body, { key: "k", ctrlKey: true });
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
  });

  it("opens the palette with Cmd-K but not with Cmd-Shift-K, the cluster switcher", () => {
    platform.mac = true;
    press(document.body, { key: "K", metaKey: true, shiftKey: true });
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    press(document.body, { key: "k", metaKey: true });
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
  });

  it("leaves : to the terminal's colon commands inside the dock", () => {
    const panel = document.createElement("div");
    panel.className = "terminal-panel-frame";
    const button = document.createElement("button");
    panel.append(button);
    document.body.append(panel);

    press(button, { key: ":" });
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    press(document.body, { key: ":" });
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
  });

  it("leaves ⌘K to a shell of the open dock and to a pod's Shell tab, so the palette doesn't open as well", () => {
    useTerminalStore.setState({ isPanelOpen: true, sessions: [], activeSessionId: null, layout: "tabs" });
    useTerminalStore.getState().addSession({ id: "sh", label: "sh", namespace: "ns", pod: "p" });
    const mod = isMac ? { metaKey: true } : { ctrlKey: true };
    const panel = document.createElement("div");
    panel.className = "terminal-panel-frame";
    const shell = document.createElement("textarea");
    panel.append(shell);
    const inline = document.createElement("div");
    inline.setAttribute("data-terminal-keys", "");
    const inlineShell = document.createElement("textarea");
    inline.append(inlineShell);
    document.body.append(panel, inline);

    press(shell, { key: "k", ...mod });
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    press(inlineShell, { key: "k", ...mod });
    expect(useAppStore.getState().commandPaletteOpen).toBe(false);
    press(document.body, { key: "k", ...mod });
    expect(useAppStore.getState().commandPaletteOpen).toBe(true);
    useTerminalStore.setState({ isPanelOpen: false, sessions: [], activeSessionId: null });
  });

  // The shortcut list has ⌘Z under Everywhere; with nothing to undo it said nothing.
  it("says there is nothing to undo, outside a text field", () => {
    useWorkspaceStore.getState().clearUndoHistory();
    toast.info.mockClear();
    const fired = vi.fn();
    window.addEventListener("kubeglass:trigger-undo", fired);
    const mod = isMac ? { metaKey: true } : { ctrlKey: true };
    expect(press(document.body, { key: "z", ...mod })).toBe(false);
    expect(toast.info).toHaveBeenCalledWith("Nothing to undo");
    // A text field's own undo is left alone.
    const field = document.createElement("input");
    document.body.append(field);
    expect(press(field, { key: "z", ...mod })).toBe(true);
    expect(toast.info).toHaveBeenCalledTimes(1);
    expect(fired).not.toHaveBeenCalled();
    window.removeEventListener("kubeglass:trigger-undo", fired);
  });
});
