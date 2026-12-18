// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { rowText } from "@/components/resource-list/listState";
import type { Row } from "@/kinds/types";
import { getDemoResponse } from "@/lib/demo-data";
import { objectSearchTerms, searchWords } from "@/lib/object-search";

const pod = {
  metadata: { name: "web-1", namespace: "shop" },
  spec: { nodeName: "node-2", containers: [{ name: "app", image: "grafana/grafana:12.4.0" }], initContainers: [{ name: "init", image: "busybox:1.36" }] },
  status: { podIP: "10.42.0.17", podIPs: [{ ip: "10.42.0.17" }, { ip: "fd00::17" }], hostIP: "192.168.5.1" },
};

describe("objectSearchTerms", () => {
  it("reads a pod's addresses, node and images", () => {
    expect(objectSearchTerms(pod, "Pod")).toEqual(expect.arrayContaining(["10.42.0.17", "fd00::17", "192.168.5.1", "node-2", "grafana/grafana:12.4.0", "busybox:1.36"]));
  });

  it("reads a Service's addresses but not None", () => {
    const svc = { spec: { clusterIP: "None", clusterIPs: ["None"], externalIPs: ["203.0.113.9"] }, status: { loadBalancer: { ingress: [{ hostname: "lb.example.com" }] } } };
    expect(objectSearchTerms(svc, "Service")).toEqual(["203.0.113.9", "lb.example.com"]);
  });

  it("reads a workload's template images and a node's addresses", () => {
    expect(objectSearchTerms({ spec: { template: { spec: { containers: [{ image: "api:2" }] } } } }, "Deployment")).toEqual(["api:2"]);
    expect(objectSearchTerms({ status: { addresses: [{ type: "InternalIP", address: "10.0.2.15" }, { type: "Hostname", address: "node-1" }] } }, "Node")).toEqual(["10.0.2.15", "node-1"]);
  });
});

describe("list filter text", () => {
  // The pods list shows no IP or image column, and people paste both.
  it("matches a pod by its IP and image though no column shows them", () => {
    const row = { obj: pod, summary: { tone: "ok", state: "Running" } } as unknown as Row;
    const text = rowText(row, [], {}, undefined, "Pod");
    expect(text).toContain("10.42.0.17");
    expect(text).toContain("grafana/grafana:12.4.0");
  });
});

describe("demo search", () => {
  const search = (query: string) => getDemoResponse<{ data: { resource: { kind: string; name: string } }[] }>("/api/v1/search", { method: "POST", body: { query } }).data;

  it("finds a pod by its IP, first", () => {
    const pods = (getDemoResponse<{ data: typeof pod[] }>("/api/v1/pods")).data;
    const ip = pods.find((p) => p.status?.podIP)?.status.podIP ?? "";
    const name = pods.find((p) => p.status?.podIP === ip)?.metadata.name;
    expect(ip).not.toBe("");
    expect(search(ip)[0]?.resource).toMatchObject({ kind: "Pod", name });
  });

  it("finds what carries a key=value label", () => {
    expect(search("app=api-gateway").map((r) => r.resource.kind)).toContain("Deployment");
  });
});

describe("searchWords", () => {
  it("splits labels joined by commas into words, and leaves the rest", () => {
    expect(searchWords("app=web,tier=front")).toBe("app=web tier=front");
    expect(searchWords("  redis app=api,env=prod ")).toBe("redis app=api env=prod");
    expect(searchWords("app=web,shop")).toBe("app=web,shop");
    expect(searchWords("dial tcp 10.42.0.206:8080: connection refused")).toBe("dial tcp 10.42.0.206:8080: connection refused");
  });
});
