// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The last lines a container wrote before it stopped, for problems the logs
 * explain: a crash loop, an out-of-memory kill, a failed job.
 */
import { useQuery } from "@tanstack/react-query";

import { apiClient } from "@/lib/api";

/** How many lines are fetched. */
const TAIL_LINES = 40;

/** Problems whose last run's logs usually say why. */
export const LAST_RUN_EXPLAINS = new Set(["CrashLoop", "OOMKilled", "InitFailing", "Failed", "JobFailed", "CronJobFailing"]);

export interface LastRunTarget {
  namespace: string;
  pod: string;
  container?: string;
  /**
   * Ask for the previous container's logs first (kubectl logs -p). That is
   * the last run once the container runs again; while it waits to restart,
   * the current logs are the last run's and -p finds nothing.
   */
  previous: boolean;
  /** The pod's cluster, when it isn't the current one (a problem of another cluster). */
  cluster?: string;
}

/** The lines of a log, without the empty last one. */
export function logLines(text: string): string[] {
  const lines = text.split("\n");
  while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();
  return lines;
}

/** The line that says why, by how bad each line says things are (lib/log-reason). */
export { reasonLine } from "@/lib/log-reason";

async function fetchLines(target: LastRunTarget, previous: boolean, signal: AbortSignal): Promise<string[] | null> {
  const params = new URLSearchParams({ tailLines: String(TAIL_LINES) });
  if (target.container) params.set("container", target.container);
  if (previous) params.set("previous", "true");
  try {
    // The server answers text/plain; a log that is one JSON line stays text.
    const text = await apiClient.getText(
      `/api/v1/namespaces/${encodeURIComponent(target.namespace)}/pods/${encodeURIComponent(target.pod)}/log?${params}`,
      { signal, cluster: target.cluster },
    );
    return logLines(text);
  } catch {
    // Not started yet, already gone, or not allowed: say nothing.
    return null;
  }
}

/** The last run's lines, or an empty list when there are none to show. */
export function useLastRunLog(target: LastRunTarget | undefined, enabled = true) {
  return useQuery({
    queryKey: ["last-run-log", target?.namespace, target?.pod, target?.container, target?.previous, target?.cluster],
    enabled: enabled && !!target,
    staleTime: 60_000,
    retry: false,
    queryFn: async ({ signal }) => {
      if (!target) return [];
      const first = await fetchLines(target, target.previous, signal);
      if (first && first.length > 0) return first;
      return (await fetchLines(target, !target.previous, signal)) ?? first ?? [];
    },
  });
}
