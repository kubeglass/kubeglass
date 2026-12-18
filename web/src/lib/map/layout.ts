// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Where the map draws each object. Objects sit in columns by what they do,
 * left to right as traffic flows: entry points, routes, Services,
 * workloads, a CronJob's Jobs, pods, then the config and storage they use.
 * Each group (namespace, node or application) is a lane, lanes with
 * problems first. Inside a lane every workload starts a band: the
 * workload, its pods, the Services that select it and the Ingresses in
 * front of those, and what it mounts, so a chain reads along one row.
 * Pure: the same graph always lays out the same way.
 */
import { hasProblem } from "./chains";
import type { MapEdge, MapGraph, MapGroup, MapNode } from "./types";

export const COLUMNS = ["entry", "routes", "services", "workloads", "jobs", "pods", "config"] as const;
export type Column = (typeof COLUMNS)[number];

const COLUMN_OF: Record<string, Column> = {
  Gateway: "entry", Ingress: "entry",
  HTTPRoute: "routes", GRPCRoute: "routes",
  Service: "services",
  Deployment: "workloads", StatefulSet: "workloads", DaemonSet: "workloads", ReplicaSet: "workloads", CronJob: "workloads", Job: "workloads",
  Pod: "pods",
  ConfigMap: "config", Secret: "config", PersistentVolumeClaim: "config", ServiceAccount: "config",
};

/** Sizes in map units (pixels at 100%). */
export const SIZES = {
  nodeW: 204,
  nodeH: 48,
  /** A healthy pod is one line. */
  podH: 30,
  gapX: 136,
  gapY: 10,
  bandGap: 22,
  laneGap: 28,
  lanePadX: 20,
  laneHead: 44,
  lanePadBottom: 18,
  /** Room above the first lane for the column captions. */
  captionH: 30,
} as const;

/** How many pods a workload shows before the rest fold into "+N more". */
export const POD_LIMIT = 6;

export interface PlacedNode {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** One line: a healthy pod. */
  compact: boolean;
  column: Column;
  /** The lane it is in. */
  lane: string;
}

/** A workload's pods beyond POD_LIMIT, folded into one tile. */
export interface MoreTile {
  id: string;
  owner: string;
  x: number;
  y: number;
  w: number;
  h: number;
  hidden: string[];
  /** Of the hidden pods, how many are ready. */
  ready: number;
}

export interface Lane {
  /** The group's ID; "" for objects in no group. */
  id: string;
  group?: MapGroup;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Objects in the lane, folded pods included, and those with a problem. */
  count: number;
  problems: number;
}

export interface PlacedEdge {
  key: string;
  edge: MapEdge;
  /** SVG path. */
  d: string;
  /** The middle of the curve, where a label goes. */
  mid: { x: number; y: number };
  /** Drawn only when one of its ends is picked: an Ingress's TLS Secret, which would cross the whole lane. */
  quiet: boolean;
  /** Between two lanes: drawn faintly, as it runs across what lies between. */
  crossLane: boolean;
}

export interface MapLayout {
  nodes: Map<string, PlacedNode>;
  more: MoreTile[];
  lanes: Lane[];
  /** The columns in use and their left edge. */
  columns: { column: Column; x: number }[];
  edges: PlacedEdge[];
  width: number;
  height: number;
  /** Folded pods, to the workload whose tile holds them. */
  folded: Map<string, string>;
  /** Node IDs in reading order: lane by lane, band by band, column by column. */
  order: string[];
}

export interface LayoutOptions {
  /** Draw a lane per group; without, everything is one lane. */
  boxes: boolean;
  /** Workloads whose pods are all shown. */
  expanded?: ReadonlySet<string>;
}

type Item = { node: string } | { more: MoreTile };

const byName = (byId: Map<string, MapNode>) => (a: string, b: string) => {
  const na = byId.get(a), nb = byId.get(b);
  return Number(hasProblem(nb)) - Number(hasProblem(na)) || (na?.name ?? a).localeCompare(nb?.name ?? b);
};

const SEED_ORDER: Column[] = ["workloads", "jobs", "pods", "services", "routes", "entry", "config"];

