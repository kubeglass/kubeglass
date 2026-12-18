// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { formatMetricValue, type Hpa, hpaBehavior, hpaConditionOk, hpaConditions, hpaMetrics, proposedReplicas, replicasFor } from "../hpa";

const hpa = (spec: Hpa["spec"], status: Hpa["status"] = {}): Hpa => ({ metadata: { name: "web", namespace: "shop" }, spec, status });

describe("hpaMetrics", () => {
  it("pairs each metric with its reading by what it measures, not by position", () => {
    const h = hpa(
      {
        maxReplicas: 10,
        metrics: [
          { type: "Resource", resource: { name: "cpu", target: { type: "Utilization", averageUtilization: 50 } } },
          { type: "Resource", resource: { name: "memory", target: { type: "AverageValue", averageValue: "256Mi" } } },
        ],
      },
      {
        currentReplicas: 4,
        currentMetrics: [
          { type: "Resource", resource: { name: "memory", current: { averageValue: "128Mi", averageUtilization: 40 } } },
          { type: "Resource", resource: { name: "cpu", current: { averageUtilization: 100, averageValue: "500m" } } },
        ],
      },
    );
    const [cpu, mem] = hpaMetrics(h);
    expect(cpu).toMatchObject({ name: "cpu", targetType: "Utilization", target: 50, current: 100, ratio: 2, wants: 8 });
    expect(mem).toMatchObject({ name: "memory", targetType: "AverageValue", target: "256Mi", current: "128Mi", ratio: 0.5, wants: 2 });
    expect(proposedReplicas(h)).toBe(8);
  });

  it("reads every metric type", () => {
    const h = hpa(
      {
        minReplicas: 2,
        maxReplicas: 20,
        metrics: [
          { type: "ContainerResource", containerResource: { name: "cpu", container: "app", target: { type: "Utilization", averageUtilization: 60 } } },
          { type: "Pods", pods: { metric: { name: "requests_per_second" }, target: { type: "AverageValue", averageValue: "100" } } },
          { type: "Object", object: { describedObject: { apiVersion: "networking.k8s.io/v1", kind: "Ingress", name: "main" }, metric: { name: "requests" }, target: { type: "Value", value: "2k" } } },
          { type: "External", external: { metric: { name: "queue_depth", selector: { matchLabels: { queue: "jobs" } } }, target: { type: "AverageValue", averageValue: "30" } } },
        ],
      },
      {
        currentReplicas: 3,
        currentMetrics: [
          { type: "ContainerResource", containerResource: { name: "cpu", container: "app", current: { averageUtilization: 63 } } },
          { type: "Pods", pods: { metric: { name: "requests_per_second" }, current: { averageValue: "150" } } },
          { type: "Object", object: { describedObject: { kind: "Ingress", name: "main" }, metric: { name: "requests" }, current: { value: "1500" } } },
          { type: "External", external: { metric: { name: "queue_depth", selector: { matchLabels: { queue: "jobs" } } }, current: { averageValue: "50" } } },
        ],
      },
    );
    const m = hpaMetrics(h);
    expect(m.map((x) => [x.type, x.name, x.wants])).toEqual([
      // 63/60 is within the 10% tolerance: no change.
      ["ContainerResource", "cpu", 3],
      ["Pods", "requests_per_second", 5],
      ["Object", "requests", 3],
      ["External", "queue_depth", 5],
    ]);
    expect(m[0]!.container).toBe("app");
    expect(m[2]!.object?.name).toBe("main");
    expect(m[3]!.selector).toEqual({ matchLabels: { queue: "jobs" } });
  });

  it("has no reading or proposal when the metric can't be read", () => {
    const h = hpa({ maxReplicas: 6, metrics: [{ type: "Resource", resource: { name: "cpu", target: { averageUtilization: 70 } } }] }, { currentReplicas: 2, currentMetrics: [] });
    const [cpu] = hpaMetrics(h);
    expect(cpu).toMatchObject({ targetType: "Utilization", current: undefined, ratio: undefined, wants: undefined });
    expect(proposedReplicas(h)).toBeUndefined();
  });

  it("reads autoscaling/v1's CPU target, and 80% CPU when nothing is set", () => {
    const v1 = hpa({ maxReplicas: 5, targetCPUUtilizationPercentage: 60 }, { currentReplicas: 2, currentCPUUtilizationPercentage: 90 });
    expect(hpaMetrics(v1)).toEqual([expect.objectContaining({ type: "Resource", name: "cpu", target: 60, current: 90, wants: 3 })]);
    expect(hpaMetrics(v1)[0]!.isDefault).toBeUndefined();
    const bare = hpa({ maxReplicas: 5 }, { currentReplicas: 1 });
    expect(hpaMetrics(bare)).toEqual([expect.objectContaining({ name: "cpu", target: 80, isDefault: true })]);
  });

  it("keeps the proposal between min and max", () => {
    const h = hpa({ minReplicas: 3, maxReplicas: 5, metrics: [{ type: "Resource", resource: { name: "cpu", target: { averageUtilization: 50 } } }] }, { currentReplicas: 4, currentMetrics: [{ type: "Resource", resource: { name: "cpu", current: { averageUtilization: 200 } } }] });
    expect(hpaMetrics(h)[0]!.wants).toBe(16);
    expect(proposedReplicas(h)).toBe(5);
    const low = hpa({ minReplicas: 3, maxReplicas: 5, metrics: [{ type: "Resource", resource: { name: "cpu", target: { averageUtilization: 50 } } }] }, { currentReplicas: 4, currentMetrics: [{ type: "Resource", resource: { name: "cpu", current: { averageUtilization: 5 } } }] });
    expect(proposedReplicas(low)).toBe(3);
  });
});

