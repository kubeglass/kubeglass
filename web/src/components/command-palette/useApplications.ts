// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Applications for the command palette, so typing an app's name opens its page. */
import { useMemo } from "react";

import { useCronJobs, useDaemonSets, useDeployments, useStatefulSets } from "@/hooks/kube-query";
import { type Application, type ApplicationInput, buildApplications } from "@/lib/applications";

import { compareRank, type Rank, rankText } from "./rank";

/** Every application in the cluster, grouped from its workloads; empty until enabled. */
export function useApplications(enabled: boolean): Application[] {
  const { data: deployments } = useDeployments("all", { enabled });
  const { data: statefulSets } = useStatefulSets("all", { enabled });
  const { data: daemonSets } = useDaemonSets("all", { enabled });
  const { data: cronJobs } = useCronJobs("all", { enabled });
  return useMemo(() => (enabled
    ? buildApplications({ deployments, statefulSets, daemonSets, cronJobs } as ApplicationInput)
    : []), [enabled, deployments, statefulSets, daemonSets, cronJobs]);
}

/**
 * Applications with the query in their name, best match first (rankText):
 * the whole name, then its start, the start of a word in it, anywhere in it.
 * Among equal matches those in here, the namespace in view, come first.
 */
export function matchApplications(apps: readonly Application[], query: string, limit = 6, here?: string): Application[] {
  const q = query.trim();
  if (q.length < 2) return [];
  const away = (app: Application) => Number(app.namespace !== here);
  return apps
    .map((app) => ({ app, rank: rankText(q, app.name) }))
    .filter((x): x is { app: Application; rank: Rank } => x.rank !== undefined)
    .sort((a, b) => compareRank(a.rank, b.rank) || away(a.app) - away(b.app) || a.app.name.localeCompare(b.app.name))
    .slice(0, limit)
    .map((x) => x.app);
}