export function layoutMap(graph: MapGraph, opts: LayoutOptions): MapLayout {
  const S = SIZES;
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const out = new Map<string, MapEdge[]>();
  const into = new Map<string, MapEdge[]>();
  for (const e of graph.edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) continue;
    (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e);
    (into.get(e.to) ?? into.set(e.to, []).get(e.to)!).push(e);
  }
  // A CronJob's Jobs get a column of their own; a Job on its own is a workload.
  const columnOf = (n: MapNode): Column =>
    n.kind === "Job" && into.get(n.id)?.some((e) => e.type === "owns") ? "jobs" : COLUMN_OF[n.kind] ?? "workloads";
  const column = new Map(graph.nodes.map((n) => [n.id, columnOf(n)]));
  const used = COLUMNS.filter((c) => graph.nodes.some((n) => column.get(n.id) === c));
  const colIndex = new Map(used.map((c, i) => [c, i]));
  const colX = (c: Column) => S.lanePadX + (colIndex.get(c) ?? 0) * (S.nodeW + S.gapX);
  const laneW = used.length === 0 ? 0 : 2 * S.lanePadX + used.length * S.nodeW + (used.length - 1) * S.gapX;
  const heightOf = (id: string) => (byId.get(id)?.kind === "Pod" && !hasProblem(byId.get(id)) ? S.podH : S.nodeH);

  // Lanes: the server's groups in its order, problems first, then the
  // objects in no group.
  const groups = new Map(graph.groups.map((g) => [g.id, g]));
  const laneOf = (n: MapNode) => (opts.boxes && n.box && groups.has(n.box) ? n.box : "");
  const members = new Map<string, MapNode[]>();
  for (const n of graph.nodes) {
    const k = laneOf(n);
    (members.get(k) ?? members.set(k, []).get(k)!).push(n);
  }
  const laneIds = [...graph.groups.map((g) => g.id).filter((id) => members.has(id)), ...(members.has("") ? [""] : [])];
  const laneProblems = (id: string) => (members.get(id) ?? []).filter(hasProblem).length;
  // The most broken first; the rest in the server's order, with no group last.
  laneIds.sort((a, b) => laneProblems(b) - laneProblems(a) || Number(a === "") - Number(b === ""));

  const nodes = new Map<string, PlacedNode>();
  const more: MoreTile[] = [];
  const lanes: Lane[] = [];
  const folded = new Map<string, string>();
  const order: string[] = [];
  const sortIds = byName(byId);
  let y = S.captionH;

  for (const laneId of laneIds) {
    const inLane = new Set((members.get(laneId) ?? []).map((n) => n.id));
    const placed = new Set<string>();
    const laneTop = y;
    let bandTop = laneTop + (opts.boxes ? S.laneHead : S.gapY);

    const seeds = [...inLane].sort((a, b) =>
      SEED_ORDER.indexOf(column.get(a)!) - SEED_ORDER.indexOf(column.get(b)!) || sortIds(a, b));

    for (const seed of seeds) {
      if (placed.has(seed)) continue;
      const band = new Map<Column, Item[]>();
      const add = (id: string) => {
        placed.add(id);
        const c = column.get(id)!;
        (band.get(c) ?? band.set(c, []).get(c)!).push({ node: id });
      };
      const config = (id: string) => {
        for (const e of out.get(id) ?? []) {
          if ((e.type === "mounts" || e.type === "uses") && inLane.has(e.to) && !placed.has(e.to)) add(e.to);
        }
      };
      const down = (id: string) => {
        const edges = out.get(id) ?? [];
        const owned = edges.filter((e) => e.type === "owns" && inLane.has(e.to) && !placed.has(e.to)).map((e) => e.to).sort(sortIds);
        let shown = owned;
        if (owned.length > POD_LIMIT && !opts.expanded?.has(id)) {
          const keep = Math.max(POD_LIMIT - 1, owned.filter((o) => hasProblem(byId.get(o))).length);
          shown = owned.slice(0, keep);
          const hidden = owned.slice(keep);
          for (const h of hidden) {
            placed.add(h);
            folded.set(h, id);
          }
          const tile: MoreTile = {
            id: `more:${id}`, owner: id, x: 0, y: 0, w: S.nodeW, h: S.podH, hidden,
            ready: hidden.filter((h) => byId.get(h)?.summary.tone === "ok").length,
          };
          const c = column.get(hidden[0]!)!;
          for (const s of shown) {
            add(s);
            down(s);
          }
          (band.get(c) ?? band.set(c, []).get(c)!).push({ more: tile });
          more.push(tile);
        } else {
          for (const s of shown) {
            add(s);
            down(s);
          }
        }
        for (const e of edges) {
          if ((e.type === "selects" || e.type === "routes") && inLane.has(e.to) && !placed.has(e.to)) {
            add(e.to);
            down(e.to);
          }
        }
        config(id);
      };
      const up = (id: string) => {
        for (const e of into.get(id) ?? []) {
          if ((e.type === "selects" || e.type === "routes") && inLane.has(e.from) && !placed.has(e.from)) {
            add(e.from);
            config(e.from);
            up(e.from);
          }
        }
      };
      add(seed);
      down(seed);
      up(seed);

      let bandH = 0;
      for (const c of used) {
        let cy = bandTop;
        for (const item of band.get(c) ?? []) {
          if ("node" in item) {
            const h = heightOf(item.node);
            nodes.set(item.node, { id: item.node, x: colX(c), y: cy, w: S.nodeW, h, compact: h === S.podH, column: c, lane: laneId });
            order.push(item.node);
            cy += h + S.gapY;
          } else {
            Object.assign(item.more, { x: colX(c), y: cy });
            cy += item.more.h + S.gapY;
          }
        }
        bandH = Math.max(bandH, cy - S.gapY - bandTop);
      }
      bandTop += bandH + S.bandGap;
    }

    const h = bandTop - S.bandGap - laneTop + S.lanePadBottom;
    const laneMembers = members.get(laneId) ?? [];
    lanes.push({
      id: laneId, group: groups.get(laneId), x: 0, y: laneTop, w: laneW, h,
      count: laneMembers.length, problems: laneProblems(laneId),
    });
    y = laneTop + h + S.laneGap;
  }

  // Edges from a workload to its config leave from the right of its pods
  // (they are what mount it), so they don't cross them.
  const ownedBox = new Map<string, { right: number; top: number; bottom: number }>();
  const tilesByOwner = new Map(more.map((m) => [m.owner, m]));
  const descendants = (id: string, seen = new Set<string>()): PlacedNode[] => {
    const outList: PlacedNode[] = [];
    for (const e of out.get(id) ?? []) {
      if (e.type !== "owns" || seen.has(e.to)) continue;
      seen.add(e.to);
      const p = nodes.get(e.to);
      if (p) outList.push(p, ...descendants(e.to, seen));
    }
    return outList;
  };
  const sourceFor = (id: string, p: PlacedNode): { x: number; y: number } => {
    let box = ownedBox.get(id);
    if (!box) {
      const owned = descendants(id);
      const tile = tilesByOwner.get(id);
      const right = Math.max(...owned.map((d) => d.x + d.w), tile ? tile.x + tile.w : -Infinity);
      const rightmost = [...owned.filter((d) => d.x + d.w === right), ...(tile && tile.x + tile.w === right ? [tile] : [])];
      box = rightmost.length > 0
        ? { right, top: Math.min(...rightmost.map((d) => d.y)), bottom: Math.max(...rightmost.map((d) => d.y + d.h)) }
        : { right: p.x + p.w, top: p.y, bottom: p.y + p.h };
      ownedBox.set(id, box);
    }
    return { x: box.right, y: Math.min(box.top + S.nodeH / 2, (box.top + box.bottom) / 2) };
  };

  const edges: PlacedEdge[] = [];
  const workloadsAt = colIndex.get("workloads") ?? colIndex.get("pods") ?? 0;
  for (const e of graph.edges) {
    const a = nodes.get(e.from);
    const b = nodes.get(e.to);
    if (!a || !b) continue;
    const config = e.type === "mounts" || e.type === "uses";
    const from = config ? sourceFor(e.from, a) : { x: a.x + a.w, y: a.y + Math.min(a.h / 2, S.nodeH / 2) };
    const to = { x: b.x, y: b.y + b.h / 2 };
    edges.push({
      key: `${e.from}\u0000${e.to}\u0000${e.type}`,
      edge: e,
      ...curve(from, to),
      quiet: config && (colIndex.get(a.column) ?? 0) < workloadsAt,
      crossLane: a.lane !== b.lane,
    });
  }
  for (const m of more) {
    const a = nodes.get(m.owner);
    if (!a) continue;
    edges.push({
      key: `${m.owner}\u0000${m.id}\u0000owns`,
      edge: { from: m.owner, to: m.id, type: "owns" },
      ...curve({ x: a.x + a.w, y: a.y + S.nodeH / 2 }, { x: m.x, y: m.y + m.h / 2 }),
      quiet: false,
      crossLane: false,
    });
  }

  return {
    nodes, more, lanes, folded, order, edges,
    columns: used.map((c) => ({ column: c, x: colX(c) })),
    width: laneW,
    height: Math.max(y - S.laneGap, S.captionH),
  };
}

/** A smooth left-to-right curve from a to b. */
function curve(a: { x: number; y: number }, b: { x: number; y: number }): { d: string; mid: { x: number; y: number } } {
  const dx = Math.max(Math.abs(b.x - a.x) / 2, 40);
  const r = (n: number) => Math.round(n * 10) / 10;
  return {
    d: `M${r(a.x)},${r(a.y)} C${r(a.x + dx)},${r(a.y)} ${r(b.x - dx)},${r(b.y)} ${r(b.x)},${r(b.y)}`,
    mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
  };
}
