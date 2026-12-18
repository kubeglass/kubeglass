// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Option+Left and Option+Right in a shell on a Mac move a word back and
 * forward, as Terminal.app and iTerm2 make them (ESC b, ESC f). xterm.js 6
 * sends ESC [1;3D and ESC [1;3C, which zsh and bash leave unbound: they
 * typed ";3D" into the command line, and Enter ran it. Option is the Meta
 * key only when Settings › Terminal says so, since it types characters such
 * as @ on many keyboards.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTerminalStore } from "@/stores/terminalStore";
import type { TerminalSession } from "@/types/terminal";

import { Terminal } from "../Terminal";

/** What the terminal was made with, and what it was given since. */
interface Seen {
  options: Record<string, unknown>;
  onData: (data: string) => void;
  keyHandler?: (e: KeyboardEvent) => boolean;
}
const { xterm, Addon } = vi.hoisted(() => {
  const seen: Seen = { options: {}, onData: () => {} };
  return { xterm: seen, Addon: class { activate() {} dispose() {} fit() {} onContextLoss() {} } };
});
vi.mock("@xterm/xterm", async () => {
  const { FakeScreen } = await import("@/lib/terminal/__tests__/fake-screen");
  return {
    Terminal: class extends FakeScreen {
      options: Record<string, unknown>;
      unicode = { activeVersion: "" };
      constructor(options: Record<string, unknown>) {
        super(80);
        this.options = { ...options };
        xterm.options = this.options;
      }
      loadAddon() {}
      open() {}
      override writeln(line: string) { super.write(`${line}\r\n`); }
      onData(cb: (data: string) => void) { xterm.onData = cb; return { dispose() {} }; }
      onKey() { return { dispose() {} }; }
      onResize() { return { dispose() {} }; }
      onBell() { return { dispose() {} }; }
      onScroll() { return { dispose() {} }; }
      onSelectionChange() { return { dispose() {} }; }
      attachCustomKeyEventHandler(fn: (e: KeyboardEvent) => boolean) { xterm.keyHandler = fn; }
      // Typed as if from the keyboard: the terminal's onData gets it.
      input(data: string) { xterm.onData(data); }
      clear() {}
      focus() {}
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
vi.mock("../TerminalSearch", () => ({ TerminalSearch: () => null }));
vi.mock("@/hooks/security/usePermissions", () => ({
  usePermissions: () => ({ can: () => true, tooltip: () => undefined, result: () => undefined, loading: false }),
}));
// A Mac, whatever the machine the tests run on.
vi.mock("@/lib/utils", async (orig) => ({ ...(await orig<object>()), isMac: true }));

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static all: FakeSocket[] = [];
  readyState = FakeSocket.CONNECTING;
  binaryType = "blob";
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = FakeSocket.CLOSED; }
}

const tab: TerminalSession = {
  id: "s1", label: "web-1", namespace: "shop", pod: "web-1", clusterContext: "colima",
  clusterDisplayName: "colima", clusterColor: "#888", type: "pod-exec", createdAt: 0, fontSize: 12,
};
const initialTerminal = useTerminalStore.getState();

function Queries({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;
}

async function openShell() {
  render(<Terminal sessionId="s1" namespace="shop" pod="web-1" />, { wrapper: Queries });
  await act(async () => {});
  const ws = FakeSocket.all[0]!;
  act(() => {
    ws.readyState = FakeSocket.OPEN;
    ws.onopen?.();
  });
  return ws;
}

/** What the shell got, the terminal's input messages put together. */
const typed = (ws: FakeSocket) => ws.sent
  .map((m) => JSON.parse(m) as { type: string; payload: unknown })
  .filter((m) => m.type === "terminal_input")
  .map((m) => (typeof m.payload === "string" ? m.payload : (m.payload as { data?: string }).data ?? ""))
  .join("");

const press = (key: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key, cancelable: true, ...init });
  let handled = true;
  act(() => { handled = xterm.keyHandler?.(e) ?? true; });
  return { handled, prevented: e.defaultPrevented };
};

beforeEach(() => {
  FakeSocket.all = [];
  xterm.keyHandler = undefined;
  vi.stubGlobal("WebSocket", FakeSocket);
  useTerminalStore.setState({ sessions: [tab], activeSessionId: "s1" });
});

afterEach(() => {
  vi.unstubAllGlobals();
  useTerminalStore.setState(initialTerminal, true);
});

describe("Option keys in a shell on a Mac", () => {
  it("sends ESC b and ESC f for Option+Left and Option+Right, in place of xterm's own sequence", async () => {
    const ws = await openShell();
    const left = press("ArrowLeft", { altKey: true });
    expect(left).toEqual({ handled: false, prevented: true });
    const right = press("ArrowRight", { altKey: true });
    expect(right).toEqual({ handled: false, prevented: true });
    expect(typed(ws)).toBe("\x1bb\x1bf");
  });

  it("leaves the arrows without Option, with Shift or ⌘, and Option's letters to xterm", async () => {
    const ws = await openShell();
    expect(press("ArrowLeft").handled).toBe(true);
    expect(press("ArrowLeft", { altKey: true, shiftKey: true }).handled).toBe(true);
    expect(press("ArrowLeft", { altKey: true, metaKey: true }).handled).toBe(true);
    // Option+L is @ on a German keyboard.
    expect(press("@", { altKey: true }).handled).toBe(true);
    expect(typed(ws)).toBe("");
  });

  it("makes Option the Meta key only when the setting says so", async () => {
    await openShell();
    expect(xterm.options.macOptionIsMeta).toBe(false);
    act(() => useTerminalStore.getState().setOptionIsMeta(true));
    expect(xterm.options.macOptionIsMeta).toBe(true);
  });
});
