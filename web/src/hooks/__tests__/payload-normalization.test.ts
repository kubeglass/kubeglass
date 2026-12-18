// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { normalizeUpgradeReadinessReport } from "@/hooks/operations/useUpgradeReadiness";

describe("payload normalization", () => {
  it("fills in missing collections in upgrade readiness payloads", () => {
    const normalized = normalizeUpgradeReadinessReport({
      controlPlaneVersion: "1.31.0",
      latestStable: "1.32.0",
      upgradeAvailable: true,
      nodes: undefined,
      deprecatedApis: undefined,
      checks: undefined,
    });

    expect(normalized.nodes).toEqual([]);
    expect(normalized.deprecatedApis).toEqual([]);
    expect(normalized.checks).toEqual([]);
    expect(normalized.targetVersion).toBeUndefined();
  });
});
