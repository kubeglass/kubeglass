// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTerminalStore } from "@/stores/terminalStore";

const platform = vi.hoisted(() => ({ mac: true }));
vi.mock("@/lib/utils", async (orig) => ({
  ...(await orig<object>()),
  get isMac() { return platform.mac; },
}));

import { browserKeeps, BUILTIN_KEYS, type DockAction, keysOn, platformKey } from "@/lib/extension-keys";

import { isPanelMod, type TerminalKey, terminalKeyFor, useTerminalShortcuts } from "../useTerminalShortcuts";

const handlers = {
  onSearch: vi.fn(),
  onClear: vi.fn(),
  onNewTerminal: vi.fn(),
  onCloseTerminal: vi.fn(),
  onColonCommand: vi.fn(),
  onQuickCommands: vi.fn(),
};

function Panel() {
  useTerminalShortcuts({ enabled: true, ...handlers });
  return (
    <>
      <button type="button">a list row</button>
      <div className="terminal-panel-frame">
        <button type="button">a tab</button>
        <div className="xterm"><textarea aria-label="shell" /></div>
        <div data-dock-content=""><button type="button">in the logs</button></div>
      </div>
    </>
  );
}

const el = (name: string) => [...document.querySelectorAll("button, textarea")].find((e) => e.textContent === name || e.getAttribute("aria-label") === name) as HTMLElement;

/** Fires key on target and says whether the panel took it, and whether the page (a bubbling listener) still saw it. */
function press(target: HTMLElement, init: KeyboardEventInit) {
  const page = vi.fn();
  window.addEventListener("keydown", page);
  const notCanceled = fireEvent.keyDown(target, init);
  window.removeEventListener("keydown", page);
  return { taken: !notCanceled, pageSaw: page.mock.calls.length > 0 };
}

beforeEach(() => {
  for (const f of Object.values(handlers)) f.mockReset();
  useTerminalStore.setState({ sessions: [], activeSessionId: null, layout: "tabs", focusedPaneId: null });
  useTerminalStore.getState().addSession({ id: "a", label: "a", namespace: "ns", pod: "p" });
  useTerminalStore.getState().addSession({ id: "b", label: "b", namespace: "ns", pod: "p" });
  useTerminalStore.getState().setActiveSession("a");
});
afterEach(() => {
  platform.mac = true;
  useTerminalStore.setState({ sessions: [], activeSessionId: null, isPanelOpen: false });
});

describe("isPanelMod", () => {
  it("is ⌘ on a Mac and Ctrl elsewhere, never both", () => {
    expect(isPanelMod({ metaKey: true, ctrlKey: false }, true)).toBe(true);
    expect(isPanelMod({ metaKey: false, ctrlKey: true }, true)).toBe(false);
    expect(isPanelMod({ metaKey: false, ctrlKey: true }, false)).toBe(true);
    expect(isPanelMod({ metaKey: true, ctrlKey: false }, false)).toBe(false);
    expect(isPanelMod({ metaKey: true, ctrlKey: true }, true)).toBe(false);
  });
});

describe("terminalKeyFor", () => {
  it("names the panel's action for a key, only with the focus in the panel", () => {
    // The page without the hook, so nothing takes the key first.
    render(<><button type="button">a list row</button><div className="terminal-panel-frame"><button type="button">a tab</button><div className="xterm"><textarea aria-label="shell" /></div><div data-dock-content=""><button type="button">in the logs</button></div></div></>);
    const at = (target: HTMLElement, init: KeyboardEventInit) => {
      const e = new KeyboardEvent("keydown", { bubbles: true, ...init });
      Object.defineProperty(e, "target", { value: target });
      return terminalKeyFor(e, true);
    };
    expect(at(el("shell"), { key: "k", metaKey: true })).toBe("clear");
    expect(at(el("shell"), { key: "3", metaKey: true })).toBe("tab3");
    expect(at(el("a tab"), { key: "D", metaKey: true, shiftKey: true })).toBe("splitV");
    expect(at(el("a tab"), { key: "k", ctrlKey: true })).toBe("panePrev");
    expect(at(el("a list row"), { key: "k", metaKey: true })).toBeUndefined();
    expect(at(el("in the logs"), { key: "f", metaKey: true })).toBeUndefined();
    expect(terminalKeyFor(Object.defineProperty(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }), "target", { value: el("a tab") }), false)).toBe("panePrev");
  });

  it("off a Mac leaves the shell its Ctrl keys, and everywhere its Alt+arrows; Ctrl+Shift keys are still the panel's", () => {
    render(<><div className="terminal-panel-frame"><button type="button">a tab</button><div className="xterm"><textarea aria-label="shell" /></div></div></>);
    const at = (target: HTMLElement, init: KeyboardEventInit, mac: boolean) => {
      const e = new KeyboardEvent("keydown", { bubbles: true, ...init });
      Object.defineProperty(e, "target", { value: target });
      return terminalKeyFor(e, mac);
    };
    // Ctrl+W deletes a word, Ctrl+D ends input, Ctrl+K kills the line, Ctrl+F moves on, Ctrl+T swaps, Ctrl+[ is Escape.
    for (const key of ["w", "d", "k", "f", "t", "[", "]", "=", "-", "0", "2"]) {
      expect(at(el("shell"), { key, ctrlKey: true }, false), key).toBeUndefined();
    }
    for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
      expect(at(el("shell"), { key, altKey: true }, false), key).toBeUndefined();
      expect(at(el("shell"), { key, altKey: true }, true), key).toBeUndefined();
    }
    // Ctrl+Shift+` opens a tab (the browser keeps Ctrl+T and Ctrl+Shift+T), Ctrl+Shift+F finds.
    expect(at(el("shell"), { key: "~", ctrlKey: true, shiftKey: true }, false)).toBe("newTab");
    expect(at(el("shell"), { key: "D", ctrlKey: true, shiftKey: true }, false)).toBe("splitV");
    expect(at(el("shell"), { key: "F", ctrlKey: true, shiftKey: true }, false)).toBe("search");
    expect(at(el("a tab"), { key: "F", ctrlKey: true, shiftKey: true }, false)).toBe("search");
    expect(at(el("shell"), { key: "{", ctrlKey: true, shiftKey: true }, false)).toBe("prevTab");
    // Outside the shell Ctrl is the command key, and Alt+arrows move between panes.
    expect(at(el("a tab"), { key: "d", ctrlKey: true }, false)).toBe("splitH");
    expect(at(el("a tab"), { key: "ArrowLeft", altKey: true }, false)).toBe("panePrev");
  });
});

