// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { ChangeEntry } from "@/hooks/observability/useChanges";

import { getDemoResponse } from "../demo-data";

interface ReplicaSet {
  metadata: { name: string; namespace: string; creationTimestamp: string; annotations: Record<string, string>; ownerReferences: { kind: string; name: string }[] };
  spec: { template: { spec: { containers: { image: string }[] } } };
}

const changes = (query = "") => getDemoResponse<{ data: { changes: ChangeEntry[] } }>(`/api/v1/changes${query}`).data.changes;
const replicaSets = getDemoResponse<{ data: ReplicaSet[] }>("/api/v1/replicasets").data;
const month = 30 * 86_400_000;

describe("demo change history", () => {
  const all = changes("?automatic=true");

  it("dates each rollout when its ReplicaSet was made, as the Revisions card does", () => {
    let checked = 0;
    for (const rs of replicaSets) {
      const owner = rs.metadata.ownerReferences[0]!.name;
      const revision = Number(rs.metadata.annotations["deployment.kubernetes.io/revision"]);
      const made = new Date(rs.metadata.creationTimestamp).getTime();
      const rollout = all.find((c) => c.kind === "Deployment" && c.namespace === rs.metadata.namespace && c.name === owner && c.revision === revision);
      if (revision === 1 || Date.now() - made >= month) {
        expect(rollout, `${rs.metadata.name} is the creation or older than the history`).toBeUndefined();
        continue;
      }
      expect(rollout, `${owner} revision ${revision}`).toBeDefined();
      expect(Math.abs(new Date(rollout!.time).getTime() - made), rs.metadata.name).toBeLessThan(5_000);
      const image = rollout!.fields?.find((f) => f.path.endsWith(".image"))?.new;
      if (image) expect(image).toBe(rs.spec.template.spec.containers[0]!.image);
      checked++;
    }
    expect(checked).toBeGreaterThan(10);
  });

  it("says where each change KubeGlass didn't see came from, and which can be undone", () => {
    const seeded = all.filter((c) => c.source);
    expect(seeded.some((c) => c.source === "replicasets" && c.revertible)).toBe(true);
    expect(seeded.some((c) => c.source === "replicasets" && c.noRevert === "superseded")).toBe(true);
    expect(seeded.some((c) => c.kind === "HelmRelease" && c.source === "helm" && c.noRevert === "helm")).toBe(true);
    expect(seeded.some((c) => c.action === "created" && c.source === "metadata")).toBe(true);
    // A rollout KubeGlass recorded isn't read from the records again.
    expect(all.filter((c) => c.name === "api-gateway" && c.namespace === "production" && c.revision === 3)).toHaveLength(1);
  });

  it("keeps a change's ID whatever the list asks for", () => {
    const one = changes("?namespace=production&name=api-gateway");
    for (const c of one) expect(all.find((a) => a.id === c.id)).toMatchObject({ name: c.name, time: c.time });
  });

  it("lists the newest first", () => {
    for (let i = 1; i < all.length; i++) expect(all[i - 1]!.time >= all[i]!.time).toBe(true);
  });
});

describe("demo timeline", () => {
  type Entry = { resource: { namespace: string } };
  const timeline = (query: string) => getDemoResponse<{ data: { entries: Entry[] } }>(`/api/v1/timeline${query}`).data.entries;

  it("has only the allowed namespaces' entries when asked for them", () => {
    const every = timeline("?window=24h");
    const namespaces = [...new Set(every.map((e) => e.resource.namespace))];
    expect(namespaces.length).toBeGreaterThan(2);
    const allowed = namespaces.slice(0, 2);
    const some = timeline(`?window=24h&namespaces=${allowed.join(",")}`);
    expect(some.length).toBeGreaterThan(0);
    expect(some.length).toBeLessThan(every.length);
    expect(some.every((e) => allowed.includes(e.resource.namespace))).toBe(true);
  });
});
