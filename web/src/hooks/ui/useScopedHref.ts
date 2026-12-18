// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Links to other objects and pages carry the cluster and namespace in view
 * (?ctx=, ?ns=) as the address bar does, so one opened in a new tab
 * (⌘-click, middle-click) or copied opens the same cluster and namespace,
 * whatever another tab switched to since.
 */
import { useCallback } from "react";
import { useLocation } from "react-router";

import { namespaceInPath } from "@/hooks/ui/useUrlScope";
import { useAppStore } from "@/stores/appStore";

interface Scope {
  ctx?: string;
  /** The namespace in view, "all" for every one. */
  ns?: string;
  /** More than one cluster: the address names the cluster then (useUrlScope). */
  multipleClusters: boolean;
}

/**
 * href with the cluster and namespace in view, as useUrlScope keeps them in
 * the address. A link to another cluster (one with ctx already) keeps its
 * own, and isn't given this one's namespace; a page with the namespace in
 * its path gets none.
 */
export function scopedHref(href: string, scope: Scope): string {
  const hashAt = href.indexOf("#");
  const hash = hashAt >= 0 ? href.slice(hashAt) : "";
  const rest = hashAt >= 0 ? href.slice(0, hashAt) : href;
  const queryAt = rest.indexOf("?");
  const path = queryAt >= 0 ? rest.slice(0, queryAt) : rest;
  const q = new URLSearchParams(queryAt >= 0 ? rest.slice(queryAt + 1) : "");
  const elsewhere = q.has("ctx") && q.get("ctx") !== scope.ctx;
  if (scope.multipleClusters && scope.ctx && !q.has("ctx")) q.set("ctx", scope.ctx);
  if (!elsewhere && scope.ns && !q.has("ns") && !namespaceInPath(path)) q.set("ns", scope.ns);
  const search = q.toString();
  return `${path}${search ? `?${search}` : ""}${hash}`;
}

/** scopedHref for the cluster and namespace in view now. */
export function useScopedHref(): (href: string) => string {
  const ctx = useAppStore((s) => s.currentContext);
  const ns = useAppStore((s) => s.currentNamespace);
  // With several clusters the address names the one in view; with one there is nothing to name.
  const multipleClusters = new URLSearchParams(useLocation().search).has("ctx");
  return useCallback((href: string) => scopedHref(href, { ctx, ns, multipleClusters }), [ctx, ns, multipleClusters]);
}
