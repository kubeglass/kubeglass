// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { beforeEach, describe, expect, it, vi } from "vitest";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@/lib/api", () => ({ apiClient: { get } }));

import { fetchResourceEvents } from "../types";

const event = (kind: string, name: string) => ({ involvedObject: { kind, name }, type: "Warning" });

describe("fetchResourceEvents", () => {
  beforeEach(() => get.mockReset());

  it("asks for all namespaces when the resource is cluster-scoped", async () => {
    get.mockResolvedValue({ data: [event("Node", "colima")] });

    const events = await fetchResourceEvents("", "node", "colima");

    expect(get).toHaveBeenCalledWith("/api/v1/events", expect.objectContaining({
      params: { involvedName: "colima" },
    }));
    expect(events).toHaveLength(1);
  });

  it("matches the kind whatever its case", async () => {
    get.mockResolvedValue({ data: [event("ReplicaSet", "web"), event("Pod", "web")] });

    const events = await fetchResourceEvents("shop", "replicaset", "web");

    expect(get).toHaveBeenCalledWith("/api/v1/events", expect.objectContaining({
      params: { namespace: "shop", involvedName: "web" },
    }));
    expect(events.map((e) => e.involvedObject.kind)).toEqual(["ReplicaSet"]);
  });
});
