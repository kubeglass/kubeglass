// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** A pod's Shell tab: which container its shell opens in. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { detailKeyOf } from "@/components/detail/detailKeys";
import { markNoShell } from "@/lib/terminal/no-shell";
import { useAppStore } from "@/stores/appStore";
import { focusOnConnect, shellTabs, terminalConnections, terminalInstances, useTerminalStore } from "@/stores/terminalStore";

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
const recorder = vi.hoisted(() => ({ download: vi.fn() }));
vi.mock("../SessionRecorder", async (orig) => ({ ...(await orig<object>()), downloadRecording: recorder.download }));
vi.mock("../Terminal", () => ({ Terminal: ({ container }: { container?: string }) => <div data-testid="shell" className="xterm"><textarea aria-label="shell input" />{container}</div> }));

import { InlinePodTerminal } from "../InlinePodTerminal";

function pod(annotation: string | undefined, ...names: string[]) {
  return {
    data: {
      metadata: { name: "web-1", namespace: "shop", annotations: annotation ? { "kubectl.kubernetes.io/default-container": annotation } : {} },
      spec: { containers: names.map((name) => ({ name })) },
      status: { containerStatuses: names.map((name) => ({ name, ready: true, state: { running: {} } })) },
    },
  };
}

function show(containerName?: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <InlinePodTerminal namespace="shop" podName="web-1" containerName={containerName} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const shells = () => useTerminalStore.getState().sessions.map((s) => s.container);

beforeEach(() => {
  api.get = vi.fn();
  useTerminalStore.setState({ sessions: [], activeSessionId: null, isPanelOpen: false });
});
afterEach(() => useTerminalStore.setState({ sessions: [], activeSessionId: null, isPanelOpen: false }));

describe("InlinePodTerminal", () => {
  it("opens in the running debug container of a container this tab found has no shell", async () => {
    const withDebugger = pod(undefined, "server");
    Object.assign(withDebugger.data.spec, { ephemeralContainers: [{ name: "debugger-1", image: "busybox:latest", targetContainerName: "server" }] });
    Object.assign(withDebugger.data.status, { ephemeralContainerStatuses: [{ name: "debugger-1", state: { running: {} } }] });
    api.get.mockResolvedValue(withDebugger);
    useAppStore.setState({ currentContext: "lab" });
    markNoShell("lab", "shop", "web-1", "server");
    show();
    expect(await screen.findByTestId("shell")).toHaveTextContent("debugger-1");
    expect(shells()).toEqual(["debugger-1"]);
  });

  it("opens a distroless container's shell in its running debug container", async () => {
    const distroless = pod(undefined, "app");
    distroless.data.spec.containers[0] = { name: "app", image: "gcr.io/distroless/static-debian12:nonroot" } as { name: string };
    Object.assign(distroless.data.spec, { ephemeralContainers: [{ name: "debugger-2", targetContainerName: "app" }] });
    Object.assign(distroless.data.status, { ephemeralContainerStatuses: [{ name: "debugger-2", state: { running: {} } }] });
    api.get.mockResolvedValue(distroless);
    show();
    expect(await screen.findByTestId("shell")).toHaveTextContent("debugger-2");
  });

  it("opens in the container the default-container annotation names, and says which", async () => {
    api.get.mockResolvedValue(pod("nginx", "sidecar", "nginx"));
    show();
    expect(await screen.findByTestId("shell")).toHaveTextContent("nginx");
    expect(shells()).toEqual(["nginx"]);
    expect(screen.getByRole("button", { name: "Container: nginx" })).toHaveAttribute("aria-haspopup", "menu");
    // The panel stays shut: this shell is the page's.
    expect(useTerminalStore.getState().isPanelOpen).toBe(false);
  });

  it("with several containers and no default, asks which before a shell opens", async () => {
    api.get.mockResolvedValue(pod(undefined, "app", "helper"));
    show();
    expect(await screen.findByText("Which container?")).toBeInTheDocument();
    expect(shells()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: /helper/ }));
    expect(shells()).toEqual(["helper"]);
    expect(screen.queryByText("Which container?")).toBeNull();
    expect(screen.getByRole("button", { name: "Container: helper" })).toBeInTheDocument();
  });

  // `s` showed the chooser with the focus left on the page: 56 Tabs to a container, and typed keys ran the page's.
  it("puts the focus on the first container, and the arrow keys, Home and End move it", async () => {
    api.get.mockResolvedValue(pod(undefined, "main", "helper", "proxy"));
    show();
    await screen.findByText("Which container?");
    const button = (name: string) => screen.getByRole("button", { name: new RegExp(name) });
    await waitFor(() => expect(button("main")).toHaveFocus());
    const key = (k: string) => fireEvent.keyDown(document.activeElement!, { key: k });
    key("ArrowDown");
    expect(button("helper")).toHaveFocus();
    key("End");
    expect(button("proxy")).toHaveFocus();
    key("ArrowDown");
    expect(button("main")).toHaveFocus();
    key("ArrowUp");
    expect(button("proxy")).toHaveFocus();
    key("Home");
    expect(button("main")).toHaveFocus();
    // One Tab stop for the list, on the focused container.
    expect(["main", "helper", "proxy"].map((n) => button(n).tabIndex)).toEqual([0, -1, -1]);
    // The page's single keys leave the chooser alone.
    expect(detailKeyOf(new KeyboardEvent("keydown", { key: "l", bubbles: true }))).toBeUndefined();
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    fireEvent.click(document.activeElement!);
    expect(shells()).toEqual(["main"]);
  });

  it("goes to another container's shell from the Container menu, and opens another in the same one", async () => {
    api.get.mockResolvedValue(pod("app", "app", "helper"));
    show();
    await screen.findByTestId("shell");
    fireEvent.click(screen.getByRole("button", { name: "Container: app" }));
    const menu = screen.getByRole("menu", { name: "Containers" });
    expect(within(menu).getByRole("menuitemradio", { name: /app/ })).toHaveAttribute("aria-checked", "true");
    expect(within(menu).getByRole("menuitemradio", { name: /app/ })).toHaveTextContent("default");
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: /helper/ }));
    expect(shells()).toEqual(["app", "helper"]);
    // Back to app: its open shell, not a new one.
    fireEvent.click(screen.getByRole("button", { name: "Container: helper" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "Containers" })).getByRole("menuitemradio", { name: /app/ }));
    expect(shells()).toEqual(["app", "helper"]);
    fireEvent.click(screen.getByRole("button", { name: "Another shell in app" }));
    expect(shells()).toEqual(["app", "helper", "app"]);
  });

  it("a container the address names comes first", async () => {
    api.get.mockResolvedValue(pod("app", "app", "helper"));
    show("helper");
    expect(await screen.findByTestId("shell")).toHaveTextContent("helper");
  });

  it("keeps ⌘K and ⌘F for the page while the focus is elsewhere", async () => {
    api.get.mockResolvedValue(pod(undefined, "app"));
    show();
    await screen.findByTestId("shell");
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    expect(fireEvent.keyDown(outside, { key: "k", metaKey: true, ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(outside, { key: "f", metaKey: true, ctrlKey: true })).toBe(true);
    outside.remove();
  });

  it("off a Mac leaves the shell Ctrl+K and Ctrl+F (kill the line, forward a character)", async () => {
    api.get.mockResolvedValue(pod(undefined, "app"));
    show();
    const input = within(await screen.findByTestId("shell")).getByLabelText("shell input");
    expect(fireEvent.keyDown(input, { key: "k", ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "f", ctrlKey: true })).toBe(true);
    // On the tab's toolbar Ctrl+K still clears the shell.
    expect(fireEvent.keyDown(screen.getByRole("toolbar"), { key: "k", ctrlKey: true })).toBe(false);
  });
});

