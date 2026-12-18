// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A kind's objects in a few namespaces, one list per namespace, for what
 * spans several of them: a project, an application in more than one. Each
 * namespace is asked on its own, so someone who may read only these
 * namespaces sees them. The first namespace's list is useObjects', kept
 * live by its watch; the others refresh at the user's refresh speed.
 * Other namespaces' lists start empty, never with the rows of those asked
 * before (a project switched to another), and loading names them.
 */
import { useQueries, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import { kubeRetry, usePollInterval } from "@/hooks/kube-query/polling";
import { apiClient, ApiError, P } from "@/lib/api";
import { slimKubeObject } from "@/lib/kube-objects";

import type { KindDef, KubeObject, Row, Summary } from "./types";
import { type ObjectList, useObjects } from "./useObjects";

interface ListResponse {
  data?: KubeObject[];
  summaries?: Record<string, Summary>;
  cells?: Record<string, unknown[]>;
}

const uidOf = (o: KubeObject) => o.metadata.uid ?? `${o.metadata.namespace ?? ""}/${o.metadata.name}`;

async function listIn(kind: KindDef, namespace: string, signal: AbortSignal): Promise<Row[]> {
  const q = new URLSearchParams({ namespace });
  if (!kind.columns) q.set("table", "1");
  const res = await apiClient.get<ListResponse>(`/api/v1/objects/${P(kind.group || "_core")}/${P(kind.version)}/${P(kind.resource)}?${q}`, { signal });
  const summaries = res?.summaries ?? {};
  return (res?.data ?? []).map((raw) => {
    const obj = slimKubeObject(raw);
    return { obj, summary: summaries[uidOf(obj)], cells: res?.cells?.[uidOf(obj)] };
  });
}

export interface ObjectsIn {
  data: ObjectList | undefined;
  /** No namespace's list has come yet. */
  isLoading: boolean;
  /** The namespaces whose lists haven't come yet. */
  loading: string[];
  /** Set when no namespace's list could be loaded. */
  error: Error | null;
  /** The namespaces whose lists couldn't be loaded, while others could. */
  failed: string[];
  /** Those of failed where the user may not list the kind (a 403). */
  forbidden: string[];
  refetch: () => void;
}

export function useObjectsIn(kind: KindDef | undefined, namespaces: readonly string[]): ObjectsIn {
  // The same namespaces in a new array are the same lists.
  const key = namespaces.join("\n");
  const [first, ...rest] = useMemo(() => (key ? key.split("\n") : []), [key]);
  // Without a namespace there is nothing to list: an empty one would mean all of them.
  const home = useObjects(first ? kind : undefined, { namespace: first });
  const poll = usePollInterval(30_000);
  // combine keeps the same array while no list changed, so the merged rows do too.
  const combine = useCallback((results: UseQueryResult<Row[]>[]) => results.map((r) => ({ rows: r.data, isLoading: r.isLoading, error: r.error, refetch: r.refetch })), []);
  const others = useQueries({
    queries: rest.map((ns) => ({
      queryKey: ["objects-in", kind?.group, kind?.resource, ns],
      queryFn: ({ signal }: { signal: AbortSignal }) => listIn(kind!, ns, signal),
      enabled: !!kind?.listable,
      staleTime: 15_000,
      refetchInterval: poll,
      retry: kubeRetry,
    })),
    combine,
  });

  const data = useMemo(() => {
    const parts = [home.data?.rows, ...others.map((o) => o.rows)];
    return parts.some(Boolean) ? { rows: parts.flatMap((r) => r ?? []) } : undefined;
  }, [home.data, others]);
  const lists = [{ ns: first ?? "", rows: home.data?.rows, isLoading: home.isLoading, error: home.error }, ...others.map((o, i) => ({ ...o, ns: rest[i] ?? "" }))];
  const unlisted = lists.filter((l) => l.error && !l.rows);
  const all = !!first && unlisted.length === lists.length;
  return {
    data,
    isLoading: !!first && !data && lists.some((l) => l.isLoading),
    loading: first ? lists.filter((l) => l.isLoading).map((l) => l.ns) : [],
    error: all ? (lists[0]?.error ?? null) : null,
    failed: all ? [] : unlisted.map((l) => l.ns),
    forbidden: all ? [] : unlisted.filter((l) => l.error instanceof ApiError && l.error.status === 403).map((l) => l.ns),
    refetch: () => {
      home.refetch();
      for (const o of others) void o.refetch();
    },
  };
}
