// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Tests for the useResourceWatch hook - real-time Kubernetes resource watching.
 *
 * Exercises WebSocket connection lifecycle, message handling (ADDED / MODIFIED /
 * DELETED), reconnection with exponential backoff, cleanup on unmount,
 * resource type changes, error handling, and interaction with the global
 * app store (watch-connected count / resource registration).
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup as rtlCleanup, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";

import type { useResourceWatch as UseResourceWatchFn } from "../resources/useResourceWatch";

// Mock WebSocket

type WsHandler = ((ev: { data: string }) => void) | null;

interface MockWebSocketInstance {
  url: string;
  readyState: number;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: WsHandler;
  onerror: ((ev: unknown) => void) | null;
  close: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
}

/** Collected MockWebSocket instances created during a test. */
let wsInstances: MockWebSocketInstance[] = [];

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  url: string;
  readyState = MockWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: WsHandler = null;
  onerror: ((ev: unknown) => void) | null = null;

  close = vi.fn(() => {
    this.readyState = MockWebSocket.CLOSED;
  });
  send = vi.fn();

  constructor(url: string) {
    this.url = url;
    wsInstances.push(this);
  }
}

// Patch global constants used by readyState checks inside the hook.
Object.assign(MockWebSocket, {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
});

// Module-level setup

vi.stubGlobal("WebSocket", MockWebSocket);

// Suppress DEV console.warn from onerror handler.
vi.stubGlobal("import_meta_env_DEV", false);

// The hook reads `import.meta.env.DEV` inside onerror - silence it.
vi.spyOn(console, "warn").mockImplementation(() => {});

// Helpers

function resetStore() {
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState(), true);
  // Tests assume the backend is reachable so reconnection logic is active.
  useAppStore.setState({ backendHealthy: true });
}

/** Creates a fresh QueryClient + wrapper for renderHook. */
function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const Wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);

  return { queryClient, Wrapper };
}

/** Builds a WsMessage envelope the way the backend sends watch events. */
function watchMessage(
  eventType: "ADDED" | "MODIFIED" | "DELETED",
  name: string,
  namespace: string,
  resource: string,
  obj: Record<string, unknown> = {},
) {
  return JSON.stringify({
    type: "resource_watch",
    sessionID: "test-session",
    channel: "watch",
    payload: JSON.stringify({
      eventType,
      resource,
      group: "",
      version: "v1",
      namespace,
      name,
      resourceVersion: "1234",
      object: { metadata: { name, namespace }, ...obj },
    }),
    timestamp: new Date().toISOString(),
  });
}

/** Returns the latest MockWebSocket instance (or undefined). */
function latestWs(): MockWebSocketInstance | undefined {
  return wsInstances[wsInstances.length - 1];
}

/** Simulate the server accepting the WebSocket connection. */
function openSocketOnly() {
  const ws = latestWs()!;
  ws.readyState = MockWebSocket.OPEN;
  ws.onopen?.();
}

/**
 * Simulate the server accepting the WebSocket connection and the watch
 * starting: a watch counts as live once that is said (a snapshot, or a
 * resume, which leaves the cache as it is).
 */
function openLatestWs() {
  openSocketOnly();
  latestWs()!.onmessage?.({ data: JSON.stringify({ type: "resource_watch_resumed", sessionID: "test-session", channel: "watch", payload: {}, timestamp: new Date().toISOString() }) });
}

/** Simulate the server closing the WebSocket connection. */
function closeLatestWs() {
  const ws = latestWs()!;
  ws.readyState = MockWebSocket.CLOSED;
  ws.onclose?.();
}

/** Fire an error event on the latest WebSocket. */
function errorLatestWs() {
  const ws = latestWs()!;
  ws.onerror?.({ type: "error" });
}

// Lifecycle

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  wsInstances = [];
  resetStore();
});

