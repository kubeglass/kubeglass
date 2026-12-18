// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import type { UpgradeReadinessReport } from "@/hooks/operations/useUpgradeReadiness";

const mockUseUpgradeReadiness = vi.fn();
vi.mock("@/hooks/operations/useUpgradeReadiness", async (orig) => ({
  ...(await orig<object>()),
  useUpgradeReadiness: () => mockUseUpgradeReadiness(),
}));
vi.mock("@/components/shared/PageScaffold", () => ({
  PageScaffold: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

import ClusterUpgradePage from "@/pages/ClusterUpgradePage";

const report = (over: Partial<UpgradeReadinessReport> = {}): UpgradeReadinessReport => ({
  controlPlaneVersion: "v1.35.0",
  latestStable: "1.37",
  upgradeAvailable: true,
  targetVersion: "1.36",
  usageKnown: true,
  nodes: [{ name: "n1", kubeletVersion: "v1.33.0", osImage: "Ubuntu", arch: "arm64", containerRuntime: "containerd", skew: 2, skewOK: true, skewOKAfterUpgrade: false }],
  deprecatedApis: [{ group: "flowcontrol.apiserver.k8s.io", version: "v1beta3", resource: "flowschemas", kind: "FlowSchema", removedIn: "1.32", replacement: "flowcontrol.apiserver.k8s.io/v1", removedByTarget: true, requested: true }],
  checks: [
    { id: "node-skew", title: "Node version skew", status: "pass", detail: "ok" },
    { id: "deprecated-apis", title: "Deprecated API versions", status: "fail", detail: "1 removed API still in use" },
  ],
  ...over,
});

const show = (r: UpgradeReadinessReport) => {
  mockUseUpgradeReadiness.mockReturnValue({ data: r, isLoading: false, isError: false, error: null, refetch: vi.fn() });
  render(<ClusterUpgradePage />);
};

describe("ClusterUpgradePage", () => {
  it("leads with what blocks the upgrade, worst check first", () => {
    show(report());
    expect(screen.getByRole("status")).toHaveTextContent("1 thing to fix before upgrading from 1.35 to 1.36");
    const checks = screen.getByRole("region", { name: "Checklist" });
    expect(within(checks).getAllByRole("listitem")[0]).toHaveTextContent("Deprecated API versions");
  });

  it("counts only failed checks as blockers: being far behind is a warning to look at", () => {
    show(report({ controlPlaneVersion: "v1.32.4", targetVersion: "1.33", deprecatedApis: [], checks: [
      { id: "cp-version", title: "Control plane version", status: "warn", detail: "Running v1.32.4, more than 2 minor versions behind 1.37." },
      { id: "deprecated-apis", title: "Deprecated API versions", status: "warn", detail: "in use, removed later" },
      { id: "node-skew", title: "Node version skew", status: "pass", detail: "ok" },
      { id: "etcd-backup", title: "etcd backup", status: "info", detail: "snapshot" },
    ] }));
    const verdict = screen.getByRole("status");
    expect(verdict).toHaveTextContent("Nothing blocks the upgrade from 1.32 to 1.33. 2 things to look at first.");
    expect(verdict).not.toHaveClass("text-status-error");
  });

  it("says which removed APIs are still used and what to use instead", () => {
    show(report());
    const row = screen.getByText("FlowSchema").closest("tr")!;
    expect(row).toHaveTextContent("Removed in 1.32");
    expect(row).toHaveTextContent("flowcontrol.apiserver.k8s.io/v1");
    expect(row).toHaveTextContent("In use");
  });

  it("explains when usage can't be read", () => {
    show(report({ usageKnown: false }));
    expect(screen.getByText(/Can't tell which of these are still used/)).toBeInTheDocument();
  });

  it("shows how far each kubelet is behind, now and after the upgrade", () => {
    show(report());
    const row = screen.getByText("n1").closest("tr")!;
    expect(row).toHaveTextContent("2 behind");
    expect(row).toHaveTextContent("Too far behind");
  });

  it("words a check's detail from the parts the server sends, and keeps its English without them", () => {
    show(report({ checks: [
      { id: "node-skew", title: "Node version skew", status: "fail", detail: "server English", detailParts: [
        { code: "skew-after", params: { count: "7", total: "9", max: "3", target: "1.36", names: "n1, n2, n3, n4, n5", more: "2" } },
      ] },
      { id: "deprecated-apis", title: "Deprecated API versions", status: "pass", detail: "server English too", detailParts: [
        { code: "apis-none", params: { target: "1.36" } },
        { code: "apis-kept", params: { names: "endpoints.v1", more: "0" } },
      ] },
      { id: "future", title: "Something new", status: "info", detail: "English from a newer server", detailParts: [{ code: "unknown-code" }] },
    ] }));
    const checks = screen.getByRole("region", { name: "Checklist" });
    expect(checks).toHaveTextContent("7 of 9 nodes would be more than 3 minor versions behind 1.36. Upgrade their kubelets before the control plane: n1, n2, n3, n4, n5 and 2 more.");
    expect(checks).toHaveTextContent("Nothing this cluster serves is removed in 1.36. Still requested though deprecated, with no removal planned: endpoints.v1.");
    expect(checks).toHaveTextContent("English from a newer server");
    expect(checks).not.toHaveTextContent("server English");
  });

  it("handles a payload with nothing in it", () => {
    show(report({ nodes: [], deprecatedApis: [], checks: [], targetVersion: undefined }));
    expect(screen.getByRole("status")).toHaveTextContent("1.35 is the latest");
    expect(screen.getByText(/No node data/)).toBeInTheDocument();
  });
});
