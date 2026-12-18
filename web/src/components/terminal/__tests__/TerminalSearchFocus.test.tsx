// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Esc in a terminal's search box closes the search and gives the terminal
 * the keyboard back. The box went away with the focus in it, which fell to
 * nothing, so the next Esc went to the page (up to the list, ending the
 * Shell tab's shell) and letters typed then ran the page's keys.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { detailKeyOf } from "@/components/detail/detailKeys";
import { terminalSearchToggles, useTerminalStore } from "@/stores/terminalStore";
import type { TerminalSession } from "@/types/terminal";

import { Terminal } from "../Terminal";

const { Addon } = vi.hoisted(() => ({
  Addon: class { activate() {} dispose() {} fit() {} onContextLoss() {} clearDecorations() {} findNext() { return false; } findPrevious() { return false; } onDidChangeResults() { return { dispose() {} }; } },
}));
vi.mock("@xterm/xterm", async () => {
  const { FakeScreen } = await import("@/lib/terminal/__tests__/fake-screen");
  return {
    Terminal: class extends FakeScreen {
      options: Record<string, unknown> = {};
      unicode = { activeVersion: "" };
      textarea?: HTMLTextAreaElement;
      constructor() { super(80); }
      loadAddon() {}
      // As xterm does: its own box, and a textarea in it that takes the keys.
      open(parent: HTMLElement) {
        const box = document.createElement("div");
        box.className = "xterm";
        this.textarea = document.createElement("textarea");
        this.textarea.setAttribute("aria-label", "Terminal input");
        box.appendChild(this.textarea);
        parent.appendChild(box);
      }
      override writeln(line: string) { super.write(`${line}\r\n`); }
      onData() { return { dispose() {} }; }
      onKey() { return { dispose() {} }; }
      onResize() { return { dispose() {} }; }
      onBell() { return { dispose() {} }; }
      onScroll() { return { dispose() {} }; }
      onSelectionChange() { return { dispose() {} }; }
      attachCustomKeyEventHandler() {}
      clear() {}
      focus() { this.textarea?.focus(); }
      scrollToLine() {}
      getSelection() { return ""; }
      dispose() {}
    },
  };
});
vi.mock("@xterm/addon-fit", () => ({ FitAddon: Addon }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: Addon }));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: Addon }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: Addon }));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: Addon }));
vi.mock("@/lib/terminal/status-colors", () => ({ attachStatusColors: () => ({ dispose() {} }) }));
vi.mock("@/lib/terminal/SmartSelection", () => ({ configureSmartSelection: () => {} }));
vi.mock("@/hooks/security/usePermissions", () => ({
  usePermissions: () => ({ can: () => true, tooltip: () => undefined, result: () => undefined, loading: false }),
}));

class FakeSocket {
  static readonly OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {}
  send() {}
  close() {}
}

const tab: TerminalSession = {
  id: "s1", label: "web-1", namespace: "shop", pod: "web-1", clusterContext: "colima",
  clusterDisplayName: "colima", clusterColor: "#888", type: "pod-exec", createdAt: 0, fontSize: 12,
};
const initial = useTerminalStore.getState();

function Queries({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  vi.stubGlobal("WebSocket", FakeSocket);
  useTerminalStore.setState({ sessions: [tab], activeSessionId: "s1" });
});
afterEach(() => {
  vi.unstubAllGlobals();
  useTerminalStore.setState(initial, true);
});

describe("a terminal's search box", () => {
  it("gives the terminal the keyboard back on Esc, so the next Esc is the program's, not the page's", async () => {
    render(<Terminal sessionId="s1" namespace="shop" pod="web-1" />, { wrapper: Queries });
    await act(async () => {});
    act(() => terminalSearchToggles.s1?.());
    const box = screen.getByRole("textbox", { name: /search/i });
    box.focus();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: /search/i })).toBeNull();
    expect(screen.getByLabelText("Terminal input")).toHaveFocus();
    const next = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    screen.getByLabelText("Terminal input").dispatchEvent(next);
    expect(detailKeyOf(next)).toBeUndefined();
  });
});