afterEach(() => {
  rtlCleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// We dynamically import the hook after mocks are in place so the module
// evaluates with our MockWebSocket on globalThis.
// Using a lazily initialized variable so all tests share the same module.
let useResourceWatch: typeof UseResourceWatchFn;

beforeEach(async () => {
  const mod = await import("../resources/useResourceWatch");
  useResourceWatch = mod.useResourceWatch;
});

// Basic connection

describe("basic connection", () => {
  it("creates a WebSocket to /ws/watch with correct query params", async () => {
    const { Wrapper } = createWrapper();

    renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          namespace: "default",
          queryKey: ["pods", "default"],
        }),
      { wrapper: Wrapper },
    );

    // The hook sets a 100ms connect delay before opening.
    await act(async () => {
      vi.advanceTimersByTime(150);
    });

    const ws = latestWs();
    expect(ws).toBeDefined();
    expect(ws!.url).toContain("/ws/watch");
    expect(ws!.url).toContain("resource=pods");
    expect(ws!.url).toContain("namespace=default");
  });

  it("sets connected=true once the watch has started, not when the socket opens", async () => {
    const { Wrapper } = createWrapper();

    const { result } = renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          namespace: "default",
          queryKey: ["pods", "default"],
        }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });

    expect(result.current.connected).toBe(false);

    await act(async () => {
      openSocketOnly();
    });
    expect(result.current.connected).toBe(false);
    expect(useAppStore.getState().activeWatchResources.has("pods/default")).toBe(false);

    await act(async () => {
      openLatestWs();
    });

    expect(result.current.connected).toBe(true);
    expect(result.current.reconnecting).toBe(false);
  });

  it("does not connect when enabled=false", async () => {
    const { Wrapper } = createWrapper();

    renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          queryKey: ["pods"],
          enabled: false,
        }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    expect(wsInstances).toHaveLength(0);
  });

  it("includes group and non-default version in query params", async () => {
    const { Wrapper } = createWrapper();

    renderHook(
      () =>
        useResourceWatch({
          resource: "deployments",
          namespace: "kube-system",
          queryKey: ["deployments", "kube-system"],
          group: "apps",
          version: "v1beta1",
        }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });

    const ws = latestWs();
    expect(ws!.url).toContain("group=apps");
    expect(ws!.url).toContain("version=v1beta1");
  });

  it("omits version param when version is default v1", async () => {
    const { Wrapper } = createWrapper();

    renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          queryKey: ["pods"],
        }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });

    const ws = latestWs();
    expect(ws!.url).not.toContain("version=");
  });

  it("increments global watch-connected count on open", async () => {
    const { Wrapper } = createWrapper();

    renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          namespace: "default",
          queryKey: ["pods", "default"],
        }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    expect(useAppStore.getState().watchConnectedCount).toBe(1);
  });

  it("registers the watch resource key on open", async () => {
    const { Wrapper } = createWrapper();

    renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          namespace: "default",
          queryKey: ["pods", "default"],
        }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    expect(useAppStore.getState().activeWatchResources.has("pods/default")).toBe(true);
  });
});

// Message handling - ADDED / MODIFIED / DELETED

