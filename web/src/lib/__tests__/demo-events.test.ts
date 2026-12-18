// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it } from "vitest";

import { objectApiPath } from "@/components/resource-list/objectNames";
import { CLUSTER_EXTRAS } from "@/kinds/columns/cluster";
import { objectHref } from "@/kinds/paths";
import { buildRegistry, currentRegistry, setCurrentRegistry } from "@/kinds/registry";
import type { KubeObject } from "@/kinds/types";
import type { APIGroupInfo } from "@/types/kubernetes";

import { getDemoResponse } from "../demo-data";

type Event = KubeObject & { involvedObject: { apiVersion?: string; kind: string; name: string; namespace?: string } };

const groups = getDemoResponse<{ data: APIGroupInfo[] }>("/api/v1/resources/groups").data;
const events = getDemoResponse<{ data: Event[] }>("/api/v1/objects/_core/v1/events").data;
const primary = CLUSTER_EXTRAS.events!.primary!;

describe("demo events", () => {
  const before = currentRegistry();
  afterEach(() => setCurrentRegistry(before));

  it("are each about an object of a kind the demo serves, which the Events list links to and the demo has", () => {
    const registry = buildRegistry(groups);
    setCurrentRegistry(registry);
    expect(events.length).toBeGreaterThan(10);
    for (const ev of events) {
      const o = ev.involvedObject;
      const about = `${o.kind}/${o.name}`;
      // As a real cluster's: the involved object names its API version.
      expect(o.apiVersion, about).toBeTruthy();
      const kind = registry.forObject(o.apiVersion, o.kind);
      expect(kind?.kind, about).toBe(o.kind);
      expect(primary.link!({ obj: ev }), about).toBe(objectHref(kind!, o.namespace, o.name));
      const path = objectApiPath(kind!, { obj: { metadata: { name: o.name, namespace: o.namespace } } });
      expect(getDemoResponse<{ data: KubeObject }>(path).data.metadata?.name, `${about} at ${path}`).toBe(o.name);
    }
  });

  it("put the scheduler's leader election on its Lease, which the Leases list has", () => {
    const ev = events.find((e) => e.reason === "LeaderElection")!;
    expect(ev.involvedObject).toMatchObject({ apiVersion: "coordination.k8s.io/v1", kind: "Lease", namespace: "kube-system", name: "kube-scheduler" });
    const leases = getDemoResponse<{ data: { metadata: { name: string; namespace: string }; spec: { holderIdentity: string } }[] }>(
      "/api/v1/objects/coordination.k8s.io/v1/leases?namespace=kube-system",
    ).data;
    expect(leases.find((l) => l.metadata.name === "kube-scheduler")?.spec.holderIdentity).toMatch(/^node-1\.us-east-1a_/);
  });

  it("have a leader's Lease renewed moments ago each time it is read, as the holder keeps renewing it", () => {
    const read = () => getDemoResponse<{ data: { spec: { renewTime: string; leaseDurationSeconds: number } } }>(
      "/api/v1/namespaces/kube-system/leases/kube-scheduler?group=coordination.k8s.io",
    ).data.spec;
    const first = read();
    expect(Date.now() - Date.parse(first.renewTime)).toBeLessThan(first.leaseDurationSeconds * 1000);
    expect(read()).not.toBe(first);
  });
});
