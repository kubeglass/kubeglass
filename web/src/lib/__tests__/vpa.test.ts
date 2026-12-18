// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { containerPolicy, currentRequests, formatResource, recommendationRows, type Vpa, vpaConditionOk, vpaMode } from "../vpa";

const vpa: Vpa = {
  metadata: { name: "web", namespace: "shop" },
  spec: {
    targetRef: { apiVersion: "apps/v1", kind: "Deployment", name: "web" },
    resourcePolicy: { containerPolicies: [{ containerName: "*", maxAllowed: { cpu: "1" } }, { containerName: "sidecar", mode: "Off" }] },
  },
  status: {
    recommendation: {
      containerRecommendations: [
        { containerName: "app", lowerBound: { cpu: "180m", memory: "90Mi" }, target: { cpu: "1", memory: "96Mi" }, uncappedTarget: { cpu: "1500m", memory: "96Mi" }, upperBound: { cpu: "2", memory: "100Mi" } },
      ],
    },
  },
};

const target = {
  spec: {
    selector: { matchLabels: { app: "web" } },
    template: { spec: { containers: [{ name: "app", resources: { requests: { cpu: "100m", memory: "256Mi" } } }] } },
  },
};

const pod = (cpu: string, labels = { app: "web" }, phase = "Running") => ({
  metadata: { namespace: "shop", labels },
  spec: { containers: [{ name: "app", resources: { requests: { cpu, memory: "128Mi" } } }] },
  status: { phase },
});

describe("vpa", () => {
  it("reads the mode, Auto by default, and each container's policy", () => {
    expect(vpaMode(vpa)).toBe("Auto");
    expect(vpaMode({ spec: { updatePolicy: { updateMode: "Off" } } })).toBe("Off");
    expect(containerPolicy(vpa, "sidecar")?.mode).toBe("Off");
    expect(containerPolicy(vpa, "app")?.maxAllowed).toEqual({ cpu: "1" });
  });

  it("takes the running pods' requests, which the VPA may have changed, over the template's", () => {
    const fromPods = currentRequests(target, [pod("200m"), pod("200m"), pod("300m"), pod("1", { app: "other" }), pod("5", { app: "web" }, "Succeeded")], "shop");
    expect(fromPods).toEqual({ requests: { app: { cpu: "200m", memory: "128Mi" } }, from: "pods", varies: ["app"] });
    expect(currentRequests(target, [], "shop")).toEqual({ requests: { app: { cpu: "100m", memory: "256Mi" } }, from: "template", varies: [] });
    expect(currentRequests(undefined, [], "shop").from).toBe("none");
  });

  it("puts each request against the recommendation's bounds", () => {
    const rows = recommendationRows(vpa, currentRequests(target, [], "shop"));
    expect(rows).toEqual([
      { container: "app", resource: "cpu", current: "100m", lower: "180m", target: "1", upper: "2", uncapped: "1500m", fit: "under" },
      { container: "app", resource: "memory", current: "256Mi", lower: "90Mi", target: "96Mi", upper: "100Mi", fit: "over" },
    ]);
    const unset = recommendationRows(vpa, { requests: { app: {} }, from: "template", varies: [] });
    expect(unset.map((r) => r.fit)).toEqual(["unset", "unset"]);
    expect(recommendationRows(vpa, { requests: {}, from: "none", varies: [] }).map((r) => r.fit)).toEqual(["unknown", "unknown"]);
  });

  it("prints CPU in cores and memory in bytes", () => {
    expect(formatResource("cpu", "1500m")).toBe("1.5 cores");
    expect(formatResource("cpu", "25m")).toBe("25m");
    expect(formatResource("memory", "262144k")).toBe("250Mi");
    expect(formatResource("memory", undefined)).toBe("");
  });

  it("knows which way each condition is good", () => {
    expect(vpaConditionOk({ type: "RecommendationProvided", status: "True" })).toBe(true);
    expect(vpaConditionOk({ type: "RecommendationProvided", status: "False" })).toBe(false);
    expect(vpaConditionOk({ type: "LowConfidence", status: "True" })).toBe(false);
    expect(vpaConditionOk({ type: "NoPodsMatched", status: "False" })).toBe(true);
  });
});
