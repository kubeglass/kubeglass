// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { presetDescription, presetKey, presetName } from "../query-presets";

const server = { name: "Cluster CPU Usage", description: "Overall Cluster CPU Utilization" };

describe("presetName and presetDescription", () => {
  it("use the UI's words for a preset id it has messages for", () => {
    const p = { id: "cluster-cpu-usage", ...server };
    expect(presetName(p)).toBe("Cluster CPU usage");
    expect(presetDescription(p)).toBe("Overall cluster CPU utilization percentage");
  });

  it("fall back to the server's English for an id the UI doesn't know", () => {
    const p = { id: "cluster-gpu-usage", name: "Cluster GPU usage", description: "GPU use across nodes" };
    expect(presetName(p)).toBe("Cluster GPU usage");
    expect(presetDescription(p)).toBe("GPU use across nodes");
  });

  it("fall back to the server's English when an older server sends no id", () => {
    expect(presetName(server)).toBe("Cluster CPU Usage");
    expect(presetDescription(server)).toBe("Overall Cluster CPU Utilization");
  });
});

describe("presetKey", () => {
  it("is the id, or the server's name when there is none", () => {
    expect(presetKey({ id: "cluster-cpu-usage", name: "Cluster CPU usage" })).toBe("cluster-cpu-usage");
    expect(presetKey({ name: "Cluster CPU Usage" })).toBe("Cluster CPU Usage");
  });
});
