// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A drain's status poll made while the tab switched cluster named no
 * cluster, so it went to the one switched to, which knew of no drain:
 * "Couldn't drain" while the drain went on.
 */
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

const { confirm } = vi.hoisted(() => ({ confirm: vi.fn() }));
vi.mock("@/components/dialogs/ConfirmDialog", () => ({ confirm }));
const { toast } = vi.hoisted(() => ({ toast: { success: vi.fn(), apiError: vi.fn(), loading: vi.fn(), dismiss: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));

import { useAppStore } from "@/stores/appStore";

import { drainNode } from "../node-drain";

afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState({ currentContext: "", contextConfirmed: false, isSwitchingContext: false, switchingContextName: "" });
});

describe("a drain followed while the tab switches cluster", () => {
  it("polls the cluster the drain runs on", async () => {
    useAppStore.setState({ currentContext: "prod", contextConfirmed: true, isSwitchingContext: false, switchingContextName: "" });
    confirm.mockResolvedValue(true);
    const seen: { method: string; url: string; cluster: string | null }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const h = new Headers(init.headers);
      seen.push({ method: init.method ?? "GET", url: String(url), cluster: h.get("X-KubeGlass-Cluster") });
      if ((init.method ?? "GET") === "POST") {
        // The user picks staging as the drain starts; the switch's PUT is slow.
        useAppStore.setState({ isSwitchingContext: true, switchingContextName: "staging" });
        return new Response("{}", { status: 202, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ data: { node: "n1", state: "done", startedAt: "", pods: [] } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    await drainNode("n1", new QueryClient());
    expect(seen.find((s) => s.method === "POST")?.cluster).toBeNull();
    expect(seen.find((s) => s.method === "GET" && s.url.includes("/nodes/n1/drain"))?.cluster).toBe("prod");
  }, 10_000);
});
