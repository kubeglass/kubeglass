// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a shell tab says while its socket opens: "Connected" once the shell
 * is there, and never before the reason a refused shell gives. The tab's
 * state (its disconnected badge) and the retries after a dropped
 * connection follow the socket, as before. A shell the cluster refused
 * says why over the terminal, with what to do next, and doesn't try again.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as DebugContainerModule from "@/lib/terminal/debug-container";
import { useAppStore } from "@/stores/appStore";
import { focusOnConnect, terminalInputCallbacks, useTerminalStore } from "@/stores/terminalStore";
import type { TerminalSession } from "@/types/terminal";

import { Terminal } from "../Terminal";

// xterm draws on a canvas; this one keeps what the tab writes.
const { written, Addon } = vi.hoisted(() => ({
  written: { text: "", focused: 0, onData: (_data: string) => {}, onKey: (_e: { key: string }) => {}, onResize: (_size: { cols: number; rows: number }) => {} },
  Addon: class {
    activate() {}
    dispose() {}
    fit() {}
    onContextLoss() {}
  },
}));
// Its screen keeps rows and the cursor, which the command history reads.
vi.mock("@xterm/xterm", async () => {
  const { FakeScreen } = await import("@/lib/terminal/__tests__/fake-screen");
  return {
    Terminal: class extends FakeScreen {
      options: Record<string, unknown> = {};
      unicode = { activeVersion: "" };
      constructor() { super(80); }
      loadAddon() {}
      open() {}
      override write(data: string | Uint8Array, cb?: () => void) {
        written.text += typeof data === "string" ? data : new TextDecoder().decode(data);
        super.write(data, cb);
      }
      override writeln(line: string) { written.text += `${line}\n`; super.write(`${line}\r\n`); }
      onData(cb: (data: string) => void) { written.onData = cb; return { dispose() {} }; }
      onKey(cb: (e: { key: string }) => void) { written.onKey = cb; return { dispose() {} }; }
      onResize(cb: (size: { cols: number; rows: number }) => void) { written.onResize = cb; return { dispose() {} }; }
      onBell() { return { dispose() {} }; }
      onScroll() { return { dispose() {} }; }
      onSelectionChange() { return { dispose() {} }; }
      attachCustomKeyEventHandler() {}
      clear() {}
      focus() { written.focused++; }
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
const debug = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("@/lib/terminal/debug-container", async (orig) => ({
  ...(await orig<typeof DebugContainerModule>()),
  debugContainerFor: (...args: unknown[]) => debug.fn(...args),
}));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { warning: vi.fn() } }));
// Whether KubeGlass answers /healthz after a socket closed with 1001.
const server = vi.hoisted(() => ({ stopped: false }));
vi.mock("@/lib/terminal/server-stopped", () => ({ kubeGlassStopped: async () => server.stopped }));
const demo = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), isDemoMode: () => demo.on }));
// The demo shell's kubectl reads these when it starts; small stand-ins load before the test ends.
vi.mock("@/lib/demo-data", () => ({ getDemoResponse: () => undefined }));
vi.mock("@/lib/demo-data/connect", () => ({ asDemoContext: (_cluster: string, read: () => unknown) => read() }));
vi.mock("@/hooks/security/usePermissions", () => ({
  usePermissions: () => ({ can: () => true, tooltip: () => undefined, result: () => undefined, loading: false }),
}));

/** A socket the test plays the server's side of. */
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
  serverOpens() { this.readyState = FakeSocket.OPEN; this.onopen?.(); }
  serverSends(msg: { type: string; payload?: unknown }) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  serverSendsRaw(data: string | ArrayBuffer) { this.onmessage?.({ data }); }
  serverCloses(code: number, reason = "") { this.readyState = FakeSocket.CLOSED; this.onclose?.({ code, reason }); }
}

const tab: TerminalSession = {
  id: "s1", label: "web-1", namespace: "shop", pod: "web-1", clusterContext: "colima",
  clusterDisplayName: "colima", clusterColor: "#888", type: "pod-exec", createdAt: 0, fontSize: 12,
};
const initialTerminal = useTerminalStore.getState();
const initialApp = useAppStore.getState();
const tabState = () => useTerminalStore.getState().sessions.find((s) => s.id === "s1");
const connectedLines = () => written.text.match(/✓ Connected/g)?.length ?? 0;

