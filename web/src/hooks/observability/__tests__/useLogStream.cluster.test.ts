// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** A log stream reads the cluster it is given (a dock tab's own) instead of the one the app shows. */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";

vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), isDemoMode: () => false }));

import { useLogStream } from "../useLogStream";

const opened: string[] = [];

class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 0;
  constructor(url: string) {
    opened.push(url);
  }
  close() {}
  send() {}
}

const sources = [{ pods: "web-1", container: "app", follow: true }];

beforeEach(() => {
  opened.length = 0;
  vi.stubGlobal("WebSocket", FakeSocket);
  useAppStore.setState({ currentContext: "dev", contextConfirmed: true, clusterMarks: {} } as never);
});
afterEach(() => vi.unstubAllGlobals());

describe("useLogStream", () => {
  it("names another cluster on the socket, so the logs come from there", async () => {
    renderHook(() => useLogStream({ namespace: "shop", sources, cluster: "lab" }));
    await waitFor(() => expect(opened).toHaveLength(1));
    const url = new URL(opened[0]!, "http://localhost");
    expect(url.pathname).toBe("/ws/logs");
    expect(url.searchParams.get("cluster")).toBe("lab");
    expect(url.searchParams.get("pod")).toBe("web-1");
  });

  // A pod's Logs tab opened by a link to the cluster the browser remembers:
  // a stream opened during the switch named no cluster and was the
  // session's, which the switch was moving.
  it("opens once a switch has ended, on the cluster switched to", async () => {
    useAppStore.setState({ currentContext: "dev", contextConfirmed: false, isSwitchingContext: true, switchingContextName: "dev" } as never);
    renderHook(() => useLogStream({ namespace: "shop", sources }));
    await new Promise((r) => setTimeout(r, 400));
    act(() => { useAppStore.setState({ contextConfirmed: true, isSwitchingContext: false, switchingContextName: "" } as never); });
    await waitFor(() => expect(opened.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 400));
    expect(opened.map((u) => new URL(u, "http://localhost").searchParams.get("ctx"))).toEqual(["dev"]);
  });

  it("names no cluster for the one the app shows", async () => {
    renderHook(() => useLogStream({ namespace: "shop", sources }));
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(new URL(opened[0]!, "http://localhost").searchParams.has("cluster")).toBe(false);
  });
});
