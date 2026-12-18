// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** The timeline (api.TimelineResponse): changes, events and containers that stopped, newest first. */

import { useQuery } from "@tanstack/react-query";

import type { ChangeEntry, HistoryState } from "@/hooks/observability/useChanges";
import { apiClient } from "@/lib/api";
import type { APIEnvelope } from "@/types/core";

// Types

export interface TimelineResource {
  kind: string;
  name: string;
  namespace: string;
}

export interface TimelineEntry {
  timestamp: string;
  source: "change" | "event" | "pod-transition";
  severity: "info" | "warning" | "error";
  category: string;
  /** An event's reason, a change's action, or what happened to a container. */
  title: string;
  detail: string;
  resource?: TimelineResource;
  count: number;
  /** The component that reported an event: "kubelet", "default-scheduler". */
  actor?: string;
  /** The container an event is about, or the one that stopped. */
  container?: string;
  /** The recorded change, for source "change". */
  change?: ChangeEntry;
  /** What a container that stopped says, for the UI's own words (timeline-text's entryTitle and entryDetail). */
  code?: "container-exited" | "container-oom-killed" | "container-restarted" | "container-failed";
  /** The values code's words take: container, exitCode, restarts. */
  params?: Record<string, string>;
  /** Set when the entry stands for a run of like ones (a bulk delete), this one the newest. */
  group?: TimelineGroup;
}

/** A run of like entries the server folded into one (api.TimelineGroup). */
export interface TimelineGroup {
  /** How many entries, the one that stands for them included. */
  count: number;
  /** When the oldest of them happened. */
  since: string;
  /** The objects they are about, newest first, each once. */
  names: string[];
}

/**
 * What the timeline read of a source of entries when that was less than
 * the namespace asked for or the whole cluster, or was read one namespace
 * at a time (api.TimelineSource).
 */
export interface TimelineSource {
  /** "events", or "pods" for the containers that stopped. */
  resource: "events" | "pods";
  /** The namespaces it was read in one at a time; with none, nothing of it was read. */
  namespaces?: string[];
  /** The namespaces it wasn't read in because the user may not list it there. */
  denied?: string[];
  /** The user may not list it across the cluster, so namespaces and denied are the ones the server found to read it in instead. */
  clusterDenied?: boolean;
  /** How many namespaces it wasn't read in: the server reads at most 25 one at a time. */
  leftOut?: number;
  /** Why a read failed other than for permission, the first that did; the next refresh reads it again. */
  error?: string;
}

interface TimelineWindow {
  start: string;
  end: string;
}

interface TimelineData {
  entries: TimelineEntry[];
  total: number;
  window: TimelineWindow;
  /** When the change record starts being complete; absent when nothing records the cluster. */
  changesSince?: string;
  /** When the record of automatic changes starts, when that is later than changesSince. */
  changesAutomaticSince?: string;
  /** Whether the cluster's own records were read yet (ChangesResponse.history). */
  changesHistory?: HistoryState;
  /** Events and pods, when the timeline couldn't read all of them or read them one namespace at a time. */
  sources?: TimelineSource[];
}

// Query options

interface UseTimelineOptions {
  /** Filter to a specific namespace. */
  namespace?: string;
  /** Without a namespace, these ones (the cluster's allowed namespaces) rather than every namespace. */
  namespaces?: readonly string[];
  /** Lookback window as a Go duration (e.g. "1h", "30m", "6h"). */
  window?: string;
  /** Kind filter (e.g. "Pod", "Deployment"). */
  kind?: string;
  /** Max entries to return. */
  limit?: number;
  /** Include changes controllers made on their own, such as an autoscaler setting replicas. */
  automatic?: boolean;
  /** Only changes, only events, or only warnings, picked before the limit cuts the list. */
  show?: "changes" | "events" | "warnings";
  /** Whether the query is enabled. */
  enabled?: boolean;
}

// Hook

export function useTimeline(opts: UseTimelineOptions = {}) {
  const { namespace, window, kind, limit, automatic, show, enabled = true } = opts;
  const namespaces = namespace ? "" : (opts.namespaces ?? []).join(",");

  return useQuery({
    queryKey: ["timeline", namespace, namespaces, window, kind, limit, automatic, show] as const,
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams();
      if (namespace) params.set("namespace", namespace);
      else if (namespaces) params.set("namespaces", namespaces);
      if (window) params.set("window", window);
      if (kind) params.set("kind", kind);
      if (limit) params.set("limit", String(limit));
      if (automatic) params.set("automatic", "true");
      if (show) params.set("show", show);

      const qs = params.toString();
      const url = `/api/v1/timeline${qs ? `?${qs}` : ""}`;

      const res = await apiClient.get<APIEnvelope<TimelineData>>(url, { signal });
      return res?.data;
    },
    enabled,
    staleTime: 15_000,
    refetchInterval: 15_000,
    // The entries before stay while the window, kind or limit changes, not
    // for another namespace, whose name they would show under.
    placeholderData: (previous, query) => (query && query.queryKey[1] === namespace && query.queryKey[2] === namespaces ? previous : undefined),
  });
}