/** A refused shell reads its pod (ShellRefused), so the tab needs a query client. */
function Queries({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;
}

async function openTab() {
  render(<Terminal sessionId="s1" namespace="shop" pod="web-1" />, { wrapper: Queries });
  // The socket is made in a microtask after the terminal mounts.
  await act(async () => {});
  return socket(0);
}

/** The tab as the dock shows it: its container and shell are the store's, which the tab changes. */
function DockTab() {
  const s = useTerminalStore((st) => st.sessions.find((x) => x.id === "s1"));
  return <Terminal sessionId="s1" namespace={s?.namespace} pod={s?.pod} container={s?.container} shell={s?.customCommand || s?.shellType} />;
}

async function openDockTab(container?: string) {
  useTerminalStore.setState({ sessions: [{ ...tab, container, label: container ? `web-1/${container}` : "web-1" }] });
  render(<MemoryRouter><DockTab /></MemoryRouter>, { wrapper: Queries });
  await act(async () => {});
  return socket(0);
}

/** The server refuses the exec as internal/ws sendRefused and End do. */
function refuse(ws: FakeSocket, payload: Record<string, string>) {
  act(() => {
    ws.serverOpens();
    ws.serverSends({ type: "error", payload: { message: "refused", ...payload } });
    ws.serverCloses(1011, "exec_failed");
  });
}

const containerOf = (ws: FakeSocket) => new URL(ws.url).searchParams.get("container");
/** The shell's output as the server sends it: a binary message of its bytes. */
const bytes = (text: string) => new TextEncoder().encode(text).buffer;

function socket(i: number): FakeSocket {
  const ws = FakeSocket.all[i];
  if (!ws) throw new Error(`no socket ${i}; ${FakeSocket.all.length} made`);
  return ws;
}

beforeEach(() => {
  written.text = "";
  written.focused = 0;
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  useTerminalStore.setState({ sessions: [tab], activeSessionId: "s1" });
  useAppStore.setState({ impersonation: { user: "bob", groups: [] } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useTerminalStore.setState(initialTerminal, true);
  useAppStore.setState(initialApp, true);
});

describe("Terminal connecting", () => {
  it("says it is connected when the shell's first output arrives, just above it", async () => {
    const ws = await openTab();
    act(() => ws.serverOpens());
    act(() => ws.serverSends({ type: "terminal_meta", payload: { shell: "/bin/sh", container: "web" } }));
    expect(connectedLines()).toBe(0);
    act(() => ws.serverSendsRaw(bytes("/ # ")));
    expect(written.text).toContain("✓ Connected\x1b[0m\n/ # ");
    act(() => ws.serverSendsRaw(bytes("ls\r\n")));
    expect(connectedLines()).toBe(1);
  });

  it("gives the reason of a socket refused after its upgrade, and doesn't say it connected", async () => {
    const ws = await openTab();
    act(() => {
      ws.serverOpens();
      ws.serverCloses(4403, "act_as_forbidden: not allowed to act as this identity");
    });
    expect(written.text).toContain("You may not act as bob on this cluster.");
    expect(connectedLines()).toBe(0);
  });

  // The read-only middleware refuses the shell on this computer before the handler does, with 4423.
  it("says a read-only KubeGlass keeps the shell on this computer off", async () => {
    render(<Terminal sessionId="s1" type="local-shell" />, { wrapper: Queries });
    await act(async () => {});
    act(() => socket(0).serverCloses(4423, "KubeGlass is in read-only mode: changes, shells and port forwarding are turned off."));
    expect(written.text).toContain("Shells are off: KubeGlass runs in read-only mode.");
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("gives the read-only refusal without saying it connected", async () => {
    const ws = await openTab();
    act(() => {
      ws.serverOpens();
      ws.serverCloses(4423, "read-only mode");
    });
    expect(written.text).toContain("Shells are off: KubeGlass runs in read-only mode.");
    expect(connectedLines()).toBe(0);
  });

  it("says the exec was forbidden, and not that it connected, when the cluster refuses it", async () => {
    const ws = await openTab();
    act(() => {
      ws.serverOpens();
      ws.serverSends({ type: "terminal_meta", payload: { shell: "/bin/sh", container: "" } });
      ws.serverSends({ type: "error", payload: 'Exec stream error: pods "web-1" is forbidden: User "bob" cannot create resource "pods/exec"' });
      ws.serverCloses(1011, "exec_failed");
    });
    expect(written.text).toContain("Access denied.");
    expect(connectedLines()).toBe(0);
  });

  it("shows the tab connected while the socket is open, disconnected after a refusal, and doesn't try again", async () => {
    const ws = await openTab();
    act(() => ws.serverOpens());
    expect(tabState()).toMatchObject({ connected: true, disconnected: false });
    act(() => ws.serverCloses(4403, "act_as_forbidden: not allowed to act as this identity"));
    expect(tabState()).toMatchObject({ connected: false, disconnected: true });
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("tries again after a dropped connection, and says it is connected when the new shell answers", async () => {
    const ws = await openTab();
    act(() => {
      ws.serverOpens();
      ws.serverSendsRaw(bytes("$ "));
      ws.serverCloses(1006);
    });
    expect(written.text).toContain("Connection lost.");
    expect(written.text).toContain("Reconnecting (1/10)…");
    expect(tabState()).toMatchObject({ connected: false, disconnected: true });

    act(() => { vi.advanceTimersByTime(1_300); });
    expect(FakeSocket.all).toHaveLength(2);
    const again = socket(1);
    act(() => again.serverOpens());
    expect(tabState()).toMatchObject({ connected: true, disconnected: false });
    expect(connectedLines()).toBe(1);
    act(() => again.serverSendsRaw(bytes("$ ")));
    expect(connectedLines()).toBe(2);

    // The open socket started the count again.
    act(() => again.serverCloses(1006));
    expect(written.text.match(/Reconnecting \(1\/10\)…/g)).toHaveLength(2);
  });
});

describe("Terminal messages", () => {
  it("says a shell that exited ended, with its code, and not that it didn't open", async () => {
    const ws = await openTab();
    act(() => {
      ws.serverOpens();
      ws.serverSendsRaw(bytes("$ "));
      ws.serverSends({ type: "terminal_exit", payload: { code: 137 } });
      ws.serverCloses(1000);
    });
    expect(written.text).toContain("The shell was killed (exit code 137)");
    expect(screen.queryByText("The shell didn't open. Click to try again.")).toBeNull();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("names the code of a shell that exited with another one", async () => {
    const ws = await openTab();
    act(() => {
      ws.serverOpens();
      ws.serverSendsRaw(bytes("$ "));
      ws.serverSends({ type: "terminal_exit", payload: { code: 1 } });
      ws.serverCloses(1000);
    });
    expect(written.text).toContain("The shell exited with code 1.");
  });

  it("writes nothing for a message of a type it doesn't know", async () => {
    const ws = await openTab();
    act(() => ws.serverOpens());
    const before = written.text;
    act(() => ws.serverSends({ type: "terminal_surprise", payload: "{}" }));
    expect(written.text).toBe(before);
  });

  it("writes nothing for empty output, and says it is connected only when the shell writes something", async () => {
    const ws = await openTab();
    act(() => ws.serverOpens());
    const before = written.text;
    act(() => ws.serverSendsRaw(bytes("")));
    expect(written.text).toBe(before);
    act(() => ws.serverSendsRaw(bytes("/ # ")));
    expect(written.text).toBe(`${before}\x1b[32m ✓ Connected\x1b[0m\n/ # `);
  });

  it("writes text that isn't a message as it comes, text and bytes", async () => {
    const ws = await openTab();
    act(() => ws.serverOpens());
    act(() => ws.serverSendsRaw("plain output\r\n"));
    expect(written.text).toContain("✓ Connected\x1b[0m\nplain output\r\n");
    act(() => ws.serverSendsRaw("42"));
    expect(written.text.endsWith("plain output\r\n42")).toBe(true);
    act(() => ws.serverSendsRaw(new TextEncoder().encode("bytes").buffer));
    expect(written.text.endsWith("42bytes")).toBe(true);
  });
});

describe("Terminal bytes and words", () => {
  it("shows a character the server's output splits between two messages whole", async () => {
    const ws = await openTab();
    act(() => ws.serverOpens());
    const text = new TextEncoder().encode("ファイル一覧\r\n");
    act(() => {
      ws.serverSendsRaw(text.slice(0, 4).buffer);
      ws.serverSendsRaw(text.slice(4, 8).buffer);
      ws.serverSendsRaw(text.slice(8).buffer);
    });
    expect(written.text).toContain("ファイル一覧\r\n");
    expect(written.text).not.toContain("\uFFFD");
  });

  it("sends a paste over 1 MiB in pieces under the server's limit, in order", async () => {
    const ws = await openTab();
    act(() => ws.serverOpens());
    const paste = Array.from({ length: 40 }, (_, i) => `${String(i).padStart(2, "0")}${"x".repeat(64 * 1024 - 2)}`).join("");
    act(() => terminalInputCallbacks.s1!(paste));
    const pieces = ws.sent.map((m) => JSON.parse(m) as { type: string; payload: unknown }).filter((m) => m.type === "terminal_input");
    expect(pieces.length).toBe(40);
    expect(Math.max(...ws.sent.map((m) => new TextEncoder().encode(m).length))).toBeLessThan(1024 * 1024);
    expect(pieces.map((p) => p.payload).join("")).toBe(paste);
  });

  it("words the idle warning and the reason a session closed in the tab's language", async () => {
    const ws = await openTab();
    act(() => {
      ws.serverOpens();
      ws.serverSends({ type: "terminal_idle_warning", payload: { code: "idle_close", seconds: 342, limitSeconds: 1800, message: "Warning: session will close in 5m42s due to inactivity" } });
    });
    expect(written.text).toContain("\x1b[33m ⚠ This shell closes in 5m42s without input or output.\x1b[0m");
    expect(written.text).not.toContain("Warning: session will close");
    act(() => ws.serverSends({ type: "error", payload: { code: "idle_closed", limitSeconds: 1800, message: "Session closed due to inactivity" } }));
    expect(written.text).toContain("\x1b[31m ✖ Closed after 30m without input or output.\x1b[0m");
    act(() => ws.serverSends({ type: "error", payload: { code: "exec_stream_failed", message: "Exec stream error: stream reset", detail: "stream reset" } }));
    expect(written.text).toContain("\x1b[31m ✖ The connection to the shell broke.\x1b[0m \x1b[90mstream reset\x1b[0m");
  });
});

describe("Terminal focus and the way back", () => {
  it("takes the keyboard when a shell the user opened connects, and not for a tab restored on load", async () => {
    focusOnConnect.add("s1");
    const ws = await openTab();
    act(() => ws.serverOpens());
    expect(written.focused).toBe(1);
    // A drop reconnects by itself, without taking the keyboard again.
    act(() => ws.serverCloses(1006));
    act(() => { vi.advanceTimersByTime(1_300); });
    act(() => socket(1).serverOpens());
    expect(written.focused).toBe(1);
  });

  it("doesn't take the keyboard from a field the user is typing in", async () => {
    focusOnConnect.add("s1");
    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    const ws = await openTab();
    act(() => ws.serverOpens());
    expect(written.focused).toBe(0);
    field.remove();
  });

  it("after the shell exits, offers Enter and a Reconnect button, and either opens it again with the keyboard", async () => {
    const ws = await openTab();
    act(() => {
      ws.serverOpens();
      ws.serverSendsRaw(bytes("$ exit\r\n"));
      ws.serverCloses(1000);
    });
    expect(written.text).toContain("Session ended.");
    expect(written.text).toContain("Press Enter to reconnect.");
    // Other keys go nowhere.
    act(() => written.onData("x"));
    expect(FakeSocket.all).toHaveLength(1);
    act(() => written.onData("\r"));
    expect(FakeSocket.all).toHaveLength(2);
    act(() => socket(1).serverOpens());
    expect(written.focused).toBe(1);

    act(() => {
      socket(1).serverSendsRaw(bytes("$ "));
      socket(1).serverCloses(1000);
    });
    fireEvent.click(screen.getByRole("button", { name: "Reconnect to terminal session" }));
    expect(FakeSocket.all).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "Reconnect to terminal session" })).toBeNull();
  });
});

describe("Terminal when KubeGlass stops", () => {
  afterEach(() => { server.stopped = false; });

  // After Ctrl-C at KubeGlass's terminal the tab said "Session ended. Press Enter to reconnect." while the cluster chip stayed green.
  it("says KubeGlass stopped, and asks for a connection check at once", async () => {
    server.stopped = true;
    const asked = vi.fn();
    window.addEventListener("kubeglass:check-connection", asked);
    const ws = await openTab();
    await act(async () => {
      ws.serverOpens();
      ws.serverSendsRaw(bytes("$ "));
      ws.serverCloses(1001, "server shutting down");
    });
    window.removeEventListener("kubeglass:check-connection", asked);
    expect(asked).toHaveBeenCalled();
    expect(written.text).toContain("KubeGlass stopped, and this shell with it.");
    expect(written.text).toContain("Start kubeglass again, then press Enter to reconnect.");
    expect(written.text).not.toContain("Session ended.");
  });

  // During a rolling update in a cluster, /healthz fails behind the ingress for a moment; nobody starts KubeGlass by hand there.
  it("in a cluster, says to wait for KubeGlass to come back", async () => {
    server.stopped = true;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["cluster-info"], { isInCluster: true });
    render(<QueryClientProvider client={client}><Terminal sessionId="s1" namespace="shop" pod="web-1" /></QueryClientProvider>);
    await act(async () => {});
    const ws = socket(0);
    await act(async () => {
      ws.serverOpens();
      ws.serverCloses(1001, "server shutting down");
    });
    expect(written.text).toContain("KubeGlass stopped, and this shell with it.");
    expect(written.text).toContain("Wait for KubeGlass to come back, then press Enter to reconnect.");
    expect(written.text).not.toContain("Start kubeglass again");
  });

  it("says the session ended when KubeGlass still answers", async () => {
    const ws = await openTab();
    await act(async () => {
      ws.serverOpens();
      ws.serverCloses(1001, "server shutting down");
    });
    expect(written.text).toContain("Session ended.");
    expect(written.text).not.toContain("KubeGlass stopped");
  });
});

describe("Terminal refused", () => {
  // A local tab kept from before a restart without --local-shell: the handshake was refused with a 403, read as a dropped connection.
  // Its remedy is a restart with the flag, after which Enter brings the shell back; it waits for that, not a timer.
  it("says the shell on this computer is off, with Settings' reason, and opens it again on Enter", async () => {
    const ws = await openTab();
    act(() => ws.serverCloses(4403, "local_shell_refused: off"));
    expect(written.text).toContain("The shell on this computer is off.");
    expect(written.text).toContain("Start KubeGlass with --local-shell");
    expect(written.text).toContain("Press Enter to reconnect.");
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(FakeSocket.all).toHaveLength(1);
    act(() => written.onData("\r"));
    expect(FakeSocket.all).toHaveLength(2);
  });

  // The reason alone, after "is off": the tab read "The shell on this computer is off. Off, though the shell on this computer was asked for: …".
  it("says why the server kept the shell on this computer off, once", async () => {
    const ws = await openTab();
    act(() => ws.serverCloses(4403, "local_shell_refused: exposed"));
    expect(written.text).toContain("The shell on this computer is off.");
    expect(written.text).toContain("KubeGlass listens on an address other computers can reach");
    expect(written.text).not.toContain("Off, though");
  });

  // The refusal came before the upgrade, so the tab saw a dropped connection and said "Couldn't connect" after its retries.
  it("says why KubeGlass refused the shell on this computer, and doesn't try again", async () => {
    const ws = await openTab();
    act(() => ws.serverCloses(4403, "local_shell_refused: proxy"));
    expect(written.text).toContain("KubeGlass refused the shell on this computer.");
    expect(written.text).toContain("The request came through a proxy");
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(FakeSocket.all).toHaveLength(1);
  });

  beforeEach(() => { debug.fn = vi.fn(); });

  it("says why the cluster refused the shell over the terminal, and doesn't try again", async () => {
    const ws = await openDockTab("app");
    refuse(ws, { code: "pod_not_found", detail: 'pods "web-1" not found', container: "app" });
    expect(screen.getByRole("heading", { name: "web-1 doesn't exist any more" })).toBeInTheDocument();
    expect(screen.getByText('pods "web-1" not found')).toBeInTheDocument();
    // Not the guess from the message's words, nor the button for a failed exec.
    expect(written.text).not.toContain("Pod not found.");
    expect(screen.queryByText("The shell didn't open. Click to try again.")).not.toBeInTheDocument();
    expect(connectedLines()).toBe(0);
    expect(tabState()).toMatchObject({ connected: false, disconnected: true });
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("tries again when asked, in the same container", async () => {
    const ws = await openDockTab("app");
    refuse(ws, { code: "api_unreachable", detail: "dial tcp 10.0.0.1:6443: connect: connection refused" });
    expect(screen.getByRole("heading", { name: "The cluster didn't answer" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(FakeSocket.all).toHaveLength(2);
    expect(containerOf(socket(1))).toBe("app");
    expect(screen.queryByRole("heading", { name: "The cluster didn't answer" })).not.toBeInTheDocument();
  });

  it("opens the pod's default container instead of one the pod doesn't have", async () => {
    const ws = await openDockTab("debugger-1");
    refuse(ws, { code: "container_not_found", container: "debugger-1", detail: "container debugger-1 is not valid for pod web-1" });
    fireEvent.click(screen.getByRole("button", { name: "Open the default container" }));
    await act(async () => {});
    expect(FakeSocket.all).toHaveLength(2);
    expect(containerOf(socket(1))).toBeNull();
    expect(tabState()).toMatchObject({ container: undefined, label: "web-1" });
  });

  it("opens a new debug container's shell in place of one that exited", async () => {
    debug.fn.mockResolvedValue("debugger-2");
    const ws = await openDockTab("debugger-1");
    refuse(ws, { code: "container_not_running", container: "debugger-1", target: "app", detail: 'container not found ("debugger-1")' });
    fireEvent.click(screen.getByRole("button", { name: "New debug container" }));
    await act(async () => {});
    expect(debug.fn).toHaveBeenCalledWith("shop", "web-1", "app", expect.any(AbortSignal), "colima", expect.anything());
    expect(FakeSocket.all).toHaveLength(2);
    expect(containerOf(socket(1))).toBe("debugger-2");
    expect(tabState()).toMatchObject({ container: "debugger-2", label: "web-1/debugger-2" });
  });

  it("asks to sign in again when the session ended, and doesn't try again", async () => {
    const ws = await openDockTab("app");
    act(() => {
      ws.serverOpens();
      ws.serverCloses(4401, "sign in required");
    });
    expect(screen.getByRole("heading", { name: "Your session ended" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeInTheDocument();
    expect(written.text).not.toContain("Reconnecting");
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(FakeSocket.all).toHaveLength(1);
  });

  // The tab that signed out showed "You signed out in another tab" in its own shell until the page changed.
  it("says nothing more when the tab signs out itself, and that it signed out in another tab otherwise", async () => {
    const auth = await import("@/lib/auth");
    const ws = await openDockTab("app");
    vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {});
    try {
      auth.signOut();
      act(() => {
        ws.serverOpens();
        ws.serverCloses(4401, "signed_out");
      });
      expect(screen.queryByRole("heading", { name: "You signed out" })).toBeNull();
      expect(screen.queryByRole("heading", { name: "Your session ended" })).toBeNull();
    } finally {
      document.querySelector('form[action="/auth/logout"]')?.remove();
      auth.resetSignInRedirect();
    }
  });

  it("raises the cookie problem, and doesn't say the session ended, when the browser sent two session cookies", async () => {
    const { resetSignInRedirect, signInProblem } = await import("@/lib/auth");
    const ws = await openDockTab("app");
    act(() => {
      ws.serverOpens();
      ws.serverCloses(4401, "cookie_conflict");
    });
    expect(signInProblem()).toBe("cookie_conflict");
    expect(screen.queryByRole("heading", { name: "Your session ended" })).toBeNull();
    expect(written.text).not.toContain("Reconnecting");
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(FakeSocket.all).toHaveLength(1);
    resetSignInRedirect();
  });
});

describe("Terminal command history", () => {
  /** Keys as xterm sends them: onKey, then onData with the same data. */
  const keys = (...pressed: string[]) => act(() => {
    for (const key of pressed.flatMap((p) => (p.startsWith("\x1b") ? [p] : [...p]))) {
      written.onKey({ key });
      written.onData(key);
    }
  });

  it("keeps the commands the shell echoed, in memory only, and not a password typed at a prompt", async () => {
    const ws = await openTab();
    const shell = (text: string) => act(() => ws.serverSendsRaw(bytes(text)));
    act(() => ws.serverOpens());
    shell("/ # ");
    keys("psql -U admin");
    shell("psql -U admin");
    keys("\r");
    shell("\r\nPassword for user admin: ");
    // The prompt doesn't echo the password.
    keys("S3cr3t-pw\r");
    shell("\r\npsql: error: password authentication failed\r\n/ # ");
    // Up brings the last command back, and Enter runs it again: the screen's text, not what was typed.
    keys("\x1b[A");
    shell("psql -U admin");
    keys("\r");
    shell("\r\nPassword for user admin: ");

    expect(useTerminalStore.getState().commandHistory.s1).toEqual(["psql -U admin"]);
    await act(async () => { vi.advanceTimersByTime(1000); });
    for (const key of Object.keys(localStorage)) {
      expect(localStorage.getItem(key)).not.toContain("S3cr3t-pw");
      expect(localStorage.getItem(key)).not.toContain("psql -U admin");
    }
  });

  // xterm answers a cursor-position request through onData, with no key.
  it("takes no reply xterm sends to the shell for a key the user typed, nor the row's text", async () => {
    const ws = await openTab();
    const shell = (text: string) => act(() => ws.serverSendsRaw(bytes(text)));
    act(() => ws.serverOpens());
    // Output left text further along the row the prompt is drawn on.
    shell("\x1b[40G; PLANTED\r$ ");
    act(() => written.onData("\x1b[1;3R"));
    keys("ls");
    shell("ls");
    keys("\r");
    shell("\r\nfile\r\n$ ");
    expect(useTerminalStore.getState().commandHistory.s1).toEqual(["ls"]);
    // The shell still gets it.
    expect(ws.sent.join("")).toContain(JSON.stringify("\x1b[1;3R").slice(1, -1));
  });
});

describe("Terminal in the demo", () => {
  afterEach(() => { demo.on = false; });

  // Typing in the Shell tab ran the page's keys: e opened the YAML editor.
  it("takes the keyboard once its shell is up, as a real shell does", async () => {
    demo.on = true;
    focusOnConnect.add("s1");
    render(<Terminal sessionId="s1" namespace="shop" pod="web-1" />, { wrapper: Queries });
    await act(async () => {});
    expect(written.text).toContain("(demo mode)");
    expect(written.focused).toBeGreaterThan(0);
    expect(focusOnConnect.has("s1")).toBe(false);
  });

  it("leaves the keyboard where it is for a tab restored on load", async () => {
    demo.on = true;
    focusOnConnect.delete("s1");
    render(<Terminal sessionId="s1" namespace="shop" pod="web-1" />, { wrapper: Queries });
    await act(async () => {});
    expect(written.focused).toBe(0);
  });
});

describe("Terminal recordings", () => {
  // asciinema rec records keys only with --stdin; a password typed at a prompt was in every saved file.
  it("record the shell's output and its resizes, and not what is typed", async () => {
    const ws = await openTab();
    act(() => ws.serverOpens());
    const rec = useTerminalStore.getState().startRecording("s1", 80, 24);
    act(() => { for (const ch of "secret\r") written.onData(ch); });
    act(() => ws.serverSendsRaw(bytes("\r\nok\r\n")));
    act(() => written.onResize({ cols: 120, rows: 40 }));
    const entries = useTerminalStore.getState().recordings.find((r) => r.id === rec)!.entries;
    expect(entries.map((e) => e.type)).toEqual(["o", "r"]);
    expect(entries[1]!.data).toBe("120x40");
    expect(JSON.stringify(entries)).not.toContain("secret");
  });
});
