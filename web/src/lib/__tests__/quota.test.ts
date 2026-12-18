// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { formatQuotaAmount, limitTables, quotaGroup, quotaScopes, quotaUnit, requiredByQuota } from "../quota";

describe("quota resources", () => {
  it("groups them into compute, storage and object counts", () => {
    expect(["requests.cpu", "limits.memory", "cpu", "hugepages-2Mi", "requests.ephemeral-storage", "requests.nvidia.com/gpu"].map(quotaGroup)).toEqual(Array(6).fill("compute"));
    expect(["requests.storage", "persistentvolumeclaims", "gold.storageclass.storage.k8s.io/requests.storage"].map(quotaGroup)).toEqual(Array(3).fill("storage"));
    expect(["pods", "services.loadbalancers", "count/deployments.apps", "configmaps"].map(quotaGroup)).toEqual(Array(4).fill("objects"));
  });

  it("prints CPU in cores, memory and storage in bytes, and counts as numbers", () => {
    expect(quotaUnit("limits.cpu")).toBe("cores");
    expect(quotaUnit("gold.storageclass.storage.k8s.io/requests.storage")).toBe("bytes");
    expect(quotaUnit("gold.storageclass.storage.k8s.io/persistentvolumeclaims")).toBe("count");
    expect(formatQuotaAmount("requests.cpu", "1300m")).toBe("1.3 cores");
    expect(formatQuotaAmount("requests.cpu", "16")).toBe("16 cores");
    expect(formatQuotaAmount("limits.cpu", "250m")).toBe("250m");
    expect(formatQuotaAmount("requests.memory", "1664Mi")).toBe("1664Mi");
    expect(formatQuotaAmount("requests.memory", "32Gi")).toBe("32Gi");
    expect(formatQuotaAmount("requests.storage", "0")).toBe("0");
    expect(formatQuotaAmount("pods", "13")).toBe("13");
    expect(formatQuotaAmount("requests.nvidia.com/gpu", "lots")).toBe("lots");
  });

  it("reads scopes and scope selectors", () => {
    expect(quotaScopes({ spec: { scopes: ["BestEffort"], scopeSelector: { matchExpressions: [{ scopeName: "PriorityClass", operator: "In", values: ["high"] }] } } })).toEqual([
      { name: "BestEffort", operator: undefined, values: [] },
      { name: "PriorityClass", operator: "In", values: ["high"] },
    ]);
  });
});

describe("requiredByQuota", () => {
  it("names the requests and limits every pod must set, and the LimitRange that fills them in", () => {
    const hard = { "requests.cpu": "4", "limits.memory": "8Gi", pods: "10" };
    expect(requiredByQuota(hard, [])).toEqual([{ field: "requests.cpu", coveredBy: undefined }, { field: "limits.memory", coveredBy: undefined }]);
    const lr = { metadata: { name: "defaults" }, spec: { limits: [{ type: "Container", defaultRequest: { cpu: "100m" }, default: { memory: "256Mi" } }] } };
    expect(requiredByQuota(hard, [lr])).toEqual([{ field: "requests.cpu", coveredBy: "defaults" }, { field: "limits.memory", coveredBy: "defaults" }]);
    // A default request doesn't set a limit; a Pod-type rule sets no defaults.
    const requestOnly = { metadata: { name: "req" }, spec: { limits: [{ type: "Container", defaultRequest: { memory: "64Mi" } }, { type: "Pod", default: { memory: "1Gi" } }] } };
    expect(requiredByQuota({ "limits.memory": "1Gi" }, [requestOnly])).toEqual([{ field: "limits.memory", coveredBy: undefined }]);
    expect(requiredByQuota({ cpu: "2" }, [])).toEqual([{ field: "requests.cpu", coveredBy: undefined }]);
    expect(requiredByQuota({ pods: "5" }, [])).toEqual([]);
  });
});

describe("limitTables", () => {
  it("makes one table per type, each a row per resource", () => {
    const tables = limitTables({
      spec: {
        limits: [
          { type: "PersistentVolumeClaim", min: { storage: "1Gi" }, max: { storage: "100Gi" } },
          { type: "Container", default: { cpu: "500m", memory: "512Mi" }, defaultRequest: { cpu: "100m" }, max: { cpu: "4" }, maxLimitRequestRatio: { cpu: "10" } },
          { type: "Pod", max: { memory: "16Gi" } },
        ],
      },
    });
    expect(tables.map((x) => x.type)).toEqual(["Container", "Pod", "PersistentVolumeClaim"]);
    expect(tables[0]!.rows).toEqual([
      { resource: "cpu", values: { max: "4", defaultRequest: "100m", default: "500m", maxLimitRequestRatio: "10" } },
      { resource: "memory", values: { default: "512Mi" } },
    ]);
    expect(tables[2]!.rows).toEqual([{ resource: "storage", values: { min: "1Gi", max: "100Gi" } }]);
  });
});
