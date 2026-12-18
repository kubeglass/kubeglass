// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The clusters lists show. The current cluster is the default, and alone
 * it stays the fastest way; the user can add others in the cluster switcher
 * (Show in lists). Lists then load each cluster on its own, show every
 * row's cluster, and act on a row on its own cluster.
 *
 * What the user picked (fleetStore.listClusters) holds the cluster that
 * was current at the time too, so switching to another cluster of the set
 * keeps the same lists.
 */
import { useMemo } from "react";

import { useContexts } from "@/hooks/kube-query";
import type { Row } from "@/kinds/types";
import { useAppStore } from "@/stores/appStore";
import { MAX_LIST_CLUSTERS, useFleetStore } from "@/stores/fleetStore";

/** The clusters lists show: the current one first, then those picked that the kubeconfig still has. */
export function listClustersFor(current: string, picked: readonly string[], known?: readonly string[]): string[] {
  const others = picked.filter((c) => c !== current && (!known || known.includes(c)));
  return [current, ...others];
}

/** Picks a cluster for lists, or drops it; the current cluster is always shown and isn't a pick. */
export function toggleListCluster(picked: readonly string[], current: string, cluster: string): string[] {
  if (cluster === current) return [...picked];
  if (picked.includes(cluster)) {
    const rest = picked.filter((c) => c !== cluster);
    // Only the current cluster left: lists are back to showing it alone.
    return rest.some((c) => c !== current) ? rest : [];
  }
  const withCurrent = picked.includes(current) ? [...picked] : [current, ...picked];
  return withCurrent.length < MAX_LIST_CLUSTERS ? [...withCurrent, cluster] : withCurrent;
}

export interface ListClusters {
  /** Every cluster lists show, the current one first. */
  all: string[];
  /** Those besides the current one; empty while lists show it alone. */
  others: string[];
}

/** The clusters lists show now. */
export function useListClusters(): ListClusters {
  const current = useAppStore((s) => s.currentContext);
  const picked = useFleetStore((s) => s.listClusters);
  const { data: contexts } = useContexts({ enabled: picked.length > 0 });
  const known = useMemo(() => contexts?.map((c) => c.name), [contexts]);
  return useMemo(() => {
    const all = listClustersFor(current, picked, known);
    return { all, others: all.slice(1) };
  }, [current, picked, known]);
}

/**
 * An address of the app on cluster: following it switches there first
 * (useUrlScope reads ctx). Without a cluster, href as it is.
 */
export function withCluster(href: string, cluster: string | undefined): string {
  if (!cluster) return href;
  const [path, hash] = href.split("#", 2) as [string, string | undefined];
  const q = new URLSearchParams(path.includes("?") ? path.slice(path.indexOf("?") + 1) : "");
  q.set("ctx", cluster);
  return `${path.split("?")[0]}?${q.toString()}${hash !== undefined ? `#${hash}` : ""}`;
}

/** The row is another cluster's than the current one, in a list that shows several. */
export function isOtherCluster(row: Pick<Row, "cluster">, current: string): row is { cluster: string } {
  return !!row.cluster && row.cluster !== current;
}
