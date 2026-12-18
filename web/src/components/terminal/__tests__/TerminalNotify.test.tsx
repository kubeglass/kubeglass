// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Notify when commands finish: a desktop notification for a long command,
// for a shell that marks its commands with OSC 133. It came only while the
// window had the focus, timed from the end of the prompt, and said
// "(unknown)" for the command.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";
import { useTerminalStore } from "@/stores/terminalStore";
import type { TerminalSession } from "@/types/terminal";

import { Terminal } from "../Terminal";

const { Addon } = vi.hoisted(() => ({
  Addon: class { activate() {} dispose() {} fit() {} onContextLoss() {} },
}));
// The shell's OSC 133 marks reach the command blocks through xterm's parser
// (attachShellIntegration), so the screen calls OSC handlers as xterm does.
vi.mock("@xterm/xterm", async () => {
  const { FakeScreen } = await import("@/lib/terminal/__tests__/fake-screen");
  return {
    Terminal: class extends FakeScreen {
      options: Record<string, unknown> = {};
      unicode = { activeVersion: "" };
      constructor() { super(80); }
      loadAddon() {} open() {}
      onData() { return { dispose() {} }; } onKey() { return { dispose() {} }; } onResize() { return { dispose() {} }; }
      onBell() { return { dispose() {} }; } onScroll() { return { dispose() {} }; }
      onSelectionChange() { return { dispose() {} }; }
      attachCustomKeyEventHandler() {}
      clear() {} focus() {} scrollToLine() {} getSelection() { return ""; } dispose() {}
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
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { warning: vi.fn() } }));
vi.mock("@/hooks/security/usePermissions", () => ({
  usePermissions: () => ({ can: () => true, tooltip: () => undefined, result: () => undefined, loading: false }),
}));

class FakeSocket {
  static readonly CONNECTING = 0; static readonly OPEN = 1; static readonly CLOSING = 2; static readonly CLOSED = 3;
  static all: FakeSocket[] = [];
  readyState = 0; binaryType = "blob";
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  send() {} close() { this.readyState = 3; }
}

/** Notification as a browser with permission granted has it; records each one shown. */
const shown: { title: string; body?: string }[] = [];
class FakeNotification {
  static permission = "granted";
  constructor(title: string, options?: NotificationOptions) { shown.push({ title, body: options?.body }); }
  close() {}
  addEventListener() {}
}

const tab: TerminalSession = {
  id: "s1", label: "web-1", namespace: "shop", pod: "web-1", clusterContext: "colima",
  clusterDisplayName: "colima", clusterColor: "#888", type: "pod-exec", createdAt: 0, fontSize: 12,
};
const initialTerminal = useTerminalStore.getState();
const initialApp = useAppStore.getState();
const bytes = (text: string) => new TextEncoder().encode(text).buffer;

function Queries({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;
}

/**
 * Opens a shell and runs a command the shell marks with OSC 133: the
 * prompt (A, B), typing it for typingMs (the history takes the line at
 * Enter), then running it (C) for runMs until it ends (D).
 */
async function run({ focused, typingMs = 1_000, runMs = 30_000 }: { focused: boolean; typingMs?: number; runMs?: number }) {
  vi.spyOn(document, "hasFocus").mockReturnValue(focused);
  render(<Terminal sessionId="s1" namespace="shop" pod="web-1" />, { wrapper: Queries });
  await act(async () => {});
  const ws = FakeSocket.all[0]!;
  act(() => { ws.readyState = 1; ws.onopen?.(); });
  act(() => ws.onmessage?.({ data: bytes("\x1b]133;A\x07$ \x1b]133;B\x07") }));
  vi.setSystemTime(Date.now() + typingMs);
  act(() => useTerminalStore.getState().addCommandToHistory("s1", "make build"));
  act(() => ws.onmessage?.({ data: bytes("make build\r\n\x1b]133;C\x07") }));
  vi.setSystemTime(Date.now() + runMs);
  act(() => ws.onmessage?.({ data: bytes("done\r\n\x1b]133;D;0\x07") }));
}

beforeEach(() => {
  shown.length = 0;
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("Notification", FakeNotification);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(new Date("2026-10-15T12:00:00Z"));
  useTerminalStore.setState({ sessions: [tab], activeSessionId: "s1", notifyOnCompletion: true, notifyThresholdSeconds: 5 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useTerminalStore.setState(initialTerminal, true);
  useAppStore.setState(initialApp, true);
});

describe("Terminal: Notify when commands finish", () => {
  it("tells you a long command finished while KubeGlass is in the background, naming it", async () => {
    await run({ focused: false });
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe("Command succeeded");
    expect(shown[0]!.body).toMatch(/^make build\n/);
    expect(useTerminalStore.getState().commandBlocks.s1?.at(-1)?.command).toBe("make build");
  });

  it("says nothing while you look at the terminal", async () => {
    await run({ focused: true });
    expect(shown).toEqual([]);
  });

  it("counts from when the command started running, not while it was typed", async () => {
    await run({ focused: false, typingMs: 30_000, runMs: 1_000 });
    expect(shown).toEqual([]);
  });
});
