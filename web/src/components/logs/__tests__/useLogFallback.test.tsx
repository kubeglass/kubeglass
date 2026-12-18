// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ calls: [] as string[], clusters: [] as (string | undefined)[], respond: (_url: string): Promise<string> => Promise.resolve("") }));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isDemoMode: () => false,
  apiClient: { getText: (url: string, opts?: { cluster?: string }) => { api.calls.push(url); api.clusters.push(opts?.cluster); return api.respond(url); } },
}));

import { ApiError } from "@/lib/api";

import { parseLogText, useLogFallback } from "../useLogFallback";

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

describe("parseLogText", () => {
  it("reads the API server's timestamps and the level each line gives", () => {
    const lines = parseLogText("2026-10-05T22:11:50.123456789Z INFO up\n2026-10-05T22:11:51Z {\"level\":\"error\",\"msg\":\"db\"}\nno time\n", "web-1", "app");
    expect(lines.map((l) => [l.at, l.message, l.level, l.podName, l.containerName])).toEqual([
      [Date.parse("2026-10-05T22:11:50.123Z"), "INFO up", "INFO", "web-1", "app"],
      [Date.parse("2026-10-05T22:11:51Z"), '{"level":"error","msg":"db"}', "ERROR", "web-1", "app"],
      // A line without a time goes with the one before.
      [Date.parse("2026-10-05T22:11:51Z"), "no time", "INFO", "web-1", "app"],
    ]);
  });
});

describe("parseLogText with ANSI colors", () => {
  // A program run with a TTY or FORCE_COLOR colors its level word.
  it("reads the level of a colored line and keeps its text plain, the colors apart", () => {
    const [line] = parseLogText("2026-10-05T22:00:00Z \x1b[31mERROR\x1b[0m db connection refused\n", "web-1");
    expect(line).toMatchObject({ level: "ERROR", levelKnown: true, message: "ERROR db connection refused" });
    expect(line!.spans).toEqual([{ start: 0, end: 5, color: "red" }]);
  });
});

describe("useLogFallback", () => {
  it("fetches each pod's container as text with timestamps, merges them by time and reports errors per pod", async () => {
    api.calls = [];
    api.respond = (url) => {
      if (url.includes("/pods/web-2/")) return Promise.reject(new ApiError(404, "Not Found", { error: "not_found", message: 'pod/log "web-2" not found' }));
      return Promise.resolve(url.includes("container=proxy") ? "2026-10-05T22:00:02Z proxy 2\n" : "2026-10-05T22:00:01Z app 1\n2026-10-05T22:00:03Z app 3\n");
    };
    const { result } = renderHook(() => useLogFallback({
      namespace: "shop",
      sources: [{ pods: "web-1,web-2", container: "app", follow: true }, { pods: "web-1", container: "proxy", follow: true }],
      tailLines: 500,
      previous: false,
      maxLines: 1000,
      enabled: true,
    }), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.logs.map((l) => l.message)).toEqual(["app 1", "proxy 2", "app 3"]);
    expect(result.current.problems).toEqual([{ pod: "web-2", container: "app", message: 'pods "web-2" not found' }]);
    expect(api.calls[0]).toBe("/api/v1/namespaces/shop/pods/web-1/log?timestamps=true&tailLines=500&container=app");
  });
});

describe("useLogFallback on another cluster", () => {
  it("reads the logs through the cluster it is given", async () => {
    api.calls = [];
    api.clusters = [];
    api.respond = () => Promise.resolve("2026-10-05T22:11:50Z up\n");
    const { result } = renderHook(
      () => useLogFallback({ namespace: "shop", sources: [{ pods: "web-1", container: "app", follow: false }], tailLines: 100, previous: false, maxLines: 1000, enabled: true, cluster: "lab" }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.logs).toHaveLength(1));
    expect(api.calls).toHaveLength(1);
    expect(api.clusters).toEqual(["lab"]);
  });
});
