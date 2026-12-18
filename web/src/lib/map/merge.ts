// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Maps of several namespaces as one, for a project: the server maps one
 * namespace at a time, so someone who may read only these namespaces gets
 * them. Objects outside a namespace (nodes, storage classes) that two maps
 * share are drawn once.
 */
import { edgeKey } from "./chains";
import type { MapGraph } from "./types";

export function mergeGraphs(graphs: readonly MapGraph[]): MapGraph | undefined {
  if (graphs.length === 0) return undefined;
  if (graphs.length === 1) return graphs[0];
  const nodes = new Map<string, MapGraph["nodes"][number]>();
  const edges = new Map<string, MapGraph["edges"][number]>();
  const groups = new Map<string, MapGraph["groups"][number]>();
  const unavailable = new Set<string>();
  let truncated = false;
  let total = 0;
  for (const g of graphs) {
    for (const n of g.nodes) if (!nodes.has(n.id)) nodes.set(n.id, n);
    for (const e of g.edges) edges.set(edgeKey(e), e);
    for (const gr of g.groups) if (!groups.has(gr.id)) groups.set(gr.id, gr);
    for (const u of g.unavailable) unavailable.add(u);
    truncated ||= g.truncated;
    total += g.total;
  }
  return {
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    groups: [...groups.values()],
    groupBy: graphs[0]!.groupBy,
    truncated,
    total,
    unavailable: [...unavailable].sort(),
  };
}
