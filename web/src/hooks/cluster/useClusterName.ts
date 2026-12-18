// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useCallback, useMemo } from "react";

import { useContexts } from "@/hooks/kube-query";
import { type ClusterName, clusterName } from "@/lib/cluster-names";
import { useAppStore } from "@/stores/appStore";

/** A cluster's name to show (lib/cluster-names.ts); the current cluster's without a context. */
export function useClusterName(context?: string): ClusterName {
  const current = useAppStore((s) => s.currentContext);
  const ctx = context ?? current;
  // Tests stub the store without marks.
  const own = useAppStore((s) => s.clusterMarks?.[ctx]?.displayName);
  const { data: contexts } = useContexts();
  const fromKubeconfig = contexts?.find((c) => c.name === ctx)?.displayName;
  return useMemo(() => clusterName(ctx, { displayName: own }, fromKubeconfig), [ctx, own, fromKubeconfig]);
}

/** Any cluster's name to show, for lists of clusters. */
export function useClusterNameOf(): (context: string) => ClusterName {
  const marks = useAppStore((s) => s.clusterMarks);
  const { data: contexts } = useContexts();
  return useCallback((context: string) => clusterName(context, marks?.[context], contexts?.find((c) => c.name === context)?.displayName), [marks, contexts]);
}
