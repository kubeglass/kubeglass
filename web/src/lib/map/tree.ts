// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The map as an indented tree, for the List view and screen readers: each
 * group's entry points, under them the Services they route to, the
 * workloads those select, their pods and what they mount. An object
 * reached a second way is listed again without its children.
 */
import { hasProblem, problemChains } from "./chains";
import { type Column, COLUMNS } from "./layout";
import type { EdgeType, MapGraph, MapGroup, MapNode } from "./types";

export interface TreeItem {
  /** Unique within the tree: the path to the item. */
  key: string;
  /** The node's ID. */
  id: string;
  /** How the item's parent connects to it. */
  relation?: EdgeType;
  /** Listed in full elsewhere, or in another group; no children here. */
  repeat?: "above" | "elsewhere";
  children: TreeItem[];
}

export interface TreeLane {
  id: string;
  group?: MapGroup;
  items: TreeItem[];
  count: number;
  problems: number;
}

const RELATION_ORDER: EdgeType[] = ["routes", "selects", "owns", "mounts", "uses"];
const COLUMN_OF: Record<string, Column> = {
  Gateway: "entry", Ingress: "entry", HTTPRoute: "routes", GRPCRoute: "routes", Service: "services",
  Pod: "pods", ConfigMap: "config", Secret: "config", PersistentVolumeClaim: "config", ServiceAccount: "config",
};
const rank = (n: MapNode | undefined) => COLUMNS.indexOf(COLUMN_OF[n?.kind ?? ""] ?? "workloads");

export function buildTree(graph: MapGraph, opts: { boxes: boolean }): TreeLane[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const groups = new Map(graph.groups.map((g) => [g.id, g]));
  const laneOf = (n: MapNode | undefined) => (opts.boxes && n?.box && groups.has(n.box) ? n.box : "");
  const out = new Map<string, { to: string; type: EdgeType }[]>();
  const hasParent = new Set<string>();
  for (const e of graph.edges) {
    const a = byId.get(e.from), b = byId.get(e.to);
    if (!a || !b) continue;
    (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push({ to: e.to, type: e.type });
    if (laneOf(a) === laneOf(b)) hasParent.add(e.to);
  }
  // What leads to a problem comes first, then by name.
  const chains = problemChains(graph).nodes;
  const compare = (a: string, b: string) => {
    const na = byId.get(a), nb = byId.get(b);
    return Number(chains.has(b)) - Number(chains.has(a)) || Number(hasProblem(nb)) - Number(hasProblem(na)) || (na?.name ?? "").localeCompare(nb?.name ?? "");
  };

  const members = new Map<string, MapNode[]>();
  for (const n of graph.nodes) {
    const k = laneOf(n);
    (members.get(k) ?? members.set(k, []).get(k)!).push(n);
  }
  const laneIds = [...graph.groups.map((g) => g.id).filter((id) => members.has(id)), ...(members.has("") ? [""] : [])];
  const problemsIn = (id: string) => (members.get(id) ?? []).filter(hasProblem).length;
  laneIds.sort((a, b) => problemsIn(b) - problemsIn(a) || Number(a === "") - Number(b === ""));

  return laneIds.map((laneId) => {
    const lane = members.get(laneId) ?? [];
    const done = new Set<string>();
    const item = (id: string, key: string, relation?: EdgeType): TreeItem => {
      if (laneOf(byId.get(id)) !== laneId) return { key, id, relation, repeat: "elsewhere", children: [] };
      if (done.has(id)) return { key, id, relation, repeat: "above", children: [] };
      done.add(id);
      // A Secret both mounted and read as env is listed once, as mounted.
      const links = out.get(id) ?? [];
      const children = links
        .filter((c) => !(c.type === "uses" && links.some((o) => o.type === "mounts" && o.to === c.to)))
        .sort((a, b) => RELATION_ORDER.indexOf(a.type) - RELATION_ORDER.indexOf(b.type) || compare(a.to, b.to))
        .map((c) => item(c.to, `${key}>${c.type}:${c.to}`, c.type));
      return { key, id, relation, children };
    };
    const byRank = (a: MapNode, b: MapNode) => rank(a) - rank(b) || compare(a.id, b.id);
    const items: TreeItem[] = [];
    for (const n of [...lane].filter((m) => !hasParent.has(m.id)).sort(byRank)) items.push(item(n.id, `${laneId}/${n.id}`));
    // Whatever only a cycle reaches.
    for (const n of [...lane].sort(byRank)) if (!done.has(n.id)) items.push(item(n.id, `${laneId}/${n.id}`));
    return { id: laneId, group: groups.get(laneId), items, count: lane.length, problems: problemsIn(laneId) };
  });
}
