// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as Forwards from "@/hooks/operations/usePortForwards";
import { useAppStore } from "@/stores/appStore";

type Forward = Forwards.PortForward;

const state = vi.hoisted(() => ({
  forwards: [] as Forward[],
  ended: [] as (Forward & { endedAt: string })[],
  contexts: {},
  ends: {},
  available: true,
  whoami: { portForward: true, readOnly: false },
  readOnly: false,
  stop: vi.fn(),
  restart: vi.fn(),
  dismiss: vi.fn(),
}));
vi.mock("@/hooks/operations/usePortForwards", async (orig) => ({
  ...(await orig<typeof Forwards>()),
  usePortForwards: () => state.forwards,
  useEndedForwards: () => state.ended,
  useForwardContexts: () => state.contexts,
  useForwardEnds: () => state.ends,
  usePortForwardAvailable: () => state.available,
  stopPortForward: (...args: unknown[]) => { state.stop(...args); return Promise.resolve(); },
  restartPortForward: (...args: unknown[]) => { state.restart(...args); return Promise.resolve(undefined); },
  dismissEndedForward: (id: string) => state.dismiss(id),
}));
vi.mock("@/hooks/security/usePermissions", async (orig) => ({
  ...(await orig<object>()),
  useWhoAmI: () => ({ data: state.whoami }),
  useReadOnly: () => state.readOnly,
}));

import PortForwardsPage from "../PortForwardsPage";

const hour = 60 * 60 * 1000;
const forward = (id: string, localPort: number, extra: Partial<Forward> = {}): Forward => ({
  id, namespace: "shop", pod: "web-7d9f-abcde", localPort, remotePort: 8080,
  createdAt: new Date(Date.now() - 5 * 60_000).toISOString(), expiresAt: new Date(Date.now() + 11 * hour + 60_000).toISOString(), ...extra,
});

function renderPage(url = "/clusters?tab=forwards") {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[url]}><PortForwardsPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.forwards = [];
  state.ended = [];
  state.contexts = {};
  state.ends = {};
  state.available = true;
  state.whoami = { portForward: true, readOnly: false };
  state.readOnly = false;
  state.stop.mockReset();
  state.restart.mockReset();
  state.dismiss.mockReset();
  useAppStore.setState({ currentContext: "colima" });
});

describe("PortForwardsPage moves and ends", () => {
  it("says a Service forward went on through another pod, and when", () => {
    state.forwards = [forward("svc", 8080, { service: "web", servicePort: 80, pod: "web-new", moved: { from: "web-old", at: new Date(Date.now() - 12 * 60_000).toISOString() } })];
    renderPage();
    const row = screen.getAllByRole("row")[1]!;
    expect(row).toHaveTextContent("through pod web-new:8080");
    expect(within(row).getByText("moved to web-new 12m ago")).toHaveAttribute("title", "web-old went away, so the forward went on through web-new");
  });

  it("says while a Service forward looks for another pod", () => {
    state.forwards = [forward("svc", 8080, { service: "web", servicePort: 80, moving: true })];
    renderPage();
    expect(screen.getAllByRole("row")[1]).toHaveTextContent("Finding another pod");
  });

  it("gives the reason a forward ended in its Status column", () => {
    const endedAt = new Date(Date.now() - 5_000).toISOString();
    state.ended = [
      { ...forward("gone", 9090), endedAt },
      { ...forward("svc", 8080, { service: "web", servicePort: 80 }), endedAt },
      { ...forward("removed", 7070), endedAt },
    ];
    state.ends = {
      gone: { at: endedAt, reason: "pod_gone", pod: "web-7d9f-abcde", detail: "lost connection to pod" },
      svc: { at: endedAt, reason: "no_ready_pod", pod: "web-7d9f-abcde", detail: "Service web has no ready pod to forward to" },
      removed: { at: endedAt, reason: "cluster_removed", pod: "web-7d9f-abcde", detail: "staging" },
    };
    renderPage();
    expect(screen.getByText("Pod web-7d9f-abcde went away.")).toHaveAttribute("title", "lost connection to pod");
    expect(screen.getByText("No other pod of web was ready to take over.")).toBeInTheDocument();
    // Its context left the kubeconfig, so it no longer runs with those credentials.
    expect(screen.getByText("staging was removed from the kubeconfig.")).toBeInTheDocument();
  });
});