describe("useTerminalShortcuts", () => {
  it("leaves the page's keys alone while the focus is outside the panel", () => {
    render(<Panel />);
    const row = el("a list row");
    for (const init of [{ key: "f", metaKey: true }, { key: "k", metaKey: true }, { key: "P", metaKey: true, shiftKey: true }, { key: "d", metaKey: true }]) {
      expect(press(row, init)).toEqual({ taken: false, pageSaw: true });
    }
    expect(handlers.onSearch).not.toHaveBeenCalled();
    expect(handlers.onClear).not.toHaveBeenCalled();
    expect(handlers.onQuickCommands).not.toHaveBeenCalled();
    expect(useTerminalStore.getState().layout).toBe("tabs");
  });

  it("in the shell, ⌘K clears it and the command palette doesn't open as well", () => {
    render(<Panel />);
    expect(press(el("shell"), { key: "k", metaKey: true })).toEqual({ taken: true, pageSaw: false });
    expect(handlers.onClear).toHaveBeenCalledOnce();
    expect(press(el("shell"), { key: "f", metaKey: true }).taken).toBe(true);
    expect(handlers.onSearch).toHaveBeenCalledOnce();
    expect(press(el("shell"), { key: "P", metaKey: true, shiftKey: true }).pageSaw).toBe(false);
    expect(handlers.onQuickCommands).toHaveBeenCalledOnce();
  });

  it("on a Mac, Ctrl+K in the shell is the shell's, and outside it moves to the previous pane", () => {
    render(<Panel />);
    useTerminalStore.getState().setFocusedPane("b");
    expect(press(el("shell"), { key: "k", ctrlKey: true }).taken).toBe(false);
    expect(handlers.onClear).not.toHaveBeenCalled();
    expect(press(el("a tab"), { key: "k", ctrlKey: true }).taken).toBe(true);
    expect(useTerminalStore.getState().focusedPaneId).toBe("a");
    expect(press(el("a tab"), { key: "j", ctrlKey: true }).taken).toBe(true);
    expect(useTerminalStore.getState().focusedPaneId).toBe("b");
  });

  it("off a Mac, Ctrl is the command key outside the shell, and in the shell Ctrl+K and Ctrl+W are the shell's", () => {
    platform.mac = false;
    render(<Panel />);
    useTerminalStore.getState().setFocusedPane("b");
    expect(press(el("a tab"), { key: "k", ctrlKey: true }).taken).toBe(true);
    expect(useTerminalStore.getState().focusedPaneId).toBe("a");
    expect(handlers.onClear).not.toHaveBeenCalled();
    expect(press(el("shell"), { key: "k", ctrlKey: true }).taken).toBe(false);
    expect(press(el("shell"), { key: "w", ctrlKey: true }).taken).toBe(false);
    expect(handlers.onClear).not.toHaveBeenCalled();
    expect(handlers.onCloseTerminal).not.toHaveBeenCalled();
    // The browser keeps Ctrl+Shift+W there: the dock doesn't take it.
    expect(press(el("shell"), { key: "W", ctrlKey: true, shiftKey: true }).taken).toBe(false);
    expect(handlers.onCloseTerminal).not.toHaveBeenCalled();
    // ⌘ is nothing special there.
    expect(press(el("shell"), { key: "f", metaKey: true }).taken).toBe(false);
  });

  it("in a logs or YAML tab only the tab keys act, so the viewer and editor keep ⌘F and ⌘D", () => {
    render(<Panel />);
    const logs = el("in the logs");
    expect(press(logs, { key: "f", metaKey: true }).taken).toBe(false);
    expect(press(logs, { key: "d", metaKey: true }).taken).toBe(false);
    expect(press(logs, { key: "k", ctrlKey: true }).taken).toBe(false);
    expect(useTerminalStore.getState().layout).toBe("tabs");
    expect(press(logs, { key: "2", metaKey: true }).taken).toBe(true);
    expect(useTerminalStore.getState().activeSessionId).toBe("b");
    // The viewer has no `:`, so it opens the colon commands, as elsewhere in the panel.
    expect(press(logs, { key: ":" }).taken).toBe(true);
    expect(handlers.onColonCommand).toHaveBeenCalledOnce();
  });

  it("doesn't search or clear a tab that has no shell", () => {
    useTerminalStore.getState().requestPodLogs("ns", "p");
    render(<Panel />);
    expect(press(el("a tab"), { key: "f", metaKey: true }).taken).toBe(false);
    expect(press(el("a tab"), { key: "k", metaKey: true }).pageSaw).toBe(true);
    expect(handlers.onSearch).not.toHaveBeenCalled();
    expect(handlers.onClear).not.toHaveBeenCalled();
  });
});

