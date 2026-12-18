// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { buildRegistry } from "@/kinds/registry";
import type { APIGroupInfo } from "@/types/kubernetes";

import { getDemoResponse } from "../demo-data";
import { readJsonPath } from "../demo-data/custom-resources";

type Obj = { apiVersion?: string; kind?: string; metadata: { name: string; namespace?: string; uid?: string } };
type Crd = { metadata: { name: string }; spec: { group: string; names: { plural: string; kind: string }; scope: string; versions: { name: string; storage: boolean; additionalPrinterColumns?: { name: string }[] }[] } };

const groups = getDemoResponse<{ data: APIGroupInfo[] }>("/api/v1/resources/groups").data;
const crds = getDemoResponse<{ data: Crd[] }>("/api/v1/customresourcedefinitions").data;

describe("demo discovery", () => {
  it("lists each group's resources, so the registry learns the custom kinds", () => {
    const registry = buildRegistry(groups);
    expect(registry.discovered).toBe(true);
    for (const crd of crds) expect(registry.resolve(crd.metadata.name), crd.metadata.name).toBeDefined();
    // The built-in kinds a real cluster always serves stay.
    for (const id of ["pods", "apiservices", "customresourcedefinitions", "endpointslices"]) expect(registry.resolve(id), id).toBeDefined();
  });
});

describe("demo custom resources", () => {
  const storage = (crd: Crd) => crd.spec.versions.find((v) => v.storage)!;
  const listOf = (crd: Crd, table = false) => getDemoResponse<{ data: Obj[]; columns?: { name: string }[]; cells?: Record<string, unknown[]> }>(
    `/api/v1/objects/${crd.spec.group}/${storage(crd).name}/${crd.spec.names.plural}${table ? "?table=1" : ""}`,
  );

  it("answer every CRD's list with its own kind's objects, and each object on its own", () => {
    let objects = 0;
    for (const crd of crds) {
      const { data } = listOf(crd);
      for (const o of data) {
        expect(o.kind, crd.metadata.name).toBe(crd.spec.names.kind);
        expect(o.apiVersion, crd.metadata.name).toBe(`${crd.spec.group}/${storage(crd).name}`);
        expect(!!o.metadata.namespace, `${crd.metadata.name} ${o.metadata.name}`).toBe(crd.spec.scope === "Namespaced");
        const path = o.metadata.namespace
          ? `/api/v1/namespaces/${o.metadata.namespace}/${crd.spec.names.plural}/${o.metadata.name}?group=${crd.spec.group}`
          : `/api/v1/cluster/${crd.spec.names.plural}/${o.metadata.name}?group=${crd.spec.group}`;
        expect(getDemoResponse<{ data: Obj }>(path).data.metadata.name).toBe(o.metadata.name);
        objects++;
      }
    }
    expect(objects).toBeGreaterThan(20);
  });

  it("send the CRD's printer columns, a cell for each, when the list asks for its table", () => {
    const certs = crds.find((c) => c.metadata.name === "certificates.cert-manager.io")!;
    const { data, columns, cells } = listOf(certs, true);
    expect(columns?.map((c) => c.name)).toEqual(["Name", ...storage(certs).additionalPrinterColumns!.map((c) => c.name)]);
    const apiGateway = data.find((o) => o.metadata.name === "api-gateway")!;
    expect(cells?.[apiGateway.metadata.uid!]?.slice(0, 3)).toEqual(["api-gateway", "True", "api-gateway-tls"]);
  });

  it("are the Certificates page's cert-manager certificates", () => {
    const page = getDemoResponse<{ certificates: { source: string; certificateName?: string; name: string }[] }>("/api/v1/certificates").certificates;
    const certs = crds.find((c) => c.metadata.name === "certificates.cert-manager.io")!;
    expect(listOf(certs).data.map((o) => o.metadata.name).sort()).toEqual(page.filter((c) => c.source === "cert-manager").map((c) => c.certificateName ?? c.name).sort());
  });

  it("answer 404 for an object that isn't there", () => {
    expect(() => getDemoResponse("/api/v1/namespaces/production/certificates/nope?group=cert-manager.io")).toThrow(/not found/);
  });
});

describe("readJsonPath", () => {
  const obj = { spec: { a: [{ b: 1 }] }, status: { conditions: [{ type: "Other", status: "False" }, { type: "Ready", status: "True" }] } };
  it("reads fields, indexes and filters as printer columns write them", () => {
    expect(readJsonPath(obj, ".spec.a[0].b")).toBe(1);
    expect(readJsonPath(obj, '.status.conditions[?(@.type=="Ready")].status')).toBe("True");
    expect(readJsonPath(obj, ".status.conditions[?(@.type == 'Other')].status")).toBe("False");
    expect(readJsonPath(obj, ".spec.missing.deeper")).toBeUndefined();
  });
});

describe("demo pages that follow the namespace picker", () => {
  it("answer for the namespace asked for, and nothing for one without pods", () => {
    const vulns = (q: string) => getDemoResponse<{ vulnerabilities: { namespace: string }[]; summary: { reportCount: number } }>(`/api/v1/vulnerabilities?${q}`);
    expect(vulns("namespace=staging").vulnerabilities.every((v) => v.namespace === "staging")).toBe(true);
    expect(vulns("namespace=kube-public")).toMatchObject({ vulnerabilities: [], summary: { reportCount: 0 } });
    const policy = getDemoResponse<{ violations: unknown[] }>("/api/v1/policy/violations?namespace=kube-public");
    expect(policy.violations).toEqual([]);
    const images = getDemoResponse<{ data: { images: { namespaces: string[] }[] } }>("/api/v1/images?namespace=monitoring").data.images;
    expect(images.length).toBeGreaterThan(0);
    expect(images.every((i) => i.namespaces.join() === "monitoring")).toBe(true);
  });
});

describe("demo EndpointSlices", () => {
  it("hold each selector Service's running pods, so the Services list counts them", async () => {
    const { endpointCounts } = await import("@/kinds/columns/network");
    const slices = getDemoResponse<{ data: Parameters<typeof endpointCounts>[0] }>("/api/v1/objects/discovery.k8s.io/v1/endpointslices?namespace=production").data;
    const counts = endpointCounts(slices);
    expect(counts.get("production/api-gateway")).toEqual({ ready: 3, total: 3 });
    // The crash-looping pod is selected but not ready.
    expect(counts.get("production/notification-svc")).toEqual({ ready: 0, total: 1 });
  });
});

describe("demo volume stats", () => {
  const used = (ns: string, pvc: string) => getDemoResponse<{ instant: { value: number }[] }>("/api/v1/metrics/query", {
    method: "POST", body: { query: `kubelet_volume_stats_used_bytes{namespace="${ns}",persistentvolumeclaim="${pvc}"}`, type: "instant" },
  }).instant;
  it("answer for the demo's claims and nothing for others", () => {
    expect(used("monitoring", "prometheus-data")[0]!.value).toBe(87 * 1024 ** 3);
    expect(used("production", "nope")).toEqual([]);
  });
});
