// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { layoutMap, POD_LIMIT, SIZES } from "../layout";
import { edge, node, shopGraph } from "./fixture";

describe("layoutMap", () => {
  it("puts lanes with problems first and columns left to right", () => {
    const l = layoutMap(shopGraph(), { boxes: true });
    expect(l.lanes.map((lane) => lane.id)).toEqual(["shop", "pay"]);
    expect(l.lanes[0]).toMatchObject({ count: 15, problems: 4 });
    expect(l.columns.map((c) => c.column)).toEqual(["entry", "services", "workloads", "pods", "config"]);
    const x = (id: string) => l.nodes.get(id)!.x;
    expect(x("Ingress/shop/web")).toBeLessThan(x("Service/shop/web"));
    expect(x("Service/shop/web")).toBeLessThan(x("Deployment/shop/web"));
    expect(x("Deployment/shop/web")).toBeLessThan(x("Pod/shop/web-a"));
    expect(x("Pod/shop/web-a")).toBeLessThan(x("ConfigMap/shop/app-config"));
  });

  it("reads a chain along one row, problems first", () => {
    const l = layoutMap(shopGraph(), { boxes: true });
    const y = (id: string) => l.nodes.get(id)!.y;
    // The crash-looping band comes first, aligned from Ingress to pod.
    expect(y("Ingress/shop/notify")).toBe(y("Deployment/shop/notify"));
    expect(y("Service/shop/notification-svc")).toBe(y("Pod/shop/notify-x"));
    expect(y("Deployment/shop/notify")).toBeLessThan(y("Deployment/shop/web"));
    expect(y("Deployment/shop/web")).toBe(y("Ingress/shop/web"));
    expect(l.order.indexOf("Service/shop/notification-svc")).toBeLessThan(l.order.indexOf("Deployment/shop/notify"));
  });

  it("draws healthy pods on one line and keeps everything inside its lane", () => {
    const l = layoutMap(shopGraph(), { boxes: true });
    expect(l.nodes.get("Pod/shop/web-a")).toMatchObject({ compact: true, h: SIZES.podH });
    expect(l.nodes.get("Pod/shop/notify-x")).toMatchObject({ compact: false, h: SIZES.nodeH });
    for (const lane of l.lanes) {
      for (const n of l.nodes.values()) {
        const inside = n.y >= lane.y && n.y + n.h <= lane.y + lane.h;
        const overlaps = n.y < lane.y + lane.h && n.y + n.h > lane.y;
        expect(!overlaps || inside).toBe(true);
      }
    }
    // No two nodes overlap.
    const all = [...l.nodes.values()];
    for (const a of all) {for (const b of all) {
      if (a === b) continue;
      expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y).toBe(true);
    }}
  });

  it("leaves config edges from the right of the pods, and hides an Ingress's TLS Secret edge until asked", () => {
    const g = shopGraph();
    g.nodes.push(node("Secret/shop/web-tls"));
    g.edges.push(edge("Ingress/shop/web", "Secret/shop/web-tls", "uses"));
    const l = layoutMap(g, { boxes: true });
    const mount = l.edges.find((e) => e.edge.from === "Deployment/shop/web" && e.edge.type === "mounts")!;
    const pod = l.nodes.get("Pod/shop/web-a")!;
    expect(mount.d.startsWith(`M${pod.x + pod.w},`)).toBe(true);
    expect(l.edges.find((e) => e.edge.to === "Secret/shop/web-tls")?.quiet).toBe(true);
    expect(mount.quiet).toBe(false);
  });

  it("folds a workload's pods beyond the limit, problem pods kept, until expanded", () => {
    const g = shopGraph();
    for (let i = 0; i < 9; i++) {
      g.nodes.push(node(`Pod/pay/pay-${i}`, { summary: { tone: i === 8 ? "error" : "ok", state: "" }, ...(i === 8 ? { problem: { summary: { tone: "error", state: "", problem: "OOMKilled" }, count: 1 } } : {}) }));
      g.edges.push(edge("Deployment/pay/pay", `Pod/pay/pay-${i}`, "owns"));
    }
    const l = layoutMap(g, { boxes: true });
    expect(l.more).toHaveLength(1);
    expect(l.more[0]!.hidden).toHaveLength(10 - (POD_LIMIT - 1));
    expect(l.nodes.has("Pod/pay/pay-8")).toBe(true);
    expect(l.folded.get(l.more[0]!.hidden[0]!)).toBe("Deployment/pay/pay");
    const open = layoutMap(g, { boxes: true, expanded: new Set(["Deployment/pay/pay"]) });
    expect(open.more).toHaveLength(0);
    expect([...open.nodes.keys()].filter((id) => id.startsWith("Pod/pay/"))).toHaveLength(10);
  });

  it("is one lane without boxes", () => {
    const l = layoutMap(shopGraph(), { boxes: false });
    expect(l.lanes).toHaveLength(1);
    expect(l.lanes[0]!.id).toBe("");
  });
});
