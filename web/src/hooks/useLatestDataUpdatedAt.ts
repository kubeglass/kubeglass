// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";

function findLatestDataUpdatedAt(queryClient: ReturnType<typeof useQueryClient>) {
  let latest = 0;
  for (const query of queryClient.getQueryCache().getAll()) {
    if (query.state.dataUpdatedAt > latest) {
      latest = query.state.dataUpdatedAt;
    }
  }
  return latest || undefined;
}

/**
 * Returns the latest `dataUpdatedAt` timestamp across all React Query caches.
 *
 * Uses `useSyncExternalStore` to subscribe to the query cache without
 * triggering setState during another component's render — avoiding the
 * "Cannot update a component while rendering a different component" warning.
 */
export function useLatestDataUpdatedAt() {
  const queryClient = useQueryClient();
  const cache = queryClient.getQueryCache();

  const subscribe = useCallback(
    (onStoreChange: () => void) => cache.subscribe(onStoreChange),
    [cache],
  );

  const getSnapshot = useCallback(
    () => findLatestDataUpdatedAt(queryClient),
    [queryClient],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}