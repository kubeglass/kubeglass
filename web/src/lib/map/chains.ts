// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Problem chains: what leads to each broken object. The server's
 * problemsOnly filter (internal/graph Chains) keeps the same nodes, so the
 * map can filter without asking again.
 */
import type { MapEdge, MapGraph, MapNode } from "./types";

type ProblemTone = "error" | "warn";

export function problemTone(n: MapNode | undefined): ProblemTone | undefined {
  const tone = n?.problem?.summary.tone;
  return tone === "error" || tone === "warn" ? tone : undefined;
}

export const hasProblem = (n: MapNode | undefined): boolean => problemTone(n) !== undefined;

export const edgeKey = (e: MapEdge): string => `${e.from}\u0000${e.to}\u0000${e.type}`;

export interface Chains {
  /**
   * Nodes on a chain: every node with a problem, every node with a path to
   * one, and what a node with a problem mounts or uses.
   */
  nodes: Set<string>;
  /** Edges that lead to a problem, with the worst tone down that way. */
  edges: Map<string, ProblemTone>;
  /**
   * Edges into a node with a problem the node before doesn't have: where
   * the map writes the reason. Service → crash-looping Deployment is one;
   * the Deployment → its crash-looping pod is not.
   */
  labeled: Set<string>;
  /** The nodes with a problem. */
  problems: Set<string>;
}

export function problemChains(graph: Pick<MapGraph, "nodes" | "edges">): Chains {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const into = new Map<string, MapEdge[]>();
  for (const e of graph.edges) {
    const list = into.get(e.to);
    if (list) list.push(e);
    else into.set(e.to, [e]);
  }
  // The worst tone a node leads to: errors spread first, then warnings
  // where no error got.
  const worst = new Map<string, ProblemTone>();
  const problems = new Set<string>();
  for (const tone of ["error", "warn"] as const) {
    const queue: string[] = [];
    for (const n of graph.nodes) {
      if (problemTone(n) !== tone) continue;
      problems.add(n.id);
      if (!worst.has(n.id)) {
        worst.set(n.id, tone);
        queue.push(n.id);
      }
    }
    while (queue.length > 0) {
      const id = queue.pop()!;
      for (const e of into.get(id) ?? []) {
        if (!worst.has(e.from)) {
          worst.set(e.from, tone);
          queue.push(e.from);
        }
      }
    }
  }

  const nodes = new Set(worst.keys());
  const edges = new Map<string, ProblemTone>();
  const labeled = new Set<string>();
  for (const e of graph.edges) {
    const tone = worst.get(e.to);
    if (tone) edges.set(edgeKey(e), tone);
    if (problems.has(e.from) && (e.type === "mounts" || e.type === "uses")) nodes.add(e.to);
    const target = byId.get(e.to);
    if (problems.has(e.to) && target) {
      const source = byId.get(e.from);
      if (!hasProblem(source) || source?.problem?.summary.problem !== target.problem?.summary.problem) labeled.add(edgeKey(e));
    }
  }
  return { nodes, edges, labeled, problems };
}

/** The graph with only the problem chains. */
export function keepChains(graph: MapGraph, chains: Chains): MapGraph {
  return keepNodes(graph, (n) => chains.nodes.has(n.id));
}

/** The graph with the nodes keep accepts and the edges between them. */
export function keepNodes(graph: MapGraph, keep: (n: MapNode) => boolean): MapGraph {
  const nodes = graph.nodes.filter(keep);
  const ids = new Set(nodes.map((n) => n.id));
  const boxes = new Set(nodes.map((n) => n.box ?? ""));
  return {
    ...graph,
    nodes,
    edges: graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to)),
    groups: graph.groups.filter((g) => boxes.has(g.id)),
  };
}

/**
 * The part of the graph an application is: the objects include accepts,
 * the Ingresses, routes and Gateways that send traffic to them, and the
 * ConfigMaps, Secrets and accounts they use (missing ones too).
 */
export function scopeGraph(graph: MapGraph, include: (n: MapNode) => boolean): MapGraph {
  const kept = new Set(graph.nodes.filter(include).map((n) => n.id));
  // Traffic can come through two hops (Gateway → HTTPRoute → Service).
  for (let changed = true; changed;) {
    changed = false;
    for (const e of graph.edges) {
      if (e.type === "routes" && kept.has(e.to) && !kept.has(e.from)) {
        kept.add(e.from);
        changed = true;
      }
    }
  }
  for (const e of graph.edges) {
    if ((e.type === "mounts" || e.type === "uses") && kept.has(e.from)) kept.add(e.to);
  }
  return keepNodes(graph, (n) => kept.has(n.id));
}
