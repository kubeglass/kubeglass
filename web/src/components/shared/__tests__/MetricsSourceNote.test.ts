// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { metricsSourceText } from "@/components/shared/MetricsSourceNote";

const prom = (containerMetrics: boolean, nodeMetrics: boolean) => ({ location: "kg-monitoring-test/prometheus", containerMetrics, nodeMetrics });

describe("metricsSourceText", () => {
  it("names Prometheus when it has everything", () => {
    expect(metricsSourceText({ pods: "prometheus", nodes: "prometheus", prometheus: prom(true, true), historyHours: 24 }))
      .toBe("Usage from Prometheus at kg-monitoring-test/prometheus.");
  });

  it("says node usage comes from metrics-server without node-exporter", () => {
    expect(metricsSourceText({ pods: "prometheus", nodes: "metrics-server", prometheus: prom(true, false), historyHours: 24 }))
      .toBe("Usage from Prometheus at kg-monitoring-test/prometheus; node usage from metrics-server, history kept by KubeGlass for 24 h.");
  });

  it("says a Prometheus without container or node metrics answers queries only", () => {
    expect(metricsSourceText({ pods: "metrics-server", nodes: "metrics-server", prometheus: prom(false, false), historyHours: 24 }))
      .toBe("Usage from metrics-server, history kept by KubeGlass for 24 h. Prometheus at kg-monitoring-test/prometheus has no container or node metrics, so it answers queries only.");
  });

  it("names metrics-server alone, and Prometheus without where it is for users who can't query it", () => {
    expect(metricsSourceText({ pods: "metrics-server", nodes: "metrics-server", historyHours: 24 }))
      .toBe("Usage from metrics-server, history kept by KubeGlass for 24 h.");
    expect(metricsSourceText({ pods: "prometheus", nodes: "prometheus", historyHours: 24 })).toBe("Usage from Prometheus.");
    expect(metricsSourceText({ pods: "metrics-server", nodes: "prometheus", historyHours: 24 }))
      .toBe("Usage from metrics-server, history kept by KubeGlass for 24 h; node usage from Prometheus.");
  });

  it("says when there is no usage at all", () => {
    expect(metricsSourceText({ pods: "", nodes: "", historyHours: 24 })).toBe("No usage: the cluster has no metrics-server and KubeGlass found no Prometheus.");
    expect(metricsSourceText({ pods: "", nodes: "", prometheus: prom(false, false), historyHours: 24 }))
      .toBe("No usage: the cluster has no metrics-server and Prometheus at kg-monitoring-test/prometheus has no container metrics.");
  });
});
