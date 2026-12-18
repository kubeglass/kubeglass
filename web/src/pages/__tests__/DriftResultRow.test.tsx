// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import type { DriftScanResult } from "@/types/inventory";

import { ResultRow } from "../govern/DriftPage";

const result: DriftScanResult = {
  id: "r1", timestamp: "2026-10-12T10:00:00Z", referenceCluster: "ref", targetClusters: ["good", "gone"],
  findings: [], summary: { critical: 0, warning: 0, info: 0, totalResources: 0, totalClusters: 1 },
  unscanned: [{ cluster: "gone", reason: "there was no time left to scan it; run the scan again" }],
};

describe("ResultRow", () => {
  // A target the scan had no time for has no findings: that isn't "no drift".
  it("says in its header, closed, that targets weren't scanned", () => {
    render(<MemoryRouter><ResultRow result={result} isExpanded={false} onToggle={() => {}} /></MemoryRouter>);
    expect(screen.getByRole("button")).toHaveTextContent("1 not fully compared");
  });

  // The detectors name Helm releases and GitOps applications by their own
  // ids, which no kind resolves, so no finding ever opened anything.
  it("opens a Helm release or GitOps application on the cluster that has it", () => {
    const finding = (resource: string, name: string, type: "changed" | "removed", target = "staging") => ({
      resource, name, namespace: "shop", severity: "warning" as const, sourceCluster: "prod", targetCluster: target,
      differences: [{ path: type === "removed" ? "presence" : "chartVersion", type, sourceValue: "1.2.0", targetValue: "1.1.0" }],
    });
    const drifted: DriftScanResult = {
      ...result, unscanned: [],
      findings: [
        finding("helm-release", "web", "changed"),
        finding("helm-release", "api", "removed"),
        finding("gitops-app", "shop", "changed"),
        finding("kubernetes-version", "cluster-version", "changed"),
      ],
    };
    render(<MemoryRouter><ResultRow result={drifted} isExpanded onToggle={() => {}} /></MemoryRouter>);
    expect(screen.getByRole("link", { name: "Open web in staging" })).toHaveAttribute("href", "/apps?tab=helm&release=shop%2Fweb&ctx=staging");
    // Missing on the target: the reference cluster has it.
    expect(screen.getByRole("link", { name: "Open api in prod" })).toHaveAttribute("href", "/apps?tab=helm&release=shop%2Fapi&ctx=prod");
    expect(screen.getByRole("link", { name: "Open shop in staging" })).toHaveAttribute("href", "/apps?tab=gitops&q=shop&ctx=staging");
    expect(screen.getAllByRole("link")).toHaveLength(3);
  });

  it("names what a finding is about and how it differs in words, not the detector's ids", () => {
    const drifted: DriftScanResult = {
      ...result, unscanned: [],
      findings: [
        { resource: "helm-release", name: "web", namespace: "shop", severity: "warning", sourceCluster: "prod", targetCluster: "staging", differences: [{ path: "chartVersion", type: "changed" }] },
        { resource: "operators.coreos.com/v1alpha1/clusterserviceversions", name: "etcd", severity: "warning", sourceCluster: "prod", targetCluster: "staging", differences: [{ path: "presence", type: "removed" }] },
      ],
    };
    render(<MemoryRouter><ResultRow result={drifted} isExpanded onToggle={() => {}} /></MemoryRouter>);
    expect(screen.getByText("Helm release")).toBeInTheDocument();
    expect(screen.getByText("Operator")).toBeInTheDocument();
    expect(screen.queryByText("helm-release")).toBeNull();
    expect(screen.getByText("Changed")).toBeInTheDocument();
    expect(screen.getByText("Removed")).toBeInTheDocument();
  });

  it("names the clusters a scan didn't scan or compare in full, and why", () => {
    render(<MemoryRouter><ResultRow result={result} isExpanded onToggle={() => {}} /></MemoryRouter>);
    const note = screen.getByRole("note");
    expect(note).toHaveTextContent("1 cluster wasn't compared in full:");
    expect(note).toHaveTextContent("gone: there was no time left to scan it; run the scan again");
  });
});
