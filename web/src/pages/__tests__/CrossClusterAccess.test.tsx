// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import type { CrossClusterRBACDiffResponse } from "@/hooks/operations/useCrossCluster";
import { AccessResult } from "@/pages/CrossClusterPage";

describe("AccessResult", () => {
  it("shows the names a rule is limited to and the URLs it allows", () => {
    const result: CrossClusterRBACDiffResponse = {
      sourceContext: "staging", targetContext: "prod", subjectKind: "ServiceAccount", subjectName: "shop/app",
      sourcePermissions: [], targetPermissions: [],
      onlyInSource: [
        { roleName: "app", roleKind: "Role", namespace: "shop", apiGroups: [""], resources: ["secrets"], verbs: ["get"], resourceNames: ["app-tls"] },
        { roleName: "metrics", roleKind: "ClusterRole", apiGroups: [], resources: [], verbs: ["get"], nonResourceURLs: ["/metrics"] },
      ],
      onlyInTarget: [{ roleName: "app", roleKind: "Role", namespace: "shop", apiGroups: [""], resources: ["secrets"], verbs: ["get"] }],
      summary: { totalSource: 2, totalTarget: 1, onlyInSourceCount: 2, onlyInTargetCount: 1 },
    };
    render(<MemoryRouter><AccessResult result={result} /></MemoryRouter>);
    expect(screen.getByText("secrets (app-tls)")).toBeTruthy();
    expect(screen.getByText("/metrics")).toBeTruthy();
    expect(screen.getByText("secrets")).toBeTruthy();
  });
});
