// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { sortRows } from "@/components/resource-list/listState";
import type { KubeObject, ListData, Row } from "@/kinds/types";

import {
  backendText,
  clusterIPs,
  endpointCounts,
  externalAddresses,
  fitting,
  formatServicePort,
  ingressClass,
  ingressHosts,
  ingressRoutes,
  labelsText,
  NETWORK_EXTRAS,
  parametersRef,
  policyTypes,
  ruleSort,
  ruleSummary,
  ruleText,
  selectorText,
  servicePorts,
  sliceAddresses,
  sliceEndpoints,
  slicePorts,
} from "../network";

const obj = (name: string, rest: Record<string, unknown> = {}, meta: Partial<KubeObject["metadata"]> = {}): KubeObject => ({
  metadata: { name, namespace: "demo", uid: name, ...meta },
  ...rest,
});
const row = (o: KubeObject): Row => ({ obj: o });
const names = (rows: Row[]) => rows.map((r) => r.obj.metadata.name);
const columns = (kind: string) => NETWORK_EXTRAS[kind]!.columns!;

describe("service ports", () => {
  it("prints port/protocol, with the node port as kubectl does", () => {
    expect(formatServicePort({ port: 80, protocol: "TCP" })).toBe("80/TCP");
    expect(formatServicePort({ port: 53, protocol: "UDP" })).toBe("53/UDP");
    expect(formatServicePort({ port: 443, protocol: "TCP", nodePort: 30443 })).toBe("443:30443/TCP");
    expect(formatServicePort({ port: 8080 })).toBe("8080/TCP");
  });

  it("lists every port", () => {
    const svc = obj("dns", { spec: { ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }, { port: 9153, protocol: "TCP" }] } });
    expect(servicePorts(svc)).toEqual(["53/UDP", "53/TCP", "9153/TCP"]);
    expect(servicePorts(obj("none", { spec: {} }))).toEqual([]);
  });

  it("sorts by the first port number", () => {
    const rows = [
      obj("b", { spec: { ports: [{ port: 8080 }] } }),
      obj("a", { spec: { ports: [{ port: 443 }, { port: 80 }] } }),
      obj("c", { spec: {} }),
      obj("d", { spec: { ports: [{ port: 80 }] } }),
    ].map(row);
    expect(names(sortRows(rows, { column: "ports", dir: "asc" }, columns("services")))).toEqual(["d", "a", "b", "c"]);
    // Services without ports stay last either way.
    expect(names(sortRows(rows, { column: "ports", dir: "desc" }, columns("services")))).toEqual(["b", "a", "d", "c"]);
  });
});

describe("fitting", () => {
  it("shows whole values that fit, and always the first", () => {
    expect(fitting(["80/TCP", "443/TCP"], 15)).toBe(2);
    expect(fitting(["80:30080/TCP", "443:30443/TCP"], 15)).toBe(1);
    expect(fitting(["53/UDP", "53/TCP", "9153/TCP"], 15)).toBe(2);
    expect(fitting(["a-very-long-hostname.example.com"], 10)).toBe(1);
    expect(fitting([], 10)).toBe(0);
  });
});

describe("service addresses", () => {
  it("reads the cluster IPs, dual-stack included", () => {
    expect(clusterIPs(obj("a", { spec: { clusterIP: "10.43.0.10" } }))).toEqual(["10.43.0.10"]);
    expect(clusterIPs(obj("a", { spec: { clusterIP: "10.43.0.10", clusterIPs: ["10.43.0.10", "fd00::a"] } }))).toEqual(["10.43.0.10", "fd00::a"]);
    expect(clusterIPs(obj("a", { spec: {} }))).toEqual([]);
  });

  it("finds load balancer addresses, external IPs and ExternalName targets", () => {
    const lb = obj("lb", { spec: { type: "LoadBalancer", externalIPs: ["1.2.3.4"] }, status: { loadBalancer: { ingress: [{ ip: "203.0.113.7" }, { hostname: "lb.example.com" }] } } });
    expect(externalAddresses(lb)).toEqual(["203.0.113.7", "lb.example.com", "1.2.3.4"]);
    expect(externalAddresses(obj("ext", { spec: { type: "ExternalName", externalName: "db.example.com" } }))).toEqual(["db.example.com"]);
    expect(externalAddresses(obj("plain", { spec: { type: "ClusterIP" } }))).toEqual([]);
  });

  it("files headless Services last when sorted by cluster IP", () => {
    const rows = [obj("h", { spec: { clusterIP: "None" } }), obj("b", { spec: { clusterIP: "10.43.12.5" } }), obj("a", { spec: { clusterIP: "10.43.0.1" } })].map(row);
    expect(names(sortRows(rows, { column: "clusterIP", dir: "asc" }, columns("services")))).toEqual(["a", "b", "h"]);
  });

  it("writes a selector the list filter understands", () => {
    expect(labelsText({ app: "web", tier: "api" })).toBe("app=web, tier=api");
    expect(labelsText({ app: "web", tier: "api" }, ",")).toBe("app=web,tier=api");
    expect(labelsText({})).toBe("");
  });
});

