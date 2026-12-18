// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { buildTree, type TreeItem } from "../tree";
import { shopGraph } from "./fixture";

const outline = (items: TreeItem[], depth = 0): string[] =>
  items.flatMap((i) => [`${"  ".repeat(depth)}${i.relation ? `${i.relation} ` : ""}${i.id}${i.repeat ? ` (${i.repeat})` : ""}`, ...outline(i.children, depth + 1)]);

describe("buildTree", () => {
  it("lists each group's chains from the entry points down", () => {
    const [shop, pay] = buildTree(shopGraph(), { boxes: true });
    expect(shop!.id).toBe("shop");
    expect(outline(shop!.items)).toEqual([
      "Ingress/shop/notify",
      "  routes Service/shop/notification-svc",
      "    selects Deployment/shop/notify",
      "      owns Pod/shop/notify-x",
      "      mounts ConfigMap/shop/app-config",
      "Ingress/shop/web",
      "  routes Service/shop/web",
      "    selects Deployment/shop/web",
      "      owns Pod/shop/web-a",
      "      owns Pod/shop/web-b",
      "      mounts ConfigMap/shop/app-config (above)",
      "      uses Secret/shop/db-creds",
      "Service/shop/orphan",
      "StatefulSet/shop/db",
      "  owns Pod/shop/db-0",
      "  mounts PersistentVolumeClaim/shop/data-db-0",
    ]);
    expect(pay!.items.map((i) => i.id)).toEqual(["Deployment/pay/pay"]);
  });

  it("lists something both mounted and used once", () => {
    const g = shopGraph();
    g.edges.push({ from: "Deployment/shop/web", to: "Secret/shop/db-creds", type: "mounts" });
    const shop = buildTree(g, { boxes: true })[0]!;
    expect(outline(shop.items).filter((l) => l.includes("db-creds"))).toEqual(["      mounts Secret/shop/db-creds"]);
  });

  it("marks a child in another group", () => {
    const g = shopGraph();
    g.edges.push({ from: "Deployment/pay/pay", to: "Service/shop/web", type: "uses" });
    const pay = buildTree(g, { boxes: true }).find((l) => l.id === "pay")!;
    expect(outline(pay.items)).toContain("  uses Service/shop/web (elsewhere)");
  });
});
