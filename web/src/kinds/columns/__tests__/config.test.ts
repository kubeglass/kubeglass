// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { sortRows } from "@/components/resource-list/listState";
import { quantityValue } from "@/lib/quantity";

import type { KubeObject, Row } from "../../types";
import { CONFIG_EXTRAS, dataKeys, limitText, pdbHealthy, quotaUsage, secretTypeLabel } from "../config";

const obj = (fields: Record<string, unknown>, name = "x"): KubeObject => ({ metadata: { name, namespace: "ns", uid: name }, ...fields });

describe("quantityValue", () => {
  it.each([
    ["500m", 0.5],
    ["2", 2],
    ["1.5", 1.5],
    ["1Gi", 2 ** 30],
    ["512Mi", 512 * 2 ** 20],
    ["1k", 1000],
    ["1M", 1e6],
    ["1e3", 1000],
    [" 10 ", 10],
  ])("%s is %d", (q, want) => {
    expect(quantityValue(q)).toBeCloseTo(want);
  });

  it("keeps numbers and rejects what isn't a quantity", () => {
    expect(quantityValue(3)).toBe(3);
    expect(quantityValue("lots")).toBeUndefined();
    expect(quantityValue("1Zi")).toBeUndefined();
    expect(quantityValue(undefined)).toBeUndefined();
  });
});

describe("quotaUsage", () => {
  const quota = obj({
    spec: { hard: { pods: "10" } },
    status: {
      hard: { "requests.cpu": "2", "requests.memory": "4Gi", pods: "10", "services.loadbalancers": "0", configmaps: "5" },
      used: { "requests.cpu": "1500m", "requests.memory": "1Gi", pods: "10", "services.loadbalancers": "0" },
    },
  });

  it("puts the most used resource first", () => {
    expect(quotaUsage(quota).map((u) => u.resource)).toEqual(["pods", "requests.cpu", "requests.memory", "configmaps", "services.loadbalancers"]);
  });

  it("works out the share of each and treats missing use as zero", () => {
    const byName = Object.fromEntries(quotaUsage(quota).map((u) => [u.resource, u]));
    expect(byName.pods!.ratio).toBe(1);
    expect(byName["requests.cpu"]!.ratio).toBeCloseTo(0.75);
    expect(byName["requests.memory"]!.ratio).toBeCloseTo(0.25);
    expect(byName.configmaps).toMatchObject({ used: "0", hard: "5", ratio: 0 });
    // A hard limit of zero with nothing used has no meaningful share.
    expect(byName["services.loadbalancers"]!.ratio).toBeUndefined();
  });

  it("reads spec.hard until the quota controller has filled in status", () => {
    expect(quotaUsage(obj({ spec: { hard: { pods: "4" } } }))).toEqual([{ resource: "pods", used: "0", hard: "4", ratio: 0 }]);
  });

  it("sorts quotas worst first by default", () => {
    const rows: Row[] = [
      { obj: obj({ status: { hard: { pods: "10" }, used: { pods: "1" } } }, "low") },
      { obj: obj({}, "empty") },
      { obj: obj({ status: { hard: { pods: "10" }, used: { pods: "9" } } }, "high") },
    ];
    const extras = CONFIG_EXTRAS.resourcequotas!;
    const sorted = sortRows(rows, extras.defaultSort!, extras.columns!);
    expect(sorted.map((r) => r.obj.metadata.name)).toEqual(["high", "low", "empty"]);
  });
});

describe("dataKeys", () => {
  it("counts data and binaryData", () => {
    expect(dataKeys(obj({ data: { a: "1", b: "2" }, binaryData: { c: "AA==" } }))).toEqual(["a", "b", "c"]);
    expect(dataKeys(obj({}))).toEqual([]);
  });
});

describe("secretTypeLabel", () => {
  it("shortens the well-known types and leaves others alone", () => {
    expect(secretTypeLabel("kubernetes.io/tls")).toBe("TLS");
    expect(secretTypeLabel("kubernetes.io/service-account-token")).toBe("Service account token");
    expect(secretTypeLabel("helm.sh/release.v1")).toBe("Helm release");
    expect(secretTypeLabel(undefined)).toBe("Opaque");
    expect(secretTypeLabel("example.com/custom")).toBe("example.com/custom");
  });
});

describe("limitText", () => {
  const lr = obj({
    spec: {
      limits: [
        { type: "Container", default: { cpu: "500m", memory: "512Mi" }, defaultRequest: { cpu: "100m" }, max: { cpu: "2" } },
        { type: "Pod", max: { cpu: "4", memory: "4Gi" } },
        { type: "PersistentVolumeClaim", max: { storage: "10Gi" } },
      ],
    },
  });

  it("names container limits plainly and prefixes the other types", () => {
    expect(limitText(lr, "default")).toBe("cpu 500m, memory 512Mi");
    expect(limitText(lr, "defaultRequest")).toBe("cpu 100m");
    expect(limitText(lr, "max")).toBe("cpu 2 · Pod: cpu 4, memory 4Gi · PVC: storage 10Gi");
    expect(limitText(lr, "min")).toBe("");
  });
});

describe("pdbHealthy", () => {
  it("prefers the server's summary", () => {
    expect(pdbHealthy({ obj: obj({ status: { currentHealthy: 1, desiredHealthy: 2 } }), summary: { tone: "warn", state: "Active", ready: "3/3" } })).toBe("3/3");
    expect(pdbHealthy({ obj: obj({ status: { currentHealthy: 1, desiredHealthy: 2 } }) })).toBe("1/2");
  });
});

describe("priority classes", () => {
  it("sort highest value first by default", () => {
    const rows: Row[] = [obj({ value: 1000 }, "low"), obj({ value: 2000001000 }, "node"), obj({ value: 2000000000 }, "cluster")].map((o) => ({ obj: o }));
    const extras = CONFIG_EXTRAS.priorityclasses!;
    expect(sortRows(rows, extras.defaultSort!, extras.columns!).map((r) => r.obj.metadata.name)).toEqual(["node", "cluster", "low"]);
  });
});
