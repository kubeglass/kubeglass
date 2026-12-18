// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Every object the demo lists opens: the object's page asks the generic
 * endpoint for one object and gets that object, not its kind's list.
 */
import { describe, expect, it } from "vitest";

import { buildRegistry } from "@/kinds/registry";
import type { KindDef } from "@/kinds/types";
import type { APIGroupInfo } from "@/types/kubernetes";

import { ApiError } from "../api";
import { getDemoResponse } from "../demo-data";

interface Obj { apiVersion?: string; kind?: string; metadata: { name: string; namespace?: string } }

const registry = buildRegistry(getDemoResponse<{ data: APIGroupInfo[] }>("/api/v1/resources/groups").data);
const P = encodeURIComponent;

/** The first page of the kind's list, as the list page asks for it. */
const listOf = (kind: KindDef) => getDemoResponse<{ data?: Obj[] }>(`/api/v1/objects/${P(kind.group || "_core")}/${P(kind.version)}/${P(kind.resource)}`).data ?? [];

/** The address an object's page asks, as ResourceDetailPage builds it from the kind. */
function detailPath(kind: KindDef, namespace: string | undefined, name: string): string {
  const base = kind.namespaced && namespace
    ? `/api/v1/namespaces/${P(namespace)}/${P(kind.resource)}/${P(name)}`
    : `/api/v1/cluster/${P(kind.resource)}/${P(name)}`;
  return kind.group ? `${base}?group=${P(kind.group)}` : base;
}

const listed = registry.kinds.filter((k) => k.listable).map((k) => ({ kind: k, first: listOf(k)[0] })).filter((e) => e.first);

describe("demo object pages", () => {
  it("serve an Event, a NetworkPolicy and an IngressClass", () => {
    for (const resource of ["events", "networkpolicies", "ingressclasses"]) {
      const entry = listed.find((e) => e.kind.resource === resource);
      expect(entry, resource).toBeDefined();
      const { kind, first } = entry!;
      const object = getDemoResponse<{ data?: Obj }>(detailPath(kind, first!.metadata.namespace, first!.metadata.name)).data;
      expect(Array.isArray(object), resource).toBe(false);
      expect(object, resource).toMatchObject({ kind: kind.kind, metadata: { name: first!.metadata.name } });
    }
  });

  // Each row of every list, so a new kind or object the detail lookups miss fails here.
  it.each(listed.map((e) => [e.kind.id, e.kind] as const))("open every %s the demo lists", (_id, kind) => {
    const failed = listOf(kind).flatMap((row) => {
      const { name, namespace } = row.metadata;
      const at = `${namespace ?? "-"}/${name}`;
      if (kind.namespaced && !namespace) return [`${at}: no namespace`];
      try {
        const object = getDemoResponse<{ data?: Obj }>(detailPath(kind, namespace, name)).data;
        if (Array.isArray(object) || object?.metadata?.name !== name) return [`${at}: answered ${Array.isArray(object) ? "a list" : JSON.stringify(object?.metadata)}`];
        if (kind.namespaced && object.metadata.namespace !== namespace) return [`${at}: in ${object.metadata.namespace}`];
        if (object.kind !== kind.kind) return [`${at}: kind ${object.kind}`];
        return [];
      } catch (e) {
        return [`${at}: ${(e as Error).message}`];
      }
    });
    expect(failed).toEqual([]);
  });

  it("answer a name that isn't there with a 404, as the API does, not with a list", () => {
    for (const path of [
      "/api/v1/namespaces/production/networkpolicies/no-such-policy?group=networking.k8s.io",
      "/api/v1/namespaces/production/events/no-such-event",
      "/api/v1/cluster/ingressclasses/no-such-class?group=networking.k8s.io",
      "/api/v1/cluster/priorityclasses/no-such-class?group=scheduling.k8s.io",
    ]) {
      expect(() => getDemoResponse(path), path).toThrow(ApiError);
      try { getDemoResponse(path); } catch (e) { expect((e as ApiError).status, path).toBe(404); }
    }
  });
});
