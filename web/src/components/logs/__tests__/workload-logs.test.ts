// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { podTags } from "../log-model";
import { workloadLogPods } from "../WorkloadLogs";

const running = { containerStatuses: [{ state: { running: {} } }] };
const pod = (name: string, owner: { kind: string; name: string }, created: string, status: object = running, hash?: string) => ({
  metadata: { name, creationTimestamp: created, labels: (hash ? { "pod-template-hash": hash } : {}) as Record<string, string>, ownerReferences: [{ ...owner, controller: true }] },
  status,
});

describe("workloadLogPods", () => {
  const pods = [
    pod("web-6c9f7d8b5-aaaaa", { kind: "ReplicaSet", name: "web-6c9f7d8b5" }, "2026-10-01T10:00:00Z", running, "6c9f7d8b5"),
    pod("web-6c9f7d8b5-bbbbb", { kind: "ReplicaSet", name: "web-6c9f7d8b5" }, "2026-10-01T11:00:00Z", running, "6c9f7d8b5"),
    pod("web-6c9f7d8b5-ccccc", { kind: "ReplicaSet", name: "web-6c9f7d8b5" }, "2026-10-01T12:00:00Z", { containerStatuses: [{ state: {} }] }, "6c9f7d8b5"),
    pod("db-0", { kind: "StatefulSet", name: "db" }, "2026-10-01T09:00:00Z"),
  ];

  it("finds a Deployment's pods through their ReplicaSet, leaving out pods with no container started", () => {
    expect(workloadLogPods(pods, "Deployment", "web")).toEqual({ names: ["web-6c9f7d8b5-aaaaa", "web-6c9f7d8b5-bbbbb"], total: 2, owned: 3 });
  });

  it("finds pods by their direct owner for other kinds", () => {
    expect(workloadLogPods(pods, "StatefulSet", "db").names).toEqual(["db-0"]);
    expect(workloadLogPods(pods, "ReplicaSet", "web-6c9f7d8b5").names).toHaveLength(2);
  });

  it("keeps the newest pods when there are more than the server streams", () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      pod(`job-x-${String(i).padStart(5, "0")}`, { kind: "Job", name: "job-x" }, `2026-10-01T10:${String(i).padStart(2, "0")}:00Z`));
    const { names, total } = workloadLogPods(many, "Job", "job-x");
    expect(total).toBe(25);
    expect(names).toHaveLength(20);
    expect(names).not.toContain("job-x-00000");
  });
});

describe("podTags", () => {
  it("uses the random suffix when it tells pods apart", () => {
    expect([...podTags(["web-6c9f7d8b5-aaaaa", "web-6c9f7d8b5-bbbbb"]).values()]).toEqual(["aaaaa", "bbbbb"]);
  });

  it("keeps full names when suffixes are too short or repeat", () => {
    expect([...podTags(["db-0", "db-1"]).values()]).toEqual(["db-0", "db-1"]);
  });
});