describe("message handling", () => {
  it("handles ADDED event by appending to cache", async () => {
    const { Wrapper, queryClient } = createWrapper();
    const key = ["pods", "default"];
    // Seed the cache with an existing pod list.
    queryClient.setQueryData(key, [
      { metadata: { name: "existing", namespace: "default" } },
    ]);

    const { result } = renderHook(
      () => useResourceWatch({ resource: "pods", namespace: "default", queryKey: key }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    // Simulate an ADDED watch event.
    await act(async () => {
      latestWs()!.onmessage?.({ data: watchMessage("ADDED", "new-pod", "default", "pods") });
    });

    const cached = queryClient.getQueryData<Array<{ metadata?: { name?: string } }>>(key);
    expect(cached).toHaveLength(2);
    expect(cached!.some((r) => r.metadata?.name === "new-pod")).toBe(true);
    expect(result.current.eventsReceived).toBe(1);
  });

  it("does not duplicate items on ADDED if already present", async () => {
    const { Wrapper, queryClient } = createWrapper();
    const key = ["pods", "default"];
    queryClient.setQueryData(key, [
      { metadata: { name: "nginx", namespace: "default" } },
    ]);

    renderHook(
      () => useResourceWatch({ resource: "pods", namespace: "default", queryKey: key }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });
    await act(async () => {
      latestWs()!.onmessage?.({ data: watchMessage("ADDED", "nginx", "default", "pods") });
    });

    const cached = queryClient.getQueryData<unknown[]>(key);
    expect(cached).toHaveLength(1);
  });

  it("handles MODIFIED event by updating the matching item", async () => {
    const { Wrapper, queryClient } = createWrapper();
    const key = ["pods", "default"];
    queryClient.setQueryData(key, [
      { metadata: { name: "nginx", namespace: "default" }, spec: { replicas: 1 } },
    ]);

    renderHook(
      () => useResourceWatch({ resource: "pods", namespace: "default", queryKey: key }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });
    await act(async () => {
      latestWs()!.onmessage?.({
        data: watchMessage("MODIFIED", "nginx", "default", "pods", { spec: { replicas: 3 } }),
      });
    });

    const cached = queryClient.getQueryData<Array<{ spec?: { replicas?: number } }>>(key);
    expect(cached).toHaveLength(1);
    expect(cached![0]!.spec?.replicas).toBe(3);
  });

  it("handles DELETED event by removing the matching item", async () => {
    const { Wrapper, queryClient } = createWrapper();
    const key = ["pods", "default"];
    queryClient.setQueryData(key, [
      { metadata: { name: "nginx", namespace: "default" } },
      { metadata: { name: "redis", namespace: "default" } },
    ]);

    renderHook(
      () => useResourceWatch({ resource: "pods", namespace: "default", queryKey: key }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });
    await act(async () => {
      latestWs()!.onmessage?.({ data: watchMessage("DELETED", "nginx", "default", "pods") });
    });

    const cached = queryClient.getQueryData<Array<{ metadata?: { name?: string } }>>(key);
    expect(cached).toHaveLength(1);
    expect(cached![0]!.metadata?.name).toBe("redis");
  });

  it("ignores non-resource_watch message types", async () => {
    const { Wrapper, queryClient } = createWrapper();
    const key = ["pods", "default"];
    queryClient.setQueryData(key, [
      { metadata: { name: "nginx", namespace: "default" } },
    ]);

    const { result } = renderHook(
      () => useResourceWatch({ resource: "pods", namespace: "default", queryKey: key }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });
    await act(async () => {
      latestWs()!.onmessage?.({
        data: JSON.stringify({ type: "ping", sessionID: "", channel: "", payload: "", timestamp: "" }),
      });
    });

    expect(result.current.eventsReceived).toBe(0);
    const cached = queryClient.getQueryData<unknown[]>(key);
    expect(cached).toHaveLength(1);
  });

  it("gracefully ignores malformed JSON messages", async () => {
    const { Wrapper } = createWrapper();

    const { result } = renderHook(
      () => useResourceWatch({ resource: "pods", queryKey: ["pods"] }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    // Should not throw.
    await act(async () => {
      latestWs()!.onmessage?.({ data: "NOT VALID JSON {{{" });
    });

    expect(result.current.eventsReceived).toBe(0);
  });

  it("handles payload as pre-parsed object (not string)", async () => {
    const { Wrapper, queryClient } = createWrapper();
    const key = ["pods", "default"];
    queryClient.setQueryData(key, []);

    const { result } = renderHook(
      () => useResourceWatch({ resource: "pods", namespace: "default", queryKey: key }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    // Send message with payload as object (not JSON-encoded string).
    const msg = {
      type: "resource_watch",
      sessionID: "s",
      channel: "watch",
      payload: {
        eventType: "ADDED" as const,
        resource: "pods",
        group: "",
        version: "v1",
        namespace: "default",
        name: "inline-pod",
        resourceVersion: "99",
        object: { metadata: { name: "inline-pod", namespace: "default" } },
      },
      timestamp: new Date().toISOString(),
    };

    await act(async () => {
      latestWs()!.onmessage?.({ data: JSON.stringify(msg) });
    });

    expect(result.current.eventsReceived).toBe(1);
    const cached = queryClient.getQueryData<Array<{ metadata?: { name?: string } }>>(key);
    expect(cached).toHaveLength(1);
    expect(cached![0]!.metadata?.name).toBe("inline-pod");
  });

  it("leaves cache unchanged if cache is empty / undefined", async () => {
    const { Wrapper, queryClient } = createWrapper();
    const key = ["pods", "default"];
    // Do NOT seed the cache - it will be undefined.

    renderHook(
      () => useResourceWatch({ resource: "pods", namespace: "default", queryKey: key }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });
    await act(async () => {
      latestWs()!.onmessage?.({ data: watchMessage("ADDED", "pod-x", "default", "pods") });
    });

    // Cache was undefined - the updater returns undefined (no-op).
    const cached = queryClient.getQueryData(key);
    expect(cached).toBeUndefined();
  });
});

// Reconnection

describe("reconnection", () => {
  it("sets reconnecting=true and schedules reconnect on close", async () => {
    const { Wrapper } = createWrapper();

    const { result } = renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          namespace: "default",
          queryKey: ["pods", "default"],
        }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    expect(result.current.connected).toBe(true);

    // Simulate server closing the connection.
    await act(async () => {
      closeLatestWs();
    });

    expect(result.current.connected).toBe(false);
    expect(result.current.reconnecting).toBe(true);

    // After reconnect delay, a new WebSocket should be created.
    const countBefore = wsInstances.length;
    await act(async () => {
      vi.advanceTimersByTime(35_000); // past max backoff
    });

    expect(wsInstances.length).toBeGreaterThan(countBefore);
  });

  it("stops reconnecting after maxReconnectAttempts", async () => {
    const maxAttempts = 2;
    const { Wrapper } = createWrapper();

    const { result } = renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          queryKey: ["pods"],
          maxReconnectAttempts: maxAttempts,
        }),
      { wrapper: Wrapper },
    );

    // Initial connect.
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    // First close triggers reconnect cycle. From here, simulate repeated
    // connection failures: each reconnected WS immediately closes without
    // ever reaching onopen, so the reconnect counter keeps incrementing.
    await act(async () => {
      closeLatestWs();
    });

    for (let i = 0; i < maxAttempts; i++) {
      // Advance past the backoff timer so the reconnect fires.
      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });
      // The new WS was created - close it immediately (simulating failure).
      if (latestWs()?.readyState === MockWebSocket.CONNECTING) {
        await act(async () => {
          closeLatestWs();
        });
      }
    }

    // After exhausting attempts, exhaust all timers.
    const countAfterExhaustion = wsInstances.length;
    await act(async () => {
      vi.advanceTimersByTime(120_000);
    });

    expect(result.current.reconnecting).toBe(false);
    // No new instances beyond whatever was already created.
    expect(wsInstances.length).toBe(countAfterExhaustion);
  });

  it("resets reconnect counter after a successful reconnection", async () => {
    const { Wrapper } = createWrapper();

    const { result } = renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          queryKey: ["pods"],
          maxReconnectAttempts: 10,
        }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    // First disconnect.
    await act(async () => {
      closeLatestWs();
    });
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });

    // Reconnect succeeds.
    await act(async () => {
      openLatestWs();
    });

    expect(result.current.connected).toBe(true);

    // Second disconnect - should still be able to reconnect (counter was reset).
    await act(async () => {
      closeLatestWs();
    });

    expect(result.current.reconnecting).toBe(true);
  });
});

