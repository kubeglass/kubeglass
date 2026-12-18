// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A user's settings for their clusters as the server keeps them when
 * several people sign in to one KubeGlass (GET and PUT /api/v1/me/clusters),
 * and as the app store keeps them: the marks (lib/cluster-marks.ts) and the
 * namespaces to use. In local mode only the store has them, and the server
 * a copy of the namespaces the user works in (workNamespaces).
 */
import { isNamespaceName } from "@/lib/namespace-name";
import type { ClusterMark } from "@/stores/appStore";

/** One cluster's settings on the server (internal/store.UserClusterSettings). */
export interface ServerClusterMark {
  displayName?: string;
  defaultNamespace?: string;
  production?: boolean;
  readOnly?: boolean;
  color?: string;
  allowedNamespaces?: string[];
}

/** GET /api/v1/me/clusters. */
export interface MyClusterSettings {
  /** "server" when the server keeps them, "browser" when this browser does. */
  storage: "server" | "browser";
  user?: string;
  clusters: Record<string, ServerClusterMark>;
  /**
   * In local mode only: the namespaces the server has from this browser,
   * by cluster, for its change recorder. Absent when the server doesn't
   * take them (other modes, or an older server).
   */
  namespaces?: Record<string, string[]>;
}

/** What the store keeps of the settings. */
export interface LocalClusterSettings {
  marks: Record<string, ClusterMark>;
  allowed: Record<string, string[]>;
}

/** A cluster's settings as the server takes them; an empty object says nothing. */
export function toServer(mark: ClusterMark | undefined, allowed: readonly string[] | undefined): ServerClusterMark {
  const out: ServerClusterMark = {};
  if (mark?.displayName) out.displayName = mark.displayName;
  if (mark?.defaultNamespace) out.defaultNamespace = mark.defaultNamespace;
  if (mark?.production !== undefined) out.production = mark.production;
  if (mark?.readOnly) out.readOnly = true;
  if (mark?.color) out.color = mark.color;
  if (allowed?.length) out.allowedNamespaces = [...allowed];
  return out;
}

/** The server's settings as the store keeps them. */
export function fromServer(clusters: Record<string, ServerClusterMark>): LocalClusterSettings {
  const marks: Record<string, ClusterMark> = {};
  const allowed: Record<string, string[]> = {};
  for (const [context, s] of Object.entries(clusters)) {
    const mark: ClusterMark = {};
    if (s.displayName) mark.displayName = s.displayName;
    if (s.defaultNamespace) mark.defaultNamespace = s.defaultNamespace;
    if (s.production !== undefined) mark.production = s.production;
    if (s.readOnly) mark.readOnly = true;
    if (s.color) mark.color = s.color;
    if (Object.keys(mark).length > 0) marks[context] = mark;
    if (s.allowedNamespaces?.length) allowed[context] = [...s.allowedNamespaces].sort();
  }
  return { marks, allowed };
}

/** The clusters whose settings differ between a and b. */
export function changedClusters(a: LocalClusterSettings, b: LocalClusterSettings): string[] {
  const names = new Set([...Object.keys(a.marks), ...Object.keys(b.marks), ...Object.keys(a.allowed), ...Object.keys(b.allowed)]);
  // toServer sets the keys in one order, so equal settings are equal JSON.
  return [...names].filter((c) => JSON.stringify(toServer(a.marks[c], a.allowed[c])) !== JSON.stringify(toServer(b.marks[c], b.allowed[c]))).sort();
}

/** Whether the store has anything to say about any cluster. */
export function hasLocalSettings(s: LocalClusterSettings): boolean {
  return Object.keys(s.marks).length > 0 || Object.keys(s.allowed).length > 0;
}

/** The most namespaces of one cluster the server takes (internal/store.MaxLocalNamespaces). */
export const MAX_WORK_NAMESPACES = 128;

/** What the store keeps of the namespaces the user works in. */
export interface WorkedIn {
  clusterMarks?: Record<string, ClusterMark>;
  allowedNamespacesByContext?: Record<string, string[]>;
  recentNamespaces?: Record<string, string[]>;
}

/**
 * The namespaces the user works in, by cluster, as the server takes them
 * in local mode (PUT /api/v1/me/clusters/{cluster}/namespaces): the
 * cluster's default namespace, those picked in the namespace filter lately,
 * then its allowed namespaces, the recorder taking them in that order.
 * Namespace names only, each once, at most MAX_WORK_NAMESPACES; clusters
 * with none are left out. Picking a recent namespace again doesn't change
 * the list.
 */
export function workNamespaces(s: WorkedIn): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const contexts = new Set([...Object.keys(s.clusterMarks ?? {}), ...Object.keys(s.allowedNamespacesByContext ?? {}), ...Object.keys(s.recentNamespaces ?? {})]);
  for (const context of contexts) {
    const named = [s.clusterMarks?.[context]?.defaultNamespace, ...[...(s.recentNamespaces?.[context] ?? [])].sort(), ...[...(s.allowedNamespacesByContext?.[context] ?? [])].sort()];
    const list = [...new Set(named.filter((ns): ns is string => typeof ns === "string" && isNamespaceName(ns)))].slice(0, MAX_WORK_NAMESPACES);
    if (list.length > 0) out[context] = list;
  }
  return out;
}

/** Whether two lists hold the same namespaces in the same order. */
export function sameNamespaces(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((ns, i) => ns === b[i]);
}