describe("replicasFor", () => {
  it("rounds up and holds within the tolerance", () => {
    expect(replicasFor(3, 1.05)).toBe(3);
    expect(replicasFor(3, 1.2)).toBe(4);
    expect(replicasFor(10, 0.5)).toBe(5);
    expect(replicasFor(3, 1.05, { up: 0.01, down: 0.1 })).toBe(4);
  });

  it("brings a target back from zero only on object and external metrics", () => {
    expect(replicasFor(0, 2.4, undefined, "External")).toBe(3);
    expect(replicasFor(0, 2.4, undefined, "Resource")).toBeUndefined();
  });
});

describe("formatMetricValue", () => {
  it("prints CPU with its unit, memory in Mi and Gi, and other values as written", () => {
    expect(formatMetricValue({ type: "Resource", name: "cpu", targetType: "AverageValue" }, "1500m")).toBe("1.5 cores");
    expect(formatMetricValue({ type: "Resource", name: "memory", targetType: "AverageValue" }, "134217728")).toBe("128Mi");
    expect(formatMetricValue({ type: "Resource", name: "cpu", targetType: "Utilization" }, 70)).toBe("70%");
    expect(formatMetricValue({ type: "External", name: "queue", targetType: "Value" }, "1500m")).toBe("1500m");
    expect(formatMetricValue({ type: "External", name: "queue", targetType: "Value" }, undefined)).toBe("");
  });

  // A 2000Mi target read 2Gi, another amount; the reading is usage, in whole Mi as kubectl top prints it.
  it("writes a memory target as the spec does and a reading in whole Mi", () => {
    const memory = { type: "Resource", name: "memory", targetType: "AverageValue" } as const;
    expect(formatMetricValue(memory, "2000Mi")).toBe("2000Mi");
    expect(formatMetricValue(memory, "1G")).toBe("1G");
    expect(formatMetricValue(memory, String(1065 * 2 ** 20), "current")).toBe("1065Mi");
  });
});

describe("hpaBehavior", () => {
  it("fills in Kubernetes' defaults when the spec has none", () => {
    const b = hpaBehavior(hpa({ maxReplicas: 3 }));
    expect(b.up).toMatchObject({ window: 0, select: "Max", isDefault: true });
    expect(b.up.policies).toEqual([{ type: "Pods", value: 4, periodSeconds: 15 }, { type: "Percent", value: 100, periodSeconds: 15 }]);
    expect(b.down).toMatchObject({ window: 300, select: "Max", isDefault: true, tolerance: 0.1 });
  });

  it("takes the spec's rules, and the defaults for what they leave out", () => {
    const b = hpaBehavior(hpa({
      maxReplicas: 3,
      behavior: { scaleDown: { stabilizationWindowSeconds: 60, policies: [{ type: "Pods", value: 1, periodSeconds: 60 }], tolerance: "0.05" }, scaleUp: { selectPolicy: "Disabled" } },
    }));
    expect(b.down).toEqual({ window: 60, select: "Max", policies: [{ type: "Pods", value: 1, periodSeconds: 60 }], tolerance: 0.05, isDefault: false });
    expect(b.up).toMatchObject({ window: 0, select: "Disabled", isDefault: false });
  });
});

describe("hpaConditions", () => {
  it("orders them as people read them and knows which way is good", () => {
    const h = hpa({ maxReplicas: 3 }, {
      conditions: [
        { type: "ScalingLimited", status: "True", reason: "TooManyReplicas" },
        { type: "ScalingActive", status: "False", reason: "FailedGetResourceMetric" },
        { type: "AbleToScale", status: "True", reason: "ReadyForNewScale" },
      ],
    });
    const cs = hpaConditions(h);
    expect(cs.map((c) => c.type)).toEqual(["AbleToScale", "ScalingActive", "ScalingLimited"]);
    expect(cs.map(hpaConditionOk)).toEqual([true, false, false]);
    expect(hpaConditionOk({ type: "ScalingActive", status: "False", reason: "ScalingDisabled" })).toBe(true);
    expect(hpaConditionOk({ type: "ScalingLimited", status: "False" })).toBe(true);
    // At the minimum because the load is low: as it should be.
    expect(hpaConditionOk({ type: "ScalingLimited", status: "True", reason: "TooFewReplicas" })).toBe(true);
  });
});
