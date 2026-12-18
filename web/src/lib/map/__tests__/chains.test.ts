// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { edgeKey, keepChains, problemChains, scopeGraph } from "../chains";
import { edge, shopGraph } from "./fixture";

describe("problemChains", () => {
  it("keeps what leads to a problem and what a broken object uses", () => {
    const chains = problemChains(shopGraph());
    expect([...chains.nodes].sort()).toEqual([
      "ConfigMap/shop/app-config",
      "Deployment/shop/notify",
      "Ingress/shop/notify",
      "Pod/shop/notify-x",
      "Service/shop/notification-svc",
      "Service/shop/orphan",
    ]);
    expect([...chains.problems].sort()).toEqual(["Deployment/shop/notify", "Pod/shop/notify-x", "Service/shop/notification-svc", "Service/shop/orphan"]);
  });

  it("colors the edges that lead to a problem and labels where the reason changes", () => {
    const chains = problemChains(shopGraph());
    const ing = edgeKey(edge("Ingress/shop/notify", "Service/shop/notification-svc", "routes"));
    const sel = edgeKey(edge("Service/shop/notification-svc", "Deployment/shop/notify", "selects"));
    const owns = edgeKey(edge("Deployment/shop/notify", "Pod/shop/notify-x", "owns"));
    const mount = edgeKey(edge("Deployment/shop/notify", "ConfigMap/shop/app-config", "mounts"));
    expect(chains.edges.get(ing)).toBe("error");
    expect(chains.edges.get(sel)).toBe("error");
    expect(chains.edges.get(owns)).toBe("error");
    // The ConfigMap is kept but is not what's broken.
    expect(chains.edges.has(mount)).toBe(false);
    expect(chains.labeled.has(ing)).toBe(true);
    expect(chains.labeled.has(sel)).toBe(true);
    // The pod has the Deployment's problem: no second label.
    expect(chains.labeled.has(owns)).toBe(false);
  });

  it("says warn when only warnings are down the chain", () => {
    const g = shopGraph();
    g.nodes.push({ ...g.nodes[0]!, id: "Ingress/shop/legacy", name: "legacy" });
    g.edges.push(edge("Ingress/shop/legacy", "Service/shop/orphan", "routes"));
    expect(problemChains(g).edges.get(edgeKey(edge("Ingress/shop/legacy", "Service/shop/orphan", "routes")))).toBe("warn");
  });
});

describe("keepChains", () => {
  it("drops the healthy parts and the groups left empty", () => {
    const g = shopGraph();
    const only = keepChains(g, problemChains(g));
    expect(only.nodes.map((n) => n.id)).not.toContain("Deployment/shop/web");
    expect(only.groups.map((gr) => gr.id)).toEqual(["shop"]);
    expect(only.edges.every((e) => only.nodes.some((n) => n.id === e.from) && only.nodes.some((n) => n.id === e.to))).toBe(true);
  });
});

describe("scopeGraph", () => {
  it("keeps an application's objects, the traffic in front and what they use", () => {
    const g = scopeGraph(shopGraph(), (n) => ["Deployment/shop/web", "Pod/shop/web-a", "Service/shop/web"].includes(n.id));
    expect(g.nodes.map((n) => n.id).sort()).toEqual([
      "ConfigMap/shop/app-config", "Deployment/shop/web", "Ingress/shop/web", "Pod/shop/web-a", "Secret/shop/db-creds", "Service/shop/web",
    ]);
  });
});
