// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The map: GET /api/v1/graph (internal/graph). */
import type { Summary } from "@/kinds/types";

/** How two objects connect, pointing the way traffic and ownership go. */
export type EdgeType = "owns" | "selects" | "routes" | "mounts" | "uses";

export type GroupBy = "namespace" | "node" | "app";

export interface MapNode {
  /** "Kind/namespace/name". */
  id: string;
  apiVersion: string;
  resource: string;
  kind: string;
  namespace?: string;
  name: string;
  summary: Summary;
  /** What is wrong with it, or with `count` of the objects it owns. */
  problem?: { summary: Summary; count: number };
  /** Something refers to it, but it doesn't exist. */
  missing?: boolean;
  /** The group it is drawn in. */
  box?: string;
  /** A short fact: an Ingress's hosts, a Service's type and ports, a pod's node. */
  detail?: string;
}

export interface MapEdge {
  from: string;
  to: string;
  type: EdgeType;
}

export interface MapGroup {
  id: string;
  kind: GroupBy;
  label: string;
  namespace?: string;
  /** An application's helm, argocd or flux. */
  source?: string;
}

export interface MapGraph {
  nodes: MapNode[];
  edges: MapEdge[];
  groups: MapGroup[];
  groupBy: GroupBy;
  /** More nodes than the server sends; total counts them. */
  truncated: boolean;
  total: number;
  /** Resources the user may not list. */
  unavailable: string[];
  /** Resources whose list got no answer while the others did (a connection that broke off); asking again may bring them. */
  unanswered?: string[];
}

/** The map's own problem codes, besides internal/status's. */
export const NO_MATCHING_PODS = "NoMatchingPods";
export const NOT_FOUND = "NotFound";
export const NO_READY_ENDPOINTS = "NoReadyEndpoints";
