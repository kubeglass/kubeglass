// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A background tab gets no animation frames. A busy pod's lines still
 * reach the view (once a second), and what waits for it stays within what
 * the view keeps; before, every line piled up until the tab was shown.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";

vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), isDemoMode: () => false }));

import { useLogStream } from "../useLogStream";

const sockets: FakeSocket[] = [];

class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 0;
  constructor() {
    sockets.push(this);
  }
  close() {}
  send() {}
}

const sources = [{ pods: "web-1", container: "app", follow: true }];

function send(socket: FakeSocket, from: number, count: number) {
  const entries = Array.from({ length: count }, (_, i) => ({
    timestamp: new Date(Date.UTC(2026, 9, 7, 12, 0, 0, from + i)).toISOString(),
    line: `line ${from + i}`,
    podName: "web-1",
    containerName: "app",
  }));
  socket.onmessage?.({ data: JSON.stringify({ type: "log_history", payload: { entries } }) });
}

beforeEach(() => {
  sockets.length = 0;
  vi.stubGlobal("WebSocket", FakeSocket);
  // No frames come: a hidden tab.
  vi.stubGlobal("requestAnimationFrame", () => 0);
  Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
  useAppStore.setState({ currentContext: "dev", contextConfirmed: true, clusterMarks: {} } as never);
});
afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "hidden");
});

describe("useLogStream in a background tab", () => {
  it("shows new lines without animation frames and keeps at most maxLines", async () => {
    const { result } = renderHook(() => useLogStream({ namespace: "shop", sources, maxLines: 100 }));
    await waitFor(() => expect(sockets).toHaveLength(1));
    const socket = sockets[0]!;
    act(() => socket.onopen?.());
    act(() => {
      for (let i = 0; i < 10; i++) send(socket, i * 50, 50);
    });
    await waitFor(() => expect(result.current.logs.length).toBe(100), { timeout: 3000 });
    expect(result.current.logs.at(-1)?.message).toBe("line 499");
    // Those that went before the view had them count too, so a viewer can say 400 went.
    expect(result.current.received).toBe(500);
  });
});
