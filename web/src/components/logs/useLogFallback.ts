// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Logs over HTTP, for sources whose WebSocket can't connect (a proxy that
 * drops upgrades) and for demo mode: each pod's container is read with
 * GET …/pods/{pod}/log, again every 5 seconds while it runs.
 */
import { useQueries } from "@tanstack/react-query";
import { useMemo } from "react";

import { type LogSource, mergeByTime, nextLogLineId, type StreamLogEntry, type StreamProblem } from "@/hooks/observability/useLogStream";
import { splitAnsi } from "@/lib/ansi";
import { apiClient, ApiError, isDemoMode, P } from "@/lib/api";
import { jsonLevel, lineLevel, tryParseJson } from "@/lib/log-utils";

import { ALL_LOG_LINES } from "./log-model";

/** The time the API server puts in front of each line with timestamps=true. */
const K8S_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\s/;

/** A log fetched with timestamps=true, as stream entries. */
export function parseLogText(text: string, pod: string, container?: string): StreamLogEntry[] {
  const out: StreamLogEntry[] = [];
  let at = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const m = K8S_TIME.exec(line);
    if (m) at = Date.parse(m[1]!) || at;
    // Color codes are drawn, not shown, and the level, the filter and copy read the text.
    const { text: message, spans } = splitAnsi(m ? line.slice(m[0].length) : line);
    const { isJson, parsed } = tryParseJson(message);
    const declared = isJson ? jsonLevel(parsed) : undefined;
    const { level, known } = declared ? { level: declared, known: true } : lineLevel(message);
    out.push({ id: nextLogLineId(), at, level, levelKnown: known, message, ...(spans && { spans }), isJson, parsed, podName: pod, containerName: container });
  }
  return out;
}

/** An HTTP error as the message a stream would have sent, so both read the same. */
function problemMessage(err: unknown, pod: string): string {
  if (err instanceof ApiError) {
    if (err.status === 404) return `pods "${pod}" not found`;
    if (err.status === 403) return `forbidden: ${err.serverMessage || err.message}`;
    return err.serverMessage || err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

export function useLogFallback({ namespace, sources, tailLines, sinceTime, previous, maxLines, enabled, cluster }: {
  namespace: string;
  sources: readonly LogSource[];
  tailLines: number;
  sinceTime?: string;
  previous: boolean;
  maxLines: number;
  enabled: boolean;
  /** The cluster to read when it isn't the one the app shows (a dock tab's own). */
  cluster?: string;
}): { logs: StreamLogEntry[]; problems: StreamProblem[]; loading: boolean } {
  const demo = isDemoMode();
  const targets = useMemo(
    () => (enabled ? sources.flatMap((s) => s.pods.split(",").filter(Boolean).map((pod) => ({ pod, container: s.container, follow: s.follow }))) : []),
    [enabled, sources],
  );
  const results = useQueries({
    queries: targets.map((target) => ({
      queryKey: ["pod-log-text", namespace, target.pod, target.container, tailLines, sinceTime, previous, cluster ?? ""],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const params = new URLSearchParams({ timestamps: "true", tailLines: String(tailLines > 0 ? tailLines : ALL_LOG_LINES) });
        if (target.container) params.set("container", target.container);
        if (previous) params.set("previous", "true");
        if (sinceTime) params.set("sinceSeconds", String(Math.max(1, Math.ceil((Date.now() - Date.parse(sinceTime)) / 1000))));
        try {
          return { text: await apiClient.getText(`/api/v1/namespaces/${P(namespace)}/pods/${P(target.pod)}/log?${params}`, { signal, cluster }) };
        } catch (err) {
          // A pod's error is shown with its lines rather than failing the query.
          return { text: "", problem: problemMessage(err, target.pod) };
        }
      },
      // A run that finished doesn't change; the demo's sample doesn't either.
      refetchInterval: target.follow && !previous && !demo ? 5_000 : (false as const),
      retry: false,
    })),
    combine,
  });

  const { data, loading } = results;
  const logs = useMemo(() => {
    const all = targets.flatMap((target, i) => linesOf(data[i], target.pod, target.container));
    return mergeByTime([], all, maxLines);
  }, [data, targets, maxLines]);
  const problems = useMemo(
    () => targets.flatMap((target, i): StreamProblem[] => {
      const message = data[i]?.problem;
      return message ? [{ pod: target.pod, container: target.container, message }] : [];
    }),
    [data, targets],
  );
  return { logs, problems, loading };
}

interface Fetched {
  text: string;
  problem?: string;
}

/**
 * Parsed lines per answer. A poll that brings the same log keeps the same
 * answer object (React Query shares unchanged data), so its lines keep
 * their ids and the rows on screen stay as they are.
 */
const parsed = new WeakMap<Fetched, StreamLogEntry[]>();
function linesOf(answer: Fetched | undefined, pod: string, container?: string): StreamLogEntry[] {
  if (!answer) return [];
  let lines = parsed.get(answer);
  if (!lines) {
    lines = parseLogText(answer.text, pod, container);
    parsed.set(answer, lines);
  }
  return lines;
}

function combine(results: Array<{ data?: Fetched; isPending: boolean }>): { data: Array<Fetched | undefined>; loading: boolean } {
  return { data: results.map((r) => r.data), loading: results.some((r) => r.isPending) };
}
