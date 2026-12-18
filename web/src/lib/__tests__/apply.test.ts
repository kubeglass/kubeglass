// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { beforeEach, describe, expect, it, vi } from "vitest";

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { post } }));

import { applyManifest } from "@/lib/apply";
import { routeTimeoutMs } from "@/lib/route-timeouts";

describe("applyManifest", () => {
  beforeEach(() => post.mockReset().mockResolvedValue({ data: { dryRun: false, results: [], failed: 0 } }));

  // The page gave up after 30 seconds, when the server could still be applying a long manifest.
  it("waits as long as the server's route may run, and never sends it twice", async () => {
    await applyManifest("apiVersion: v1\nkind: ConfigMap\nmetadata: {name: a}\n", { namespace: "shop" });
    expect(post).toHaveBeenCalledWith("/api/v1/apply", { yaml: expect.any(String), namespace: "shop" }, { retries: 0, timeoutMs: routeTimeoutMs("POST /api/v1/apply") });
    expect(routeTimeoutMs("POST /api/v1/apply")).toBe(60_000);
  });
});
