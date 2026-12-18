// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it, vi } from "vitest";

const lists = vi.hoisted(() => new Map<string, unknown[]>());
const get = vi.hoisted(() => vi.fn(async (url: string) => ({ data: lists.get(url.split("?")[0]!.split("/").at(-1)!) ?? [] })));
vi.mock("@/lib/api", () => ({ apiClient: { get } }));

import { findDependents, ownsObjects } from "../dependents";

const obj = (name: string, uid: string, owner?: { kind: string; name: string; uid: string }) => ({ metadata: { name, uid, ownerReferences: owner ? [owner] : undefined } });

describe("findDependents", () => {
  it("follows a Deployment to its ReplicaSets and their pods, listing pods by its selector", async () => {
    lists.set("replicasets", [obj("web-1", "rs1", { kind: "Deployment", name: "web", uid: "d1" }), obj("other-1", "rs9", { kind: "Deployment", name: "other", uid: "d9" })]);
    lists.set("pods", [obj("web-1-a", "p1", { kind: "ReplicaSet", name: "web-1", uid: "rs1" }), obj("other-1-a", "p9", { kind: "ReplicaSet", name: "other-1", uid: "rs9" })]);
    const found = await findDependents({ kind: "Deployment", group: "apps", namespace: "shop", name: "web", uid: "d1", selector: { app: "web" } });
    expect(found).toEqual([{ kind: "ReplicaSet", names: ["web-1"] }, { kind: "Pod", names: ["web-1-a"] }]);
    expect(get).toHaveBeenCalledWith("/api/v1/objects/_core/v1/pods?namespace=shop&labelSelector=app%3Dweb", expect.anything());
  });

  it("follows a CronJob to its Jobs and their pods", async () => {
    lists.set("jobs", [obj("backup-1", "j1", { kind: "CronJob", name: "backup", uid: "c1" })]);
    lists.set("pods", [obj("backup-1-x", "p1", { kind: "Job", name: "backup-1", uid: "j1" })]);
    expect(await findDependents({ kind: "CronJob", group: "batch", namespace: "ops", name: "backup", uid: "c1" })).toEqual([
      { kind: "Job", names: ["backup-1"] },
      { kind: "Pod", names: ["backup-1-x"] },
    ]);
  });

  it("lists another cluster's object's dependents on that cluster", async () => {
    get.mockClear();
    lists.set("pods", [obj("db-0", "p1", { kind: "StatefulSet", name: "db", uid: "s1" })]);
    lists.set("persistentvolumeclaims", []);
    expect(await findDependents({ kind: "StatefulSet", group: "apps", namespace: "shop", name: "db", uid: "s1", cluster: "lab-eu" })).toEqual([{ kind: "Pod", names: ["db-0"] }]);
    expect(get.mock.calls.map((c) => (c as unknown[])[1])).toEqual([{ signal: undefined, cluster: "lab-eu" }, { signal: undefined, cluster: "lab-eu" }]);
  });

  it("knows which kinds own others", () => {
    expect(ownsObjects("Deployment", "apps")).toBe(true);
    expect(ownsObjects("ConfigMap", "")).toBe(false);
  });
});
