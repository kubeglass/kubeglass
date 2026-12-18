// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The order of the Rightsizing table. By saving (the default), as the
 * server sorts: containers near their limits, then those without requests,
 * then the over-provisioned by the share of the CPU and memory savings
 * each frees (a tenth of both ranks with a fifth of either), then those
 * without limits. Or by one column: the workload's name, or what it would
 * free in CPU or in memory.
 */
import type { RightsizingRecommendation } from "@/hooks/operations/useRightsizing";

export interface RightsizingSort {
  key: "saving" | "container" | "cpu" | "memory";
  desc: boolean;
}

const CATEGORY_ORDER: Record<string, number> = { "under-provisioned": 0, "no-requests": 1, "over-provisioned": 2, "no-limits": 3 };

const share = (part: number | undefined, total: number) => (total > 0 ? (part ?? 0) / total : 0);
/** The workload a row is for: its controller, or the pod without one. */
const workload = (r: RightsizingRecommendation) => r.owner?.name ?? r.podName;
const name = (r: RightsizingRecommendation) => `${r.namespace}/${workload(r)}/${r.containerName}/${r.podName}`;

export function rightsizingOrder(recs: readonly RightsizingRecommendation[], sort: RightsizingSort): RightsizingRecommendation[] {
  const cpuTotal = recs.reduce((a, r) => a + (r.cpuSavingsMillis ?? 0), 0);
  const memTotal = recs.reduce((a, r) => a + (r.memorySavingsBytes ?? 0), 0);
  const saving = (r: RightsizingRecommendation) => share(r.cpuSavingsMillis, cpuTotal) + share(r.memorySavingsBytes, memTotal);
  const bySaving = (a: RightsizingRecommendation, b: RightsizingRecommendation) =>
    (CATEGORY_ORDER[a.category] ?? 9) - (CATEGORY_ORDER[b.category] ?? 9) || saving(b) - saving(a) || name(a).localeCompare(name(b));
  const dir = sort.desc ? -1 : 1;
  const compare = (a: RightsizingRecommendation, b: RightsizingRecommendation): number => {
    switch (sort.key) {
      case "container":
        return dir * workload(a).localeCompare(workload(b)) || dir * a.containerName.localeCompare(b.containerName) || bySaving(a, b);
      case "cpu":
      case "memory": {
        // Rows that save nothing in this resource stay below those that do, either way round.
        const v = (r: RightsizingRecommendation) => (sort.key === "cpu" ? r.cpuSavingsMillis : r.memorySavingsBytes) ?? 0;
        const va = v(a), vb = v(b);
        if ((va > 0) !== (vb > 0)) return va > 0 ? -1 : 1;
        return dir * (va - vb) || bySaving(a, b);
      }
      default:
        return bySaving(a, b);
    }
  };
  return [...recs].sort(compare);
}