// Cleanup on unmount

describe("cleanup on unmount", () => {
  it("closes the WebSocket when the component unmounts", async () => {
    const { Wrapper } = createWrapper();

    const { unmount } = renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          namespace: "default",
          queryKey: ["pods", "default"],
        }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    const ws = latestWs()!;
    expect(ws.close).not.toHaveBeenCalled();

    unmount();

    expect(ws.close).toHaveBeenCalled();
  });

  it("decrements global watch-connected count on unmount", async () => {
    const { Wrapper } = createWrapper();

    const { unmount } = renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          namespace: "default",
          queryKey: ["pods", "default"],
        }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    expect(useAppStore.getState().watchConnectedCount).toBe(1);

    unmount();

    expect(useAppStore.getState().watchConnectedCount).toBe(0);
  });

  it("cancels pending reconnect timers on unmount", async () => {
    const { Wrapper } = createWrapper();

    const { unmount } = renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          queryKey: ["pods"],
        }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    // Trigger a close so a reconnect timer is scheduled.
    await act(async () => {
      closeLatestWs();
    });

    const countBeforeUnmount = wsInstances.length;
    unmount();

    // Advancing time should NOT create new WebSocket instances.
    await act(async () => {
      vi.advanceTimersByTime(120_000);
    });

    expect(wsInstances.length).toBe(countBeforeUnmount);
  });

  it("does not connect if unmounted during the 100ms delay", async () => {
    const { Wrapper } = createWrapper();

    const { unmount } = renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          queryKey: ["pods"],
        }),
      { wrapper: Wrapper },
    );

    // Unmount before the 100ms connect delay fires.
    unmount();

    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    // No WebSocket should have been created.
    expect(wsInstances).toHaveLength(0);
  });
});

// Resource type changes

