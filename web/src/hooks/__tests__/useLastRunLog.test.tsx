// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A plain function rather than vi.fn: vitest follows the promises a mock
// returns, and reports a rejected one as unhandled.
const api = vi.hoisted(() => ({ calls: [] as string[], respond: (_url: string): Promise<string> => Promise.resolve("") }));
vi.mock("@/lib/api", () => ({ apiClient: { getText: (url: string) => { api.calls.push(url); return api.respond(url); } } }));

import { logLines, reasonLine, useLastRunLog } from "@/hooks/observability/useLastRunLog";

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

describe("reasonLine", () => {
  it("picks the last line that reads like an error", () => {
    const lines = logLines("starting\nERROR: connect refused\nretrying\nshutting down\n");
    expect(lines).toHaveLength(4);
    expect(reasonLine(lines)).toBe(1);
  });

  it("falls back to the last line", () => {
    expect(reasonLine(["starting", "listening on :8080"])).toBe(1);
  });
});

describe("useLastRunLog", () => {
  beforeEach(() => { api.calls = []; });

  it("asks for the previous container's logs first and falls back to the current ones", async () => {
    api.respond = (url) => Promise.resolve(url.includes("previous=true") ? "" : "boot\npanic: nil map\n");
    const { result } = renderHook(() => useLastRunLog({ namespace: "shop", pod: "web-1", container: "app", previous: true }), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual(["boot", "panic: nil map"]));
    expect(api.calls).toHaveLength(2);
    expect(api.calls[0]).toBe("/api/v1/namespaces/shop/pods/web-1/log?tailLines=40&container=app&previous=true");
  });

  it("keeps a last run of one JSON line as text", async () => {
    api.respond = () => Promise.resolve('{"level":"fatal","msg":"no config"}\n');
    const { result } = renderHook(() => useLastRunLog({ namespace: "shop", pod: "web-1", previous: false }), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual(['{"level":"fatal","msg":"no config"}']));
  });

  it("says nothing when the container never ran", async () => {
    api.respond = () => Promise.reject(new Error("container is waiting to start"));
    const { result } = renderHook(() => useLastRunLog({ namespace: "shop", pod: "web-1", previous: false }), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual([]));
  });
});