describe("endpoint counts", () => {
  const slice = (name: string, svc: string | undefined, endpoints: unknown[], addressType = "IPv4", namespace = "demo") =>
    obj(name, { addressType, endpoints }, { namespace, labels: svc ? { "kubernetes.io/service-name": svc } : {} });

  it("counts ready endpoints, unknown readiness as ready", () => {
    expect(sliceEndpoints(slice("s", "web", [{ conditions: { ready: true } }, { conditions: {} }, { conditions: { ready: false } }]))).toEqual({ ready: 2, total: 3 });
    expect(sliceEndpoints(slice("s", "web", []))).toEqual({ ready: 0, total: 0 });
  });

  it("adds up a Service's slices and ignores slices without a Service", () => {
    const counts = endpointCounts([
      slice("web-1", "web", [{ conditions: { ready: true } }, { conditions: { ready: true } }]),
      slice("web-2", "web", [{ conditions: { ready: false } }]),
      slice("api-1", "api", [{ conditions: { ready: true } }], "IPv4", "other"),
      slice("orphan", undefined, [{ conditions: { ready: true } }]),
    ]);
    expect(counts.get("demo/web")).toEqual({ ready: 2, total: 3 });
    expect(counts.get("other/api")).toEqual({ ready: 1, total: 1 });
    expect(counts.size).toBe(2);
  });

  it("counts a dual-stack Service's pods once", () => {
    const eps = [{ conditions: { ready: true } }, { conditions: { ready: true } }];
    const counts = endpointCounts([slice("web-v4", "web", eps, "IPv4"), slice("web-v6", "web", eps, "IPv6")]);
    expect(counts.get("demo/web")).toEqual({ ready: 2, total: 2 });
  });

  it("sorts Services by ready endpoints", () => {
    const data: ListData = { serviceEndpoints: new Map([["demo/a", { ready: 3, total: 3 }], ["demo/b", { ready: 0, total: 2 }]]) };
    const rows = [obj("a"), obj("b"), obj("c")].map(row);
    expect(names(sortRows(rows, { column: "endpoints", dir: "asc" }, columns("services"), data))).toEqual(["b", "a", "c"]);
  });

  it("reads slice ports and addresses", () => {
    const s = obj("s", { ports: [{ name: "http", port: 8080, protocol: "TCP" }, { port: 53, protocol: "UDP" }], endpoints: [{ addresses: ["10.42.0.5"] }, { addresses: ["10.42.0.6", "10.42.0.7"] }] });
    expect(slicePorts(s)).toEqual(["8080/TCP", "53/UDP"]);
    expect(sliceAddresses(s)).toEqual(["10.42.0.5", "10.42.0.6", "10.42.0.7"]);
  });
});