describe("resource type changes", () => {
  it("closes old WebSocket and opens a new one when resource changes", async () => {
    const { Wrapper } = createWrapper();

    const { rerender } = renderHook(
      ({ resource }: { resource: string }) =>
        useResourceWatch({
          resource,
          namespace: "default",
          queryKey: [resource, "default"],
        }),
      { wrapper: Wrapper, initialProps: { resource: "pods" } },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    const firstWs = latestWs()!;
    expect(firstWs.url).toContain("resource=pods");

    // Change the resource type.
    rerender({ resource: "deployments" });

    // The old WebSocket should be closed.
    expect(firstWs.close).toHaveBeenCalled();

    // After the connect delay, a new WebSocket targeting deployments should open.
    await act(async () => {
      vi.advanceTimersByTime(150);
    });

    const secondWs = latestWs()!;
    expect(secondWs).not.toBe(firstWs);
    expect(secondWs.url).toContain("resource=deployments");
  });

  it("closes old WebSocket and opens new one when namespace changes", async () => {
    const { Wrapper } = createWrapper();

    const { rerender } = renderHook(
      ({ ns }: { ns: string }) =>
        useResourceWatch({
          resource: "pods",
          namespace: ns,
          queryKey: ["pods", ns],
        }),
      { wrapper: Wrapper, initialProps: { ns: "default" } },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    const firstWs = latestWs()!;

    rerender({ ns: "kube-system" });
    expect(firstWs.close).toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(150);
    });

    expect(latestWs()!.url).toContain("namespace=kube-system");
  });

  it("unregisters the old watch resource from app store on change", async () => {
    const { Wrapper } = createWrapper();

    const { rerender } = renderHook(
      ({ resource }: { resource: string }) =>
        useResourceWatch({
          resource,
          namespace: "default",
          queryKey: [resource, "default"],
        }),
      { wrapper: Wrapper, initialProps: { resource: "pods" } },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    expect(useAppStore.getState().activeWatchResources.has("pods/default")).toBe(true);

    rerender({ resource: "services" });

    // Old key should have been unregistered during cleanup.
    expect(useAppStore.getState().activeWatchResources.has("pods/default")).toBe(false);
  });
});

// Error handling

describe("error handling", () => {
  it("does not crash when onerror fires", async () => {
    const { Wrapper } = createWrapper();

    const { result } = renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          queryKey: ["pods"],
        }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    // Should not throw.
    await act(async () => {
      errorLatestWs();
    });

    // The hook is still alive and should trigger reconnect after onclose.
    await act(async () => {
      closeLatestWs();
    });

    expect(result.current.connected).toBe(false);
    expect(result.current.reconnecting).toBe(true);
  });

  it("onerror followed by onclose triggers reconnection", async () => {
    const { Wrapper } = createWrapper();

    renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          queryKey: ["pods"],
        }),
      { wrapper: Wrapper },
    );

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      openLatestWs();
    });

    const countBefore = wsInstances.length;

    await act(async () => {
      errorLatestWs();
      closeLatestWs();
    });

    await act(async () => {
      vi.advanceTimersByTime(35_000);
    });

    expect(wsInstances.length).toBeGreaterThan(countBefore);
  });
});

// useWatchStatus convenience hook

describe("useWatchStatus", () => {
  it("reads global watch connection count", async () => {
    const mod = await import("../resources/useResourceWatch");
    const { Wrapper } = createWrapper();

    const { result } = renderHook(() => mod.useWatchStatus(), { wrapper: Wrapper });

    expect(result.current.anyConnected).toBe(false);
    expect(result.current.connectionCount).toBe(0);

    act(() => {
      useAppStore.getState().incrementWatchConnected();
    });

    expect(result.current.anyConnected).toBe(true);
    expect(result.current.connectionCount).toBe(1);
  });
});

// Event buffer cap (memory optimization)

describe("event buffer cap", () => {
  it("does not crash when many events arrive before cache is populated", async () => {
    const { Wrapper } = createWrapper();

    renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          namespace: "default",
          queryKey: ["pods-buffer-test", "default"],
        }),
      { wrapper: Wrapper },
    );

    // Wait for WS connection.
    await vi.advanceTimersByTimeAsync(100);
    const ws = latestWs()!;
    expect(ws).toBeDefined();
    openLatestWs();

    // Fire 600 events (exceeds the 500 cap) before the query cache resolves.
    act(() => {
      for (let i = 0; i < 600; i++) {
        ws.onmessage?.({
          data: watchMessage("ADDED", `pod-${i}`, "default", "pods"),
        });
      }
    });

    // The hook should not throw - the buffer trims older events internally.
    // We can't directly inspect the ref, but the hook remaining mounted
    // without error is the assertion.
    await vi.advanceTimersByTimeAsync(200);
  });

  it("buffer timeout fires without error after 5 seconds", async () => {
    const { Wrapper } = createWrapper();

    renderHook(
      () =>
        useResourceWatch({
          resource: "pods",
          namespace: "timeout-ns",
          queryKey: ["pods-timeout-test"],
        }),
      { wrapper: Wrapper },
    );

    await vi.advanceTimersByTimeAsync(100);
    openLatestWs();

    // Send a few events to activate the buffer.
    act(() => {
      const ws = latestWs()!;
      ws.onmessage?.({ data: watchMessage("ADDED", "pod-x", "timeout-ns", "pods") });
    });

    // Advance past the 5-second buffer timeout - should not throw.
    await vi.advanceTimersByTimeAsync(6_000);
  });
});
