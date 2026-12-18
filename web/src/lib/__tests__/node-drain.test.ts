// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { api, confirmed } = vi.hoisted(() => ({
  api: { post: vi.fn(), get: vi.fn() },
  confirmed: vi.fn(),
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("@/components/dialogs/ConfirmDialog", () => ({ confirm: confirmed }));

import { confirmRestart } from "@/components/resource-list/useObjectActions";
import { currentRegistry } from "@/kinds/registry";
import type { Row } from "@/kinds/types";
import { ApiError } from "@/lib/api";
import { cordonNode, drainNode } from "@/lib/node-drain";
import { useAppStore } from "@/stores/appStore";

describe("drainNode", () => {
  beforeEach(() => {
    api.post.mockReset();
    api.get.mockReset().mockResolvedValue({ data: { node: "node-1", state: "done", startedAt: "", pods: [] } });
    confirmed.mockReset().mockResolvedValue(true);
  });

  // kubectl drain gives each pod its own terminationGracePeriodSeconds;
  // so does Drain anyway, which used to cut every pod to 30 seconds.
  it("leaves each pod its own grace period, also when forcing", async () => {
    api.post
      .mockRejectedValueOnce(new ApiError(409, "Conflict", { error: "drain_blocked", message: "pod shop/scratch has no controller" }))
      .mockResolvedValueOnce({ data: { state: "running" } });
    await drainNode("node-1", new QueryClient());
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post.mock.calls[0]?.[1]).toBeUndefined();
    expect(api.post.mock.calls[1]?.[1]).toEqual({ ignoreDaemonSets: true, deleteEmptyDirData: true, force: true });
  });
});

/** The dialog is answered after a switch to staging. */
const switchThenConfirm = async () => {
  useAppStore.setState({ currentContext: "staging" });
  return true;
};

// A drain, a cordon and a restart go to the cluster they were asked about,
// though the tab moves to another while the dialog is up.
describe("changes asked about on one cluster", () => {
  beforeEach(() => {
    vi.useRealTimers();
    useAppStore.setState({ currentContext: "prod" });
    confirmed.mockReset().mockImplementation(switchThenConfirm);
    api.post.mockReset().mockResolvedValue({});
    api.get.mockReset().mockResolvedValue({ data: { node: "n1", state: "done", startedAt: "", pods: [] } });
  });

  it("drain the node there", async () => {
    await drainNode("n1", new QueryClient());
    expect(confirmed.mock.calls[0]![0].guard.clusters).toEqual(["prod"]);
    expect(api.post).toHaveBeenCalledWith("/api/v1/nodes/n1/drain", undefined, { cluster: "prod" });
  });

  it("cordon the node there", async () => {
    await cordonNode("n1", new QueryClient());
    expect(api.post).toHaveBeenCalledWith("/api/v1/nodes/n1/cordon", undefined, { cluster: "prod" });
  });

  it("restart the workload there", async () => {
    const row = { obj: { metadata: { name: "web", namespace: "shop" } } } as unknown as Row;
    await confirmRestart([{ kind: currentRegistry().resolve("deployments")!, row }], { title: "Restart web?", description: "" });
    expect(confirmed.mock.calls[0]![0].guard.clusters).toEqual(["prod"]);
    expect(api.post).toHaveBeenCalledWith("/api/v1/namespaces/shop/deployments/web/restart?group=apps", undefined, { cluster: "prod" });
  });

  it("name no cluster when the tab still shows the one they were asked about", async () => {
    confirmed.mockResolvedValue(true);
    await cordonNode("n1", new QueryClient());
    expect(api.post).toHaveBeenLastCalledWith("/api/v1/nodes/n1/cordon", undefined, { cluster: undefined });
    await drainNode("n1", new QueryClient());
    expect(api.post).toHaveBeenLastCalledWith("/api/v1/nodes/n1/drain", undefined, undefined);
    const row = { obj: { metadata: { name: "web", namespace: "shop" } } } as unknown as Row;
    await confirmRestart([{ kind: currentRegistry().resolve("deployments")!, row }], { title: "Restart web?", description: "" });
    expect(api.post).toHaveBeenLastCalledWith("/api/v1/namespaces/shop/deployments/web/restart?group=apps", undefined, { cluster: undefined });
  });
});
