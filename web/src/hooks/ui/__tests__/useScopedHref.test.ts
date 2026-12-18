// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { scopedHref } from "@/hooks/ui/useScopedHref";

describe("scopedHref", () => {
  const scope = { ctx: "prod", ns: "shop", multipleClusters: true };

  it("names the cluster, and the namespace where the path doesn't", () => {
    expect(scopedHref("/resources/pods/shop/web-1", scope)).toBe("/resources/pods/shop/web-1?ctx=prod");
    expect(scopedHref("/resources/nodes/colima", scope)).toBe("/resources/nodes/colima?ctx=prod&ns=shop");
    expect(scopedHref("/resources/pods?q=app%3Dweb#top", scope)).toBe("/resources/pods?q=app%3Dweb&ctx=prod&ns=shop#top");
  });

  it("keeps a link to another cluster on that cluster, without this one's namespace", () => {
    expect(scopedHref("/resources/nodes/n1?ctx=staging", scope)).toBe("/resources/nodes/n1?ctx=staging");
  });

  // Without it, the link opened whatever namespace its reader last used.
  it("says all namespaces when every namespace is in view", () => {
    expect(scopedHref("/resources/deployments", { ctx: "colima", ns: "all", multipleClusters: false })).toBe("/resources/deployments?ns=all");
  });

  it("adds nothing with one cluster on a page with the namespace in its path", () => {
    expect(scopedHref("/resources/pods/shop/web-1?tab=logs", { ctx: "colima", ns: "shop", multipleClusters: false })).toBe("/resources/pods/shop/web-1?tab=logs");
  });
});
