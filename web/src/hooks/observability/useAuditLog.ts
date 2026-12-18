// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Audit log hooks.
 *
 * Polls GET /api/v1/audit/events with optional filters, which the server
 * applies to the whole log it keeps, and pages back through older events
 * with the `before` sequence cursor.
 */

import { type InfiniteData, useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";

import { kubeRetry, refreshEvery } from "@/hooks/kube-query/polling";
import { apiClient } from "@/lib/api";

// Types

export interface AuditEvent {
  seq: number;
  timestamp: string;
  RequestID?: string;
  UserID?: string;
  UserGroups?: string[];
  /** The identity the user acted as (Act As); absent for their own changes, and from events recorded before 2026-10. */
  ActAsUser?: string;
  ActAsGroups?: string[];
  Action: string;
  Resource: string;
  APIGroup?: string;
  Name?: string;
  Namespace?: string;
  Context?: string;
  Result: string;
  ErrorMessage?: string;
  Details?: Record<string, string>;
  Duration?: number;
}

interface AuditEventsResponse {
  /** The newest of the events that match, oldest first. */
  events: AuditEvent[];
  /** How many match, these and the older ones. */
  total: number;
  /**
   * When the log started, with KubeGlass. A log that started again numbers
   * its events from 1 again, so seq alone doesn't tell them apart. Servers
   * before 2026-10 don't say.
   */
  logStart?: string;
}

export interface AuditFilters {
  action?: string;
  result?: string;
  /** Words that each appear in the user (or the one acted as), action, resource, name, namespace or cluster. */
  q?: string;
  user?: string;
  resource?: string;
  /** A cluster's changes, with those to KubeGlass itself, which are on none; without it, every cluster's. */
  context?: string;
  limit?: number;
}

// Query keys

const auditKeys = {
  all: ["audit"] as const,
  events: (filters?: AuditFilters) =>
    [...auditKeys.all, "events", filters ?? {}] as const,
};

// Hook

type AuditPages = InfiniteData<AuditEventsResponse, number>;

/**
 * Whether now is from a log that started again since was (KubeGlass
 * restarted, and its sequence numbers with it): it started at another
 * time, or, from a server that doesn't say, its newest event is older.
 */
function startedAgain(was: AuditEventsResponse, now: AuditEventsResponse): boolean {
  if (was.logStart && now.logStart) return was.logStart !== now.logStart;
  return (now.events.at(-1)?.seq ?? 0) < (was.events.at(-1)?.seq ?? 0);
}

/**
 * The first page of pages, made from newest, the newest page as the server
 * has it now. With older pages under it, it keeps the events that left the
 * newest page since, as the next page starts below them. A log that
 * started again is newest alone.
 */
function withNewest(pages: AuditPages | undefined, newest: AuditEventsResponse): AuditEventsResponse {
  const first = pages?.pages[0];
  if (!pages || pages.pages.length < 2 || !first) return newest;
  if (startedAgain(first, newest)) return newest;
  const from = newest.events[0]?.seq ?? Infinity;
  return { events: [...first.events.filter((e) => e.seq < from), ...newest.events], total: newest.total };
}

/**
 * The events that match filters, newest page first; the next page is the
 * one before, older events that match, while there are any. Every 15
 * seconds the newest page is asked for again; the older ones are fetched
 * when asked for, and what is before a cursor doesn't change, so a
 * refresh keeps them rather than asking for each again.
 */
export function useAuditEvents(filters: AuditFilters = {}) {
  const qc = useQueryClient();
  const queryKey = auditKeys.events(filters);
  // When the log of the newest page fetched started: an older page kept
  // from another log isn't this one's, whatever its cursor.
  const logStart = useRef<string | undefined>(undefined);
  return useInfiniteQuery({
    queryKey,
    queryFn: async ({ signal, pageParam }) => {
      const cached = qc.getQueryData<AuditPages>(queryKey);
      if (pageParam) {
        const i = cached?.pageParams.indexOf(pageParam) ?? -1;
        const kept = i > 0 ? cached?.pages[i] : undefined;
        if (kept && kept.logStart === logStart.current) return kept;
      }
      const params: Record<string, string> = {};
      if (pageParam) params.before = String(pageParam);
      if (filters.limit) params.limit = String(filters.limit);
      if (filters.action) params.action = filters.action;
      if (filters.result) params.result = filters.result;
      if (filters.q) params.q = filters.q;
      if (filters.user) params.user = filters.user;
      if (filters.resource) params.resource = filters.resource;
      if (filters.context) params.context = filters.context;

      const res = await apiClient.get<AuditEventsResponse>(
        "/api/v1/audit/events",
        { params, signal },
      );
      const page: AuditEventsResponse = { events: res?.events ?? [], total: res?.total ?? 0, logStart: res?.logStart };
      if (pageParam) return page;
      logStart.current = page.logStart;
      return withNewest(cached, page);
    },
    initialPageParam: 0,
    // The events older than this page's oldest, while more match than it holds.
    getNextPageParam: (last) => (last.events.length && last.total > last.events.length ? last.events[0]!.seq : undefined),
    // Only admins may read it: a refusal is asked once, and not on a timer (refreshEvery).
    retry: kubeRetry,
    refetchInterval: refreshEvery(15_000),
    staleTime: 10_000,
    // Served by KubeGlass itself, not the cluster, so it loads while the
    // cluster is unreachable (when the onlineManager pauses everything else).
    networkMode: "always",
  });
}
