// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { beforeEach, describe, expect, it } from "vitest";

import { clearUserChanges, lastUserChange, noteUserChange } from "@/lib/user-changes";

describe("user changes", () => {
  beforeEach(clearUserChanges);

  it("finds a workload changed itself, through one of its pods, or through its Helm release", () => {
    noteUserChange("/api/v1/namespaces/shop/deployments/web/scale", "prod", 1000);
    noteUserChange("/api/v1/namespaces/shop/pods/api-6f8c9-x2k4p", "prod", 2000);
    noteUserChange("/api/v1/helm/releases/shop/podinfo/rollback", "prod", 3000);
    expect(lastUserChange("prod", "shop", "web", 4000)).toBe(1000);
    expect(lastUserChange("prod", "shop", "api", 4000)).toBe(2000);
    expect(lastUserChange("prod", "shop", "podinfo-frontend", 4000)).toBe(3000);
  });

  it("keeps clusters, namespaces and look-alike names apart, and leaves out dry runs", () => {
    noteUserChange("/api/v1/namespaces/shop/deployments/web", "prod", 1000);
    noteUserChange("/api/v1/namespaces/shop/deployments/mail?dryRun=All", "prod", 1000);
    expect(lastUserChange("staging", "shop", "web", 2000)).toBeUndefined();
    expect(lastUserChange("prod", "dev", "web", 2000)).toBeUndefined();
    expect(lastUserChange("prod", "shop", "we", 2000)).toBeUndefined();
    expect(lastUserChange("prod", "shop", "mail", 2000)).toBeUndefined();
  });

  it("doesn't take another workload whose name starts with this one's for one of its pods", () => {
    noteUserChange("/api/v1/namespaces/shop/deployments/web-api/restart", "prod", 1000);
    noteUserChange("/api/v1/namespaces/shop/pods/db-0", "prod", 1500);
    noteUserChange("/api/v1/namespaces/shop/pods/report-28451234-b7x2k", "prod", 1600);
    expect(lastUserChange("prod", "shop", "web", 2000)).toBeUndefined();
    expect(lastUserChange("prod", "shop", "web-api", 2000)).toBe(1000);
    expect(lastUserChange("prod", "shop", "db", 2000)).toBe(1500);
    expect(lastUserChange("prod", "shop", "report", 2000)).toBe(1600);
  });

  it("forgets changes after a few minutes", () => {
    noteUserChange("/api/v1/namespaces/shop/deployments/web", "prod", 0);
    expect(lastUserChange("prod", "shop", "web", 5 * 60_000)).toBeUndefined();
  });
});