/** A key press for a key as the extensions file writes it, as a US keyboard sends it. */
function eventFor(key: string, target: Element): KeyboardEvent {
  const parts = key.split(/-(?=.)/);
  const name = parts.pop()!;
  const mods = new Set(parts);
  const shift = mods.has("Shift");
  const SHIFTED: Record<string, string> = { "`": "~", "[": "{", "]": "}", "=": "+", "-": "_", "1": "!" };
  const k = name.length === 1 ? (shift ? SHIFTED[name] ?? name.toUpperCase() : name.toLowerCase()) : name;
  const e = new KeyboardEvent("keydown", { key: k, ctrlKey: mods.has("Ctrl"), altKey: mods.has("Alt"), shiftKey: shift, metaKey: mods.has("Meta"), bubbles: true });
  Object.defineProperty(e, "target", { value: target });
  return e;
}

const ACTION: Partial<Record<DockAction, TerminalKey>> = {
  newTab: "newTab", closeTab: "closeTab", prevTab: "prevTab", nextTab: "nextTab", splitH: "splitH", splitV: "splitV",
  fullscreen: "fullscreen", search: "search", clear: "clear", fontUp: "fontUp", fontDown: "fontDown", fontReset: "fontReset",
  broadcast: "broadcast", quickCommands: "quickCommands", zoomPane: "zoomPane",
};

describe("the dock's keys on each platform", () => {
  beforeEach(() => {
    render(<><div className="terminal-panel-frame"><button type="button">a tab</button><div className="xterm"><textarea aria-label="shell" /></div></div></>);
  });

  it("do what the shortcut list says, on the platform it says it for", () => {
    for (const mac of [true, false]) {
      for (const b of BUILTIN_KEYS) {
        const want = b.action && ACTION[b.action];
        if (!want) continue;
        for (const key of keysOn(b, { mac, firefox: false })) {
          expect(terminalKeyFor(eventFor(key, el("a tab")), mac, false), `${key} on ${mac ? "a Mac" : "Windows and Linux"}`).toBe(want);
        }
      }
    }
  });

  it("never take a key the browser keeps on that platform", () => {
    const chords = ["T", "W", "N", "Q", "Shift-T", "Shift-W", "Shift-N", "Shift-[", "Shift-]", "Shift-Q", "PageUp", "PageDown", "F4"];
    for (const mac of [true, false]) {
      for (const chord of chords) {
        const key = platformKey(`Mod-${chord}`, mac);
        if (!browserKeeps(key, { mac, firefox: false })) continue;
        for (const target of [el("a tab"), el("shell")]) {
          expect(terminalKeyFor(eventFor(key, target), mac, false), `${key} on ${mac ? "a Mac" : "Windows and Linux"}`).toBeUndefined();
        }
      }
    }
    // Firefox keeps ⌘⇧P and Ctrl+Shift+P for a private window.
    expect(terminalKeyFor(eventFor("Shift-Meta-P", el("a tab")), true, true)).toBeUndefined();
    expect(terminalKeyFor(eventFor("Shift-Meta-P", el("a tab")), true, false)).toBe("quickCommands");
  });

  it("give one key one meaning wherever the focus is in the panel", () => {
    // Off a Mac Ctrl+Shift+F is find, in the shell and outside it; on a Mac ⌘⇧F is full screen.
    expect(terminalKeyFor(eventFor("Ctrl-Shift-F", el("shell")), false)).toBe("search");
    expect(terminalKeyFor(eventFor("Ctrl-Shift-F", el("a tab")), false)).toBe("search");
    expect(terminalKeyFor(eventFor("Shift-Meta-F", el("shell")), true)).toBe("fullscreen");
    expect(terminalKeyFor(eventFor("Shift-Meta-F", el("a tab")), true)).toBe("fullscreen");
    expect(terminalKeyFor(eventFor("Ctrl-Shift-`", el("shell")), false)).toBe("newTab");
    expect(terminalKeyFor(eventFor("Ctrl-Shift-`", el("a tab")), false)).toBe("newTab");
  });
});
