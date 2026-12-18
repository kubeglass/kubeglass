// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";

vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), isDemoMode: () => false }));

import { useResourceWatch } from "../useResourceWatch";

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = 0;
  url: string;
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();
  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(type: string, payload: unknown) {
    this.onmessage?.({ data: JSON.stringify({ type, payload }) });
  }
}

function render(queryClient = new QueryClient()) {
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children);
  return renderHook(() => useResourceWatch({ resource: "pods", namespace: "", queryKey: ["pods", ""] }), { wrapper });
}

const watched = () => useAppStore.getState().activeWatchResources.has("pods/");

// The app-wide pods watch counted as live as soon as its socket opened,
// before any data. For a user who may read only some namespaces the server
// can't make the List, so pods refreshed every 5 minutes.
describe("useResourceWatch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", MockWebSocket);
    MockWebSocket.instances = [];
    useAppStore.setState({ backendHealthy: true, currentContext: "colima", contextConfirmed: true, impersonation: null, activeWatchResources: new Set(), watchConnectedCount: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("is live only once its snapshot has come", () => {
    const queryClient = new QueryClient();
    const { result, unmount } = render(queryClient);
    act(() => { vi.advanceTimersByTime(150); });
    const ws = MockWebSocket.instances[0]!;
    act(() => ws.open());
    expect(result.current.connected).toBe(false);
    expect(watched()).toBe(false);
    // The server failing to list sends errors, not objects.
    act(() => ws.receive("error", { error: "Watch failed: pods is forbidden" }));
    expect(watched()).toBe(false);

    act(() => ws.receive("resource_watch_snapshot", { items: [{ metadata: { name: "web-1", namespace: "shop" } }] }));
    expect(result.current.connected).toBe(true);
    expect(watched()).toBe(true);
    expect(useAppStore.getState().watchConnectedCount).toBe(1);
    expect(queryClient.getQueryData(["pods", ""])).toHaveLength(1);

    unmount();
    expect(watched()).toBe(false);
    expect(useAppStore.getState().watchConnectedCount).toBe(0);
  });

  // Opened during a switch, the socket named no cluster and was the
  // session's, which the switch was moving.
  it("connects once a switch has ended, on the cluster switched to", () => {
    useAppStore.setState({ currentContext: "mk", contextConfirmed: false, isSwitchingContext: true, switchingContextName: "mk" });
    render();
    act(() => { vi.advanceTimersByTime(150); });
    act(() => { useAppStore.setState({ contextConfirmed: true, isSwitchingContext: false, switchingContextName: "" }); });
    act(() => { vi.advanceTimersByTime(150); });
    const open = MockWebSocket.instances.filter((ws) => ws.close.mock.calls.length === 0);
    expect(open.map((ws) => new URL(ws.url).searchParams.get("ctx"))).toEqual(["mk"]);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it("doesn't connect again after the server refused it with 4403", () => {
    render();
    act(() => { vi.advanceTimersByTime(150); });
    const ws = MockWebSocket.instances[0]!;
    act(() => ws.open());
    act(() => ws.onclose?.({ code: 4403, reason: "forbidden: pods is forbidden" }));
    act(() => { vi.advanceTimersByTime(120_000); });
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(watched()).toBe(false);
  });

  it("does connect again after another close", () => {
    render();
    act(() => { vi.advanceTimersByTime(150); });
    act(() => MockWebSocket.instances[0]!.onclose?.({ code: 1006, reason: "" }));
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(MockWebSocket.instances).toHaveLength(2);
  });
});