describe("PortForwardsPage", () => {
  it("lists each forward with its address, target, status and start time", () => {
    state.forwards = [forward("svc", 8080, { service: "web", servicePort: 80 })];
    state.contexts = { svc: "colima" };
    renderPage();
    const row = screen.getAllByRole("row")[1]!;
    const link = within(row).getByRole("link", { name: /localhost:8080/ });
    expect(link).toHaveAttribute("href", "http://localhost:8080");
    expect(link).toHaveAttribute("target", "_blank");
    expect(within(row).getByRole("link", { name: "Service web:80" })).toHaveAttribute("href", "/resources/services/shop/web");
    expect(row).toHaveTextContent("shop · colima · through pod web-7d9f-abcde:8080");
    expect(row).toHaveTextContent("Active");
    expect(row).toHaveTextContent("closes in 11h");
    expect(row).toHaveTextContent("5m");
    expect(within(row).getByRole("button", { name: "Copy http://localhost:8080" })).toBeInTheDocument();
  });

  it("stops and restarts a forward", async () => {
    const f = forward("pod", 9090);
    state.forwards = [f];
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Restart localhost:9090" }));
    expect(state.restart).toHaveBeenCalledWith(expect.anything(), f, true);
    // The row's buttons wait for the restart to finish.
    const stop = screen.getByRole("button", { name: "Stop localhost:9090" });
    await waitFor(() => expect(stop).toBeEnabled());
    fireEvent.click(stop);
    expect(state.stop).toHaveBeenCalledWith(expect.anything(), "pod");
  });

  it("offers to start an ended forward again, or to remove it", () => {
    const f = { ...forward("gone", 8081), endedAt: new Date(Date.now() - 2 * 60_000).toISOString() };
    state.ended = [f];
    renderPage();
    const row = screen.getAllByRole("row")[1]!;
    expect(row).toHaveTextContent("Ended");
    expect(row).toHaveTextContent("2m ago");
    expect(within(row).queryByRole("link", { name: /localhost/ })).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "Start again localhost:8081" }));
    expect(state.restart).toHaveBeenCalledWith(expect.anything(), f, false);
    fireEvent.click(within(row).getByRole("button", { name: "Remove localhost:8081" }));
    expect(state.dismiss).toHaveBeenCalledWith("gone");
  });

  it("can't restart a forward of another cluster, or in a read-only cluster", () => {
    state.forwards = [forward("other", 8082)];
    state.contexts = { other: "prod" };
    const { unmount } = renderPage();
    expect(screen.getByRole("button", { name: "Restart localhost:8082" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Stop localhost:8082" })).toBeEnabled();
    unmount();

    state.contexts = {};
    state.readOnly = true;
    renderPage();
    expect(screen.getByRole("button", { name: "Restart localhost:8082" })).toBeDisabled();
  });

  // The row said prod while the link opened the object of the cluster in view.
  it("links a forward's target on its own cluster", () => {
    state.forwards = [forward("other", 8082, { service: "web", servicePort: 80 })];
    state.contexts = { other: "prod" };
    renderPage();
    expect(screen.getByRole("link", { name: "Service web:80" })).toHaveAttribute("href", "/resources/services/shop/web?ctx=prod");
  });

  // Restart started such a forward on the cluster in view without a word.
  it("says where a forward whose cluster this browser doesn't know starts again", () => {
    state.forwards = [forward("elsewhere", 8083)];
    renderPage();
    const restart = screen.getByRole("button", { name: "Restart localhost:8083" });
    expect(restart).toBeEnabled();
    expect(restart).toHaveAttribute("title", "Starts on colima, the cluster in view. This browser doesn't know which cluster it was on.");
  });

  // The filter was the table's own: Back from a forward's target emptied it.
  it("keeps its filter in the address", () => {
    state.forwards = [forward("a", 8080), forward("b", 9090)];
    renderPage("/clusters?tab=forwards&q=9090");
    expect(screen.getByRole("searchbox")).toHaveValue("9090");
    expect(screen.queryByRole("button", { name: "Stop localhost:8080" })).toBeNull();
    expect(screen.getByRole("button", { name: "Stop localhost:9090" })).toBeInTheDocument();
  });

  it("stops every forward at once", () => {
    state.forwards = [forward("a", 8080), forward("b", 8081)];
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Stop all 2" }));
    expect(state.stop.mock.calls.map((c) => c[1])).toEqual(["a", "b"]);
  });

  it("explains how to start a forward when there is none", () => {
    renderPage();
    expect(screen.getByText("No port forwards")).toBeInTheDocument();
    expect(screen.getByText(/press Shift\+F/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open pods" })).toBeInTheDocument();
  });

  it("says why forwarding is off", () => {
    state.available = false;
    state.whoami = { portForward: false, readOnly: false };
    const { unmount } = renderPage();
    expect(screen.getByText("Port forwarding is off")).toBeInTheDocument();
    expect(screen.getByText(/only when KubeGlass runs on your computer/)).toBeInTheDocument();
    unmount();

    state.whoami = { portForward: false, readOnly: true };
    renderPage();
    expect(screen.getByText(/read-only mode/)).toBeInTheDocument();
  });
});
