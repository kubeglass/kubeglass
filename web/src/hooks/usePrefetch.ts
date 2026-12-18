// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Route-level prefetching - preloads JS chunks and API data on hover/focus. */
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef } from "react";

import { prefetchNamespacedList, prefetchNodes } from "@/hooks/kube-query/resource-hooks";
import { usedAllowedNamespaces } from "@/lib/allowed-namespaces";
import { preloadRoute } from "@/pages/routes";
import { useAppStore } from "@/stores/appStore";

/** Data the pages show, loaded into the cache their hooks read. Their code comes from preloadRoute. */
const ROUTE_DATA: Record<
  string,
  {
    /** Namespaced lists the page shows. */
    lists?: string[];
    /** Whether the page shows the node list. */
    nodes?: boolean;
  }
> = {
  "/apps": { lists: ["deployments", "pods"] },
};

/**
 * usePrefetch - prefetch route chunks and data on hover/focus intent.
 *
 * Returns a `prefetch(path)` function and a `linkProps(path)` helper
 * that attaches onMouseEnter/onFocus handlers automatically.
 */
export function usePrefetch() {
  const queryClient = useQueryClient();
  // Track which routes have already been prefetched to avoid redundant work.
  const prefetchedRef = useRef(new Set<string>());

  const prefetch = useCallback(
    (path: string) => {
      if (prefetchedRef.current.has(path)) return;
      prefetchedRef.current.add(path);

      // Prefetch the page's code (no-op if already loaded), and for a hub its first tab's.
      preloadRoute(path).catch(() => {
        // Chunk load failed - remove from cache so it retries next time.
        prefetchedRef.current.delete(path);
      });

      const config = ROUTE_DATA[path];
      if (!config) return;

      // Load the page's lists into the cache entries its hooks read.
      const { currentNamespace, currentContext, allowedNamespacesByContext } = useAppStore.getState();
      const allowed = usedAllowedNamespaces(allowedNamespacesByContext[currentContext]) ?? [];
      for (const resource of config.lists ?? []) {
        void prefetchNamespacedList(queryClient, resource, currentNamespace, allowed);
      }
      if (config.nodes) void prefetchNodes(queryClient);
    },
    [queryClient],
  );

  /**
   * Returns onMouseEnter and onFocus props for a navigation link.
   * Attach these to any clickable element that navigates to `path`.
   */
  const linkProps = useCallback(
    (path: string) => ({
      onMouseEnter: () => prefetch(path),
      onFocus: () => prefetch(path),
    }),
    [prefetch],
  );

  return { prefetch, linkProps };
}
