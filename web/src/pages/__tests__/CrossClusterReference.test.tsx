// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { ReferenceResult } from "@/pages/CrossClusterPage";
import type { DriftItem, DriftReport } from "@/types/kubernetes";

const report = (items: DriftItem[], errors: DriftReport["errors"]): DriftReport => ({
  referenceContext: "ref",
  targetContexts: ["empty", "dead"],
  generatedAt: "2026-10-15T00:00:00Z",
  summary: { driftedResources: items.length, criticalCount: items.length, warningCount: 0, infoCount: 0, totalClusters: 2 },
  items,
  errors,
});

const missing: DriftItem = {
  resource: { group: "", version: "v1", kind: "ConfigMap", name: "app-config", namespace: "shop" },
  severity: "critical",
  sourceCluster: "ref",
  targetCluster: "empty",
  differences: [],
  presentInSource: true,
  presentInTarget: false,
};

const show = (r: DriftReport) => render(<MemoryRouter><ReferenceResult report={r} /></MemoryRouter>);

describe("ReferenceResult", () => {
  it("says every target matches only when every list answered", () => {
    show(report([], []));
    expect(screen.getByText("Every target cluster matches the reference.")).toBeTruthy();
  });

  it("doesn't say every target matches when a target gave nothing, and says why", () => {
    show(report([], [
      { cluster: "dead", reference: false, reason: "no_answer" },
      { cluster: "empty", reference: false, kind: "ConfigMap", namespace: "shop", reason: "forbidden", message: "configmaps is forbidden" },
    ]));
    expect(screen.queryByText("Every target cluster matches the reference.")).toBeNull();
    expect(screen.getByText("What could be compared matches the reference.")).toBeTruthy();
    const list = screen.getByRole("list", { name: "Not compared" });
    expect(list.textContent).toContain("dead didn't answer, so nothing in it was compared.");
    expect(list.textContent).toContain("empty doesn't let you list ConfigMap objects in shop, so they weren't compared.");
  });

  it("says nothing could be compared when every target gave nothing for every kind asked", () => {
    show({
      ...report([], [
        { cluster: "dead", reference: false, reason: "no_answer" },
        { cluster: "empty", reference: false, kind: "ConfigMap", resource: "v1/configmaps", reason: "forbidden", message: "configmaps is forbidden" },
      ]),
      resources: ["v1/configmaps"],
    });
    expect(screen.queryByText("What could be compared matches the reference.")).toBeNull();
    expect(screen.getByText("Nothing could be compared.")).toBeTruthy();
  });

  it("lists an object a target lacks as missing", () => {
    show(report([missing], []));
    expect(screen.getByText("Missing")).toBeTruthy();
    expect(screen.getByText("app-config")).toBeTruthy();
  });
});
