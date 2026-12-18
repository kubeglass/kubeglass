// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * How the user wants a cluster treated. On a production cluster every
 * confirmation names the cluster, and deleting, draining or scaling to zero
 * asks for a name to be typed. A read-only cluster gets no changes, shells
 * or port forwards from KubeGlass: the actions are hidden, and the server
 * refuses changes that carry the read-only header. The marks are the user's:
 * this browser keeps them, or the server does when several people sign in
 * (hooks/cluster/useClusterSettingsSync). A cluster nobody marked counts as
 * production when its name says so.
 */
import { useMemo } from "react";

import { type ClusterMark, useAppStore } from "@/stores/appStore";

/** Sent on requests to a cluster marked read-only (internal/middleware/readonly.go). */
export const READ_ONLY_HEADER = "X-KubeGlass-Read-Only";

const PRODUCTION_NAME = /(^|[^a-z])(prod|production|prd)([^a-z]|$)/i;
const NOT_PRODUCTION_NAME = /(^|[^a-z])(non|pre)[-_]?(prod|production|prd)([^a-z]|$)/i;

/** "prod", "shop-prod-eu", "eks_prd_1"; not "preprod", "non-prod" or "products". */
export function looksLikeProduction(name: string): boolean {
  return PRODUCTION_NAME.test(name) && !NOT_PRODUCTION_NAME.test(name);
}

export interface ClusterMarks {
  production: boolean;
  /** Nobody said: production is a guess from the name. */
  guessed: boolean;
  readOnly: boolean;
}

export function marksFor(context: string, mark: ClusterMark | undefined): ClusterMarks {
  return {
    production: mark?.production ?? looksLikeProduction(context),
    guessed: mark?.production === undefined,
    readOnly: mark?.readOnly === true,
  };
}

/** A cluster's marks; the current cluster's without a name. */
export function useClusterMarks(context?: string): ClusterMarks {
  const current = useAppStore((s) => s.currentContext);
  const name = context ?? current;
  // Tests stub the store without marks.
  const mark = useAppStore((s) => s.clusterMarks?.[name]);
  return useMemo(() => marksFor(name, mark), [name, mark]);
}

/** The current cluster and its marks, outside React. */
export function currentClusterMarks(): ClusterMarks & { context: string } {
  const { currentContext, clusterMarks } = useAppStore.getState();
  return { context: currentContext, ...marksFor(currentContext, clusterMarks?.[currentContext]) };
}

/** A cluster's marks outside React; the current cluster's without a name. */
export function clusterMarksOf(context?: string): ClusterMarks {
  if (!context) return currentClusterMarks();
  return marksFor(context, useAppStore.getState().clusterMarks?.[context]);
}

/** Requests that change KubeGlass, not the cluster; a read-only mark leaves them alone. */
const KUBEGLASS_OWN = [
  "/api/v1/me/",
  "/api/v1/connect/",
  "/api/v1/contexts/",
  "/api/v1/settings",
  "/api/v1/drift/policies",
  "/api/v1/drift/results",
  "/api/v1/helm/repos",
];

/** Sent with a request for another cluster than the tab's (internal/middleware: HeaderCluster). */
export const CLUSTER_HEADER = "X-KubeGlass-Cluster";

/** Sent on every request with the cluster the tab shows (internal/middleware: HeaderContext). */
export const CONTEXT_HEADER = "X-KubeGlass-Context";

/**
 * The cluster this tab's requests (CONTEXT_HEADER) and sockets (ctx=) say it
 * shows, which the server refuses when its session is on another. Nothing
 * until the server has confirmed it, or while a switch moves the session:
 * the requests made then are for the cluster it moves to.
 */
export function tabContext(): string | undefined {
  const { currentContext, contextConfirmed, isSwitchingContext } = useAppStore.getState();
  return contextConfirmed && !isSwitchingContext && currentContext ? currentContext : undefined;
}

/**
 * The cluster to name in a request (cluster, X-KubeGlass-Cluster) for a
 * change asked about while the tab showed asked: none while it still
 * does, as for any request of the tab's own cluster; asked once the tab
 * has moved on, and while it switches, when a request that names none
 * goes to the cluster switched to (switchingTo).
 */
export function clusterIfMoved(asked: string | undefined): string | undefined {
  const { currentContext, isSwitchingContext } = useAppStore.getState();
  return asked && (isSwitchingContext || asked !== (currentContext || undefined)) ? asked : undefined;
}

/**
 * The cluster a read made during a switch is for: the one switched to.
 * Until the server has moved the tab's session, a request that names no
 * cluster reaches the one being left (a Helm list, a problem card's log).
 * KubeGlass's own paths, the cluster list among them, and changes, which
 * were meant for the page shown, go as they are.
 */
export function switchingTo(path: string, method: string): string | undefined {
  const { isSwitchingContext, switchingContextName } = useAppStore.getState();
  if (!isSwitchingContext || !switchingContextName || (method !== "GET" && method !== "HEAD")) return undefined;
  const pathname = path.split("?")[0]!;
  if (!pathname.startsWith("/api/v1/") || pathname === "/api/v1/contexts" || KUBEGLASS_OWN.some((p) => pathname.startsWith(p))) return undefined;
  return switchingContextName;
}

/** Whether a request to path goes to a cluster the user marked read-only: the current one, or the one it names. */
export function sendsReadOnly(path: string, cluster?: string): boolean {
  if (!clusterMarksOf(cluster).readOnly) return false;
  const pathname = path.startsWith("/") ? path.split("?")[0]! : new URL(path, "http://x").pathname;
  return !KUBEGLASS_OWN.some((p) => pathname.startsWith(p));
}

/** What the server answers in read-only mode: get, list and watch pass, the rest don't. */
export function withReadOnly<T extends { verb: string; allowed: boolean; readOnly?: boolean }>(results: readonly T[]): T[] {
  return results.map((r) => (r.verb === "get" || r.verb === "list" || r.verb === "watch" ? r : { ...r, allowed: false, readOnly: true }));
}
