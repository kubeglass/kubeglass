// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Each kubeconfig context's state for the palette's @ list, as the cluster
 * switcher and the Clusters page show it (fleetRows.ts), from the same
 * check: a context whose credential plugin isn't installed says so before
 * it is picked.
 */
import { useMemo } from "react";

import { buildRows, type FleetRow, shortStateText } from "@/components/fleet/fleetRows";
import { useClustersProblems } from "@/hooks/cluster/useProblems";
import type { KubeContext } from "@/types/cluster";

/** The state in a few words by context name, while enabled; "Checking…" ones are left out. */
export function useContextStates(contexts: readonly (KubeContext | string)[] | undefined, current: string, enabled: boolean): Map<string, string> {
  const list = useMemo(() => (contexts ?? []).map((c) => (typeof c === "string" ? { name: c, cluster: c, isCurrent: c === current } : c)), [contexts, current]);
  const { data: problems, error } = useClustersProblems(enabled && list.length > 0);
  return useMemo(() => {
    if (!enabled) return new Map<string, string>();
    const rows: FleetRow[] = buildRows({ contexts: list, problems, problemsError: error, current, pinned: [] });
    return new Map(rows.filter((r) => r.state !== "checking").map((r) => [r.name, shortStateText(r)]));
  }, [enabled, list, problems, error, current]);
}
