// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { podOwner } from "../problems";

const crashing = (name: string, owner?: { kind: string; name: string }, hash?: string) => ({
  metadata: {
    name, namespace: "shop",
    labels: (hash ? { "pod-template-hash": hash } : {}) as Record<string, string>,
    ownerReferences: owner ? [{ ...owner, controller: true }] : [],
  },
  spec: { containers: [{ name: "app" }] },
  status: { phase: "Running", containerStatuses: [{ name: "app", restartCount: 4, state: { waiting: { reason: "CrashLoopBackOff", message: "back-off" } } }] },
});

describe("podOwner", () => {
  it("maps a ReplicaSet's pod to its Deployment", () => {
    expect(podOwner(crashing("web-7d9f8-abc", { kind: "ReplicaSet", name: "web-7d9f8" }, "7d9f8"))).toEqual({ kind: "Deployment", name: "web" });
    expect(podOwner(crashing("db-0", { kind: "StatefulSet", name: "db" }))).toEqual({ kind: "StatefulSet", name: "db" });
    expect(podOwner(crashing("lonely"))).toEqual({ kind: "Pod", name: "lonely" });
  });
});