describe("InlinePodTerminal and the keyboard", () => {
  it("gives a shell it opens the keyboard when it connects", async () => {
    api.get.mockResolvedValue(pod(undefined, "app"));
    show();
    await screen.findByTestId("shell");
    const id = useTerminalStore.getState().sessions[0]!.id;
    expect(focusOnConnect.has(id)).toBe(true);
  });

  it("keeps the page's single keys off while the focus is anywhere in the tab", async () => {
    api.get.mockResolvedValue(pod(undefined, "app"));
    show();
    await screen.findByTestId("shell");
    const button = screen.getAllByRole("button")[0]!;
    button.focus();
    expect(document.activeElement).toBe(button);
    expect(detailKeyOf(new KeyboardEvent("keydown", { key: "e", bubbles: true }))).toBeUndefined();
    button.blur();
    expect(detailKeyOf(new KeyboardEvent("keydown", { key: "e", bubbles: true }))).toBe("e");
  });

  it("opens an ended shell again, or gives a live one the keyboard, when the page asks for a shell", async () => {
    api.get.mockResolvedValue(pod(undefined, "app"));
    show();
    await screen.findByTestId("shell");
    const id = useTerminalStore.getState().sessions[0]!.id;
    const reconnect = vi.fn();
    const focus = vi.fn();
    terminalConnections[id] = { disconnect: vi.fn(), reconnect };
    terminalInstances[id] = { focus } as unknown as (typeof terminalInstances)[string];
    useTerminalStore.getState().updateSession(id, { connected: true, disconnected: false });
    shellTabs["shop/web-1"]!();
    expect(focus).toHaveBeenCalled();
    expect(reconnect).not.toHaveBeenCalled();
    useTerminalStore.getState().updateSession(id, { connected: false, disconnected: true });
    shellTabs["shop/web-1"]!();
    expect(reconnect).toHaveBeenCalled();
    delete terminalConnections[id];
    delete terminalInstances[id];
  });

  // The Shell tab could start and stop a recording, and nothing could save it.
  it("records at the shell's size, and offers the recording to download once it stops", async () => {
    api.get.mockResolvedValue(pod("app", "app"));
    show();
    await screen.findByTestId("shell");
    const id = useTerminalStore.getState().sessions[0]!.id;
    terminalInstances[id] = { cols: 132, rows: 40 } as never;
    const more = screen.getByRole("button", { name: "More terminal actions" });
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: "Start recording" }));
    expect(useTerminalStore.getState().recordings.at(-1)).toMatchObject({ sessionId: id, width: 132, height: 40 });
    fireEvent.click(more);
    expect(screen.queryByRole("menuitem", { name: /Download recording/ })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Stop recording" }));
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: "Download recording (.cast)" }));
    expect(recorder.download).toHaveBeenCalledWith(expect.objectContaining({ sessionId: id, width: 132 }), "cast");
    delete terminalInstances[id];
  });
});
