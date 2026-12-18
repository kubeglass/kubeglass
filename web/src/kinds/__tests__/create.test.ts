// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { getDemoResponse } from "@/lib/demo-data";
import type { APIGroupInfo } from "@/types/kubernetes";

import { createEmphasis } from "../create";
import { buildRegistry } from "../registry";

const registry = buildRegistry(getDemoResponse<{ data: APIGroupInfo[] }>("/api/v1/resources/groups").data);
const of = (id: string) => createEmphasis(registry.resolve(id)!);

describe("createEmphasis", () => {
  it("is primary for what people write by hand", () => {
    for (const id of ["deployments", "pods", "configmaps", "secrets", "services", "ingresses", "namespaces", "certificates.cert-manager.io", "applications.argoproj.io"]) {
      expect(of(id), id).toBe("primary");
    }
  });

  it("is a plain button for what is usually made for you", () => {
    for (const id of ["replicasets", "endpoints", "persistentvolumes", "customresourcedefinitions"]) expect(of(id), id).toBe("secondary");
  });

  it("is gone where only the cluster makes the objects", () => {
    for (const id of ["nodes", "events", "endpointslices", "controllerrevisions.apps", "leases", "orders.acme.cert-manager.io", "policyreports.wgpolicyk8s.io"]) {
      expect(of(id), id).toBe("none");
    }
    // And where discovery says create isn't served.
    expect(createEmphasis({ resource: "widgets", group: "example.com", creatable: false })).toBe("none");
  });
});