describe("ingresses", () => {
  const ing = obj("shop", {
    spec: {
      ingressClassName: "nginx",
      rules: [
        { host: "shop.example.com", http: { paths: [{ path: "/", backend: { service: { name: "frontend", port: { number: 80 } } } }, { path: "/api", backend: { service: { name: "api", port: { name: "http" } } } }] } },
        { host: "shop.example.com", http: { paths: [{ path: "/static", backend: { resource: { kind: "StorageBucket", name: "assets" } } }] } },
        { http: { paths: [{ backend: { service: { name: "frontend", port: { number: 80 } } } }] } },
      ],
      defaultBackend: { service: { name: "fallback", port: { number: 8080 } } },
    },
  });

  it("takes the class from the spec, then from the old annotation", () => {
    expect(ingressClass(ing)).toEqual({ name: "nginx", fromAnnotation: false });
    expect(ingressClass(obj("old", { spec: {} }, { annotations: { "kubernetes.io/ingress.class": "traefik" } }))).toEqual({ name: "traefik", fromAnnotation: true });
    expect(ingressClass(obj("none", { spec: {} })).name).toBe("");
  });

  it("lists each host once", () => {
    expect(ingressHosts(ing)).toEqual(["shop.example.com"]);
    expect(ingressHosts(obj("x", { spec: { rules: [{ http: {} }] } }))).toEqual([]);
  });

  it("pairs each path with its backend, default backend last", () => {
    expect(ingressRoutes(ing)).toEqual([
      { host: "shop.example.com", path: "/", backend: "frontend:80", service: "frontend" },
      { host: "shop.example.com", path: "/api", backend: "api:http", service: "api" },
      { host: "shop.example.com", path: "/static", backend: "StorageBucket/assets", service: undefined },
      { host: "", path: "/", backend: "frontend:80", service: "frontend" },
      { host: "", path: "", backend: "fallback:8080", service: "fallback" },
    ]);
    expect(backendText(undefined)).toBe("");
  });
});

describe("ingress classes", () => {
  it("names the parameters object", () => {
    expect(parametersRef(obj("c", { spec: { parameters: { apiGroup: "k8s.example.com", kind: "IngressParameters", name: "external-lb" } } }))).toBe("IngressParameters/external-lb");
    expect(parametersRef(obj("c", { spec: {} }))).toBe("");
  });
});

describe("network policies", () => {
  const np = (spec: Record<string, unknown>) => obj("np", { spec: { podSelector: {}, ...spec } });

  it("writes the pod selector as kubectl does", () => {
    expect(selectorText({})).toBe("");
    expect(selectorText({ matchLabels: { app: "redis" } })).toBe("app=redis");
    expect(selectorText({
      matchLabels: { app: "redis" },
      matchExpressions: [
        { key: "role", operator: "In", values: ["primary", "replica"] },
        { key: "env", operator: "NotIn", values: ["dev"] },
        { key: "team", operator: "Exists" },
        { key: "canary", operator: "DoesNotExist" },
      ],
    })).toBe("app=redis, role in (primary,replica), env notin (dev), team, !canary");
  });

  it("works out the policy types when they are left out", () => {
    expect(policyTypes(np({}))).toEqual(["Ingress"]);
    expect(policyTypes(np({ egress: [{ to: [{ ipBlock: { cidr: "10.0.0.0/8" } }] }] }))).toEqual(["Ingress", "Egress"]);
    expect(policyTypes(np({ policyTypes: ["Egress"] }))).toEqual(["Egress"]);
  });

  it("says what each direction allows", () => {
    const denyAll = np({ policyTypes: ["Ingress", "Egress"] });
    expect(ruleSummary(denyAll, "Ingress")).toEqual({ kind: "denyAll" });
    expect(ruleSummary(denyAll, "Egress")).toEqual({ kind: "denyAll" });

    const allowAll = np({ ingress: [{}] });
    expect(ruleSummary(allowAll, "Ingress")).toEqual({ kind: "allowAll" });
    expect(ruleSummary(allowAll, "Egress")).toEqual({ kind: "open" });

    // A rule with ports but no peers allows any source on those ports only.
    const ports = np({ ingress: [{ ports: [{ port: 80 }] }, { from: [{ podSelector: {} }] }] });
    expect(ruleSummary(ports, "Ingress")).toEqual({ kind: "rules", count: 2 });
  });

  it("prints and sorts the summary", () => {
    expect(ruleText({ kind: "open" })).toBe("");
    expect(ruleText({ kind: "denyAll" })).toBe("Deny all");
    expect(ruleText({ kind: "allowAll" })).toBe("Allow all");
    expect(ruleText({ kind: "rules", count: 1 })).toBe("1 rule");
    expect(ruleText({ kind: "rules", count: 3 })).toBe("3 rules");
    const order = [{ kind: "denyAll" }, { kind: "rules", count: 2 }, { kind: "open" }, { kind: "allowAll" }] as const;
    expect([...order].sort((a, b) => ruleSort(a) - ruleSort(b)).map((s) => s.kind)).toEqual(["open", "allowAll", "rules", "denyAll"]);
  });
});
