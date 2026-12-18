// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Lists of any kind, kept live. The list call loads the objects and the
 * server's summaries; /ws/watch then sends every change, which is applied to
 * the same cache entry, so a list never polls. The watch opens with the
 * list's version, so the server sends the objects again (a snapshot) only
 * when the list is out of date: after a reconnect, say.
 *
 * A list may show other clusters too (scope.clusters): each is listed and
 * watched on its own, naming its cluster, and every row then carries the
 * cluster it is from. The current cluster's list stays the one it is
 * without them, so it opens as fast.
 */
import { type Query, type QueryClient, useQueries, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { checkConnectionSoon } from "@/hooks/cluster/useHealthCheck";
import { kubeRetry, refusedOutright, usePollInterval } from "@/hooks/kube-query/polling";
import { useAllowedNamespaces } from "@/hooks/kube-query/resource-hooks";
import { usedAllowedNamespaces } from "@/lib/allowed-namespaces";
import { apiClient, ApiError, isDemoMode, P } from "@/lib/api";
import { runBulk } from "@/lib/bulk";
import { slimKubeObject } from "@/lib/kube-objects";
import { getInNamespace } from "@/lib/per-namespace";
import { WS_CLOSE_FORBIDDEN, WS_CLOSE_KUBECONFIG_CHANGED, wsRefusal, wsUrl } from "@/lib/ws-url";
import { useAppStore } from "@/stores/appStore";

import type { KindDef, KubeObject, Row, Summary } from "./types";

/** A printer column from the API server's Table format (kubectl get). */
export interface TableColumn {
  name: string;
  type: string;
  format?: string;
  description?: string;
  /** 0 is shown by kubectl get; higher only with -o wide. */
  priority?: number;
}

export interface ObjectList {
  rows: Row[];
  /** Printer columns, for kinds listed in table mode. */
  columns?: TableColumn[];
  /**
   * The server's name for exactly these rows (listVersion). Set only while
   * the rows are the list as it came; a watch event or snapshot drops it.
   */
  version?: string;
  /** Of the allowed namespaces listed one by one, those where the user may not list the kind (403). */
  refused?: string[];
  /** And those whose list failed otherwise. */
  failed?: string[];
}

interface ListResponse {
  data?: KubeObject[];
  summaries?: Record<string, Summary>;
  columns?: TableColumn[];
  cells?: Record<string, unknown[]>;
  listVersion?: string;
}

interface ObjectsScope {
  /** Empty for every namespace (or every allowed one). */
  namespace?: string;
  labelSelector?: string;
  /** Other clusters to list too, besides the current one. */
  clusters?: readonly string[];
  /**
   * A list many pages ask, such as the namespaces: refused, it isn't asked
   * again as each one mounts, for this cluster and identity
   * (refusedOutright); its refetch and its refresh interval still ask.
   */
  keepRefusal?: boolean;
}

const NONE: string[] = [];

/** Marks the query key of another cluster's list; the current cluster's has no cluster in it. */
const CLUSTER_KEY = "cluster";

/** Whether key, one of the ["objects", group, resource, …] lists, is another cluster's (useOtherClusters). */
export const isOtherClusterList = (key: readonly unknown[]): boolean => key[6] === CLUSTER_KEY;

const uidOf = (o: KubeObject) => o.metadata.uid ?? `${o.metadata.namespace ?? ""}/${o.metadata.name}`;

/** Kinds without hand-written columns use the server's printer columns. */
const tableMode = (kind: KindDef) => !kind.columns;

function objectsKey(kind: Pick<KindDef, "group" | "resource">, namespace: string, labelSelector: string, allowed: readonly string[]): readonly unknown[] {
  return ["objects", kind.group, kind.resource, namespace, labelSelector, namespace ? "" : allowed.join(",")];
}

/** Where objectsKey has the label selector. */
const SELECTOR_AT = 4;

/**
 * The rows to show while the list at key loads: those of the list before
 * it when that one lists the same kind in the same namespaces, by another
 * label selector (the list's filter refetching). Another namespace's rows
 * would show under the new one's name, so a list of other namespaces
 * starts empty and loading. The current cluster's key names no cluster: a
 * switch resets the lists in place (lib/context.ts), so none has the
 * other cluster's rows to keep.
 */
function rowsWhileLoading(key: readonly unknown[], previous: ObjectList | undefined, query: Query<ObjectList, Error, ObjectList, readonly unknown[]> | undefined): ObjectList | undefined {
  const before = query?.queryKey;
  if (!before || before.length !== key.length) return undefined;
  return before.every((part, i) => i === SELECTOR_AT || part === key[i]) ? previous : undefined;
}

function toRows(res: ListResponse | undefined): ObjectList {
  const summaries = res?.summaries ?? {};
  const cells = res?.cells;
  const rows = (res?.data ?? []).map((raw) => {
    const obj = slimKubeObject(raw);
    const uid = uidOf(obj);
    return { obj, summary: summaries[uid], cells: cells?.[uid] };
  });
  return { rows, columns: res?.columns, version: res?.listVersion };
}

/** The address of the kind's list in namespace ("" for every one). */
function listPath(kind: KindDef, namespace: string, labelSelector: string): string {
  const q = new URLSearchParams();
  if (namespace) q.set("namespace", namespace);
  if (labelSelector) q.set("labelSelector", labelSelector);
  if (tableMode(kind)) q.set("table", "1");
  const qs = q.toString();
  return `/api/v1/objects/${P(kind.group || "_core")}/${P(kind.version)}/${P(kind.resource)}${qs ? `?${qs}` : ""}`;
}

/** Lists the kind on the current cluster, or on cluster when given. */
async function fetchList(kind: KindDef, namespace: string, labelSelector: string, signal?: AbortSignal, cluster?: string): Promise<ObjectList> {
  return toRows(await apiClient.get<ListResponse>(listPath(kind, namespace, labelSelector), { signal, cluster }));
}

/**
 * Lists for every allowed namespace and merges them. Namespaces that fail
 * (usually 403) are left out unless all of them fail, and named.
 */
async function fetchAllowed(kind: KindDef, allowed: readonly string[], labelSelector: string, signal?: AbortSignal, cluster?: string): Promise<ObjectList> {
  // Every allowed namespace in one request (lib/per-namespace).
  const listIn = async (ns: string) => toRows(await getInNamespace<ListResponse>((n) => listPath(kind, n, labelSelector), ns, { signal, cluster }));
  const results = await Promise.allSettled(allowed.map(listIn));
  const lists = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (lists.length === 0) throw (results[0] as PromiseRejectedResult).reason;
  const unlisted = results.flatMap((r, i) => (r.status === "rejected" ? [{ ns: allowed[i]!, refused: r.reason instanceof ApiError && r.reason.status === 403 }] : []));
  const list: ObjectList = { rows: lists.flatMap((l) => l.rows), columns: lists[0]?.columns };
  const refused = unlisted.filter((u) => u.refused).map((u) => u.ns);
  const failed = unlisted.filter((u) => !u.refused).map((u) => u.ns);
  return { ...list, ...(refused.length > 0 ? { refused } : {}), ...(failed.length > 0 ? { failed } : {}) };
}

/**
 * Loads a kind's list into the cache entry useObjects reads, e.g. when the
 * pointer rests on its link, so the list opens with its rows.
 */
export function prefetchObjects(queryClient: QueryClient, kind: KindDef, namespace: string, allowedAll: string[]): Promise<void> {
  const ns = kind.namespaced && namespace && namespace !== "all" ? namespace : "";
  const allowed = kind.namespaced && !ns ? allowedAll : NONE;
  // Fills the cache only, like the deprecated prefetchQuery: no data back, errors dropped.
  return queryClient.query({
    queryKey: objectsKey(kind, ns, "", allowed),
    queryFn: ({ signal }) => (allowed.length ? fetchAllowed(kind, allowed, "", signal) : fetchList(kind, ns, "", signal)),
    staleTime: 15_000,
  }).then(() => undefined, () => undefined);
}

/** How another cluster's part of a list that shows several is doing; the current cluster's too. */
export interface ClusterListState {
  cluster: string;
  /** Its first list hasn't come yet. */
  loading: boolean;
  error: Error | null;
  /** How many of the rows are its. */
  count: number;
  live: boolean;
}

interface UseObjectsResult {
  data: ObjectList | undefined;
  isLoading: boolean;
  /** The current cluster's error; the others' are in clusters. */
  error: Error | null;
  /** The watch is connected, so the list is current; with several clusters, every one's. */
  live: boolean;
  /** How often the list refreshes while it isn't live; false while refreshing is paused. */
  pollMs: number | false;
  /** When the list last changed (load or watch event), ms since the epoch. */
  updatedAt: number;
  /** Each cluster's part, the current one first, when the list shows other clusters too. */
  clusters?: ClusterListState[];
  refetch: () => void;
}

export function useObjects(kind: KindDef | undefined, scope: ObjectsScope = {}): UseObjectsResult {
  const namespace = scope.namespace && scope.namespace !== "all" ? scope.namespace : "";
  const labelSelector = scope.labelSelector ?? "";
  const allowedAll = useAllowedNamespaces();
  const allowed = useMemo(() => (kind?.namespaced && !namespace ? allowedAll : NONE), [kind?.namespaced, namespace, allowedAll]);
  const key = useMemo(
    () => (kind ? objectsKey(kind, namespace, labelSelector, allowed) : ["objects", "none"]),
    [kind, namespace, labelSelector, allowed],
  );
  const queryClient = useQueryClient();
  const [live, setLive] = useState(false);
  // Without a watch the list refreshes at the user's refresh speed.
  const poll = usePollInterval(30_000);

  const keepRefusal = !!scope.keepRefusal;
  const refused = keepRefusal && refusedOutright(queryClient.getQueryState(key));
  const query = useQuery<ObjectList>({
    queryKey: key,
    queryFn: ({ signal }) => (allowed.length ? fetchAllowed(kind!, allowed, labelSelector, signal) : fetchList(kind!, namespace, labelSelector, signal)),
    enabled: !!kind && kind.listable,
    staleTime: live ? Infinity : 15_000,
    refetchInterval: live ? false : poll,
    retryOnMount: !refused,
    retry: kubeRetry,
    placeholderData: (previous, query) => rowsWhileLoading(key, previous, query),
  });

  // Users limited to some namespaces can't watch cluster-wide; poll instead.
  // The watch waits for the list, whose version saves it the snapshot.
  const listed = !kind?.listable || (query.status !== "pending" && !query.isPlaceholderData);
  const watchable = !!kind && allowed.length === 0 && !isDemoMode() && listed;
  useListWatch(queryClient, kind, namespace, labelSelector, key, watchable, setLive);

  const others = useOtherClusters(queryClient, kind, namespace, labelSelector, scope.clusters ?? NONE, poll);
  const current = useAppStore((s) => s.currentContext);
  const merged = useMemo(() => {
    if (others.length === 0) return undefined;
    const lists = [{ cluster: current, data: query.data }, ...others];
    const rows = lists.flatMap((l) => (l.data ? tagRows(l.cluster, l.data.rows) : []));
    const columns = lists.find((l) => l.data?.columns)?.data?.columns;
    const clusters: ClusterListState[] = [
      { cluster: current, loading: query.isLoading, error: query.error, count: query.data?.rows.length ?? 0, live },
      ...others.map((o) => ({ cluster: o.cluster, loading: o.loading, error: o.error, count: o.data?.rows.length ?? 0, live: o.live })),
    ];
    // No list until some cluster has answered with one, so a list still loading isn't empty.
    // The current cluster's namespaces left out; the others' are in their states.
    const data = lists.some((l) => l.data) ? { rows, columns, refused: query.data?.refused, failed: query.data?.failed } : undefined;
    return { data, clusters, updatedAt: Math.max(query.dataUpdatedAt, ...others.map((o) => o.updatedAt)) };
  }, [others, current, query.data, query.isLoading, query.error, query.dataUpdatedAt, live]);

  return {
    data: merged ? merged.data : query.data,
    isLoading: query.isLoading,
    error: query.error,
    live: live && (merged?.clusters.every((c) => c.live || !!c.error) ?? true),
    pollMs: poll,
    updatedAt: merged?.updatedAt ?? query.dataUpdatedAt,
    clusters: merged?.clusters,
    refetch: () => {
      void query.refetch();
      for (const o of others) o.refetch();
    },
  };
}

/** Rows as they came, each with its cluster, kept per row so a watch event re-renders only the rows it changed. */
const taggedRows = new WeakMap<Row, Row>();

function tagRows(cluster: string, rows: Row[]): Row[] {
  return rows.map((row) => {
    const known = taggedRows.get(row);
    if (known?.cluster === cluster) return known;
    const tagged = { ...row, cluster };
    taggedRows.set(row, tagged);
    return tagged;
  });
}

interface OtherClusterList {
  cluster: string;
  data: ObjectList | undefined;
  loading: boolean;
  error: Error | null;
  live: boolean;
  updatedAt: number;
  refetch: () => void;
}

/**
 * The kind's lists on other clusters than the current one, each with its
 * own watch, for a list that shows several. Each cluster uses the
 * namespaces the user limited it to, as the current one does.
 */
function useOtherClusters(queryClient: QueryClient, kind: KindDef | undefined, namespace: string, labelSelector: string, clusters: readonly string[], poll: number | false): OtherClusterList[] {
  const allowedBy = useAppStore((s) => s.allowedNamespacesByContext);
  const [liveSet, setLiveSet] = useState<ReadonlySet<string>>(() => new Set());
  const targets = useMemo(() => clusters.map((cluster) => {
    const allowed = kind?.namespaced && !namespace ? usedAllowedNamespaces(allowedBy?.[cluster]) ?? NONE : NONE;
    const key = kind ? [...objectsKey(kind, namespace, labelSelector, allowed), CLUSTER_KEY, cluster] : ["objects", "none", CLUSTER_KEY, cluster];
    return { cluster, allowed, key };
  }), [clusters, kind, namespace, labelSelector, allowedBy]);

  // combine keeps the same array while no list changed, so the merged list does too.
  const combine = useCallback((rs: UseQueryResult<ObjectList>[]) => rs.map((r, i) => ({
    cluster: targets[i]?.cluster ?? "",
    data: r.data,
    loading: r.isLoading,
    error: r.error,
    listed: r.status === "success" && !r.isPlaceholderData,
    updatedAt: r.dataUpdatedAt,
    refetch: r.refetch,
  })), [targets]);
  // No placeholderData: useQueries gives a query of a new key an observer
  // of its own, which has no rows from before to show.
  const results = useQueries({
    queries: targets.map((tgt) => ({
      queryKey: tgt.key,
      queryFn: ({ signal }: { signal: AbortSignal }) => (tgt.allowed.length
        ? fetchAllowed(kind!, tgt.allowed, labelSelector, signal, tgt.cluster)
        : fetchList(kind!, namespace, labelSelector, signal, tgt.cluster)),
      enabled: !!kind && kind.listable,
      staleTime: liveSet.has(tgt.cluster) ? Infinity : 15_000,
      refetchInterval: liveSet.has(tgt.cluster) ? false : poll,
      retry: kubeRetry,
    })),
    combine,
  });

  // A cluster is watched once its list is in, as the current one is.
  const watchedNames = targets.filter((tgt, i) => !!kind && tgt.allowed.length === 0 && !isDemoMode() && results[i]?.listed).map((tgt) => tgt.cluster).join("\n");
  const watched = useMemo(() => {
    const names = new Set(watchedNames.split("\n"));
    return targets.filter((tgt) => names.has(tgt.cluster));
  }, [targets, watchedNames]);
  useClusterWatches(queryClient, kind, namespace, labelSelector, watched, setLiveSet);

  return useMemo(() => results.map((r) => ({
    cluster: r.cluster,
    data: r.data,
    loading: r.loading,
    error: r.error,
    live: liveSet.has(r.cluster),
    updatedAt: r.updatedAt,
    refetch: () => void r.refetch(),
  })), [results, liveSet]);
}

interface WatchEvent {
  eventType: "ADDED" | "MODIFIED" | "DELETED";
  object: KubeObject;
  summary?: Summary;
}

/** Applies watch events to a list; pure, for tests. */
export function applyEvents(list: ObjectList, events: WatchEvent[]): ObjectList {
  if (events.length === 0) return list;
  const rows = list.rows.slice();
  const index = new Map(rows.map((r, i) => [uidOf(r.obj), i]));
  let removed = false;
  for (const evt of events) {
    const obj = slimKubeObject(evt.object);
    const uid = uidOf(obj);
    const at = index.get(uid);
    if (evt.eventType === "DELETED") {
      if (at !== undefined) {
        rows[at] = undefined as unknown as Row;
        index.delete(uid);
        removed = true;
      }
      continue;
    }
    // Printer cells don't come with events; keep the last ones until the
    // debounced refetch replaces them.
    const row: Row = { obj, summary: evt.summary, cells: at !== undefined ? rows[at]?.cells : undefined };
    if (at === undefined) {
      index.set(uid, rows.length);
      rows.push(row);
    } else {
      rows[at] = row;
    }
  }
  return { columns: list.columns, rows: removed ? rows.filter(Boolean) : rows };
}

/** A list with the printer cells read for some of its rows (by uid); the rest stay as they are. */
export function withCells(list: ObjectList, cells: ReadonlyMap<string, unknown[]>): ObjectList {
  if (cells.size === 0) return list;
  let changed = false;
  const rows = list.rows.map((row) => {
    const next = cells.get(uidOf(row.obj));
    if (!next) return row;
    changed = true;
    return { ...row, cells: next };
  });
  return changed ? { ...list, rows } : list;
}

function sameSummary(a: Summary | undefined, b: Summary | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a) as (keyof Summary)[];
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

/**
 * Replaces a list with a watch snapshot, keeping printer cells by uid. A row
 * whose object (same resourceVersion) and summary haven't changed is kept as
 * is, so the snapshot that follows every list load re-renders nothing.
 */
export function applySnapshot(list: ObjectList | undefined, items: KubeObject[], summaries: Record<string, Summary> = {}): ObjectList {
  const previous = new Map((list?.rows ?? []).map((r) => [uidOf(r.obj), r]));
  return {
    columns: list?.columns,
    rows: items.map((raw) => {
      const uid = uidOf(raw);
      const old = previous.get(uid);
      const summary = summaries[uid];
      const version = raw.metadata.resourceVersion;
      if (old && version && old.obj.metadata.resourceVersion === version && sameSummary(old.summary, summary)) return old;
      return { obj: slimKubeObject(raw), summary, cells: old?.cells };
    }),
  };
}

const FLUSH_MS = 150;
/**
 * A table list's printer cells come with its list only. After objects
 * change, the cells of up to CELLS_ROWS_READ of them are read on their own
 * (their rows of the Table form) CELLS_REFRESH_MS later; more than that,
 * and the list is read again, each time waiting twice as long while they
 * keep changing, up to CELLS_REFRESH_MAX_MS. A busy kind (policy reports,
 * certificate requests) was read in full every 2 s.
 */
const CELLS_REFRESH_MS = 1500;
const CELLS_REFRESH_MAX_MS = 30_000;
const CELLS_ROWS_READ = 10;
/** How many times a row whose read failed is read again before the list is read for its cells. */
const CELLS_ROW_TRIES = 3;

interface WatchTarget {
  queryClient: QueryClient;
  resource: string;
  group: string;
  version: string;
  namespace: string;
  labelSelector: string;
  /** Printer cells come with lists only, so they are listed again after events. */
  table: boolean;
  /** The cache entry the watch keeps current. */
  key: () => readonly unknown[];
  /** The current cluster when the socket opened; messages after a switch are dropped. */
  context: string;
  /** Another cluster than the current one, which the socket names. */
  cluster?: string;
  setLive: (live: boolean) => void;
}

/**
 * Keeps the cache entry at target.key current over /ws/watch, and says
 * through setLive whether it is. Events are applied in small batches so a
 * busy namespace doesn't re-render on every change. Returns what stops it.
 */
function watchList(target: WatchTarget): () => void {
  const { queryClient, resource, group, version, namespace, labelSelector, table, key, context, cluster, setLive } = target;
  let ws: WebSocket | undefined;
  let closed = false;
  let attempt = 0;
  let pending: WatchEvent[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let cellsTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  // The objects whose cells are out of date, by uid, and how long the next read waits.
  let stale = new Map<string, KubeObject>();
  let cellsWait = CELLS_REFRESH_MS;
  // How many times each row's read failed, by uid.
  const failedReads = new Map<string, number>();
  // A row's reads failed past their tries: the list is read next, for its cells.
  let listNext = false;

  /** Reads the rows of objects in Table form, one at a time by name, and puts their cells on their rows. */
  const readRows = async (objects: KubeObject[]) => {
    const path = `/api/v1/objects/${P(group || "_core")}/${P(version)}/${P(resource)}`;
    const cells = new Map<string, unknown[]>();
    const results = await runBulk(objects, async (obj) => {
      const q = new URLSearchParams();
      if (obj.metadata.namespace) q.set("namespace", obj.metadata.namespace);
      q.set("table", "1");
      q.set("fieldSelector", `metadata.name=${obj.metadata.name}`);
      const res = await apiClient.get<ListResponse>(`${path}?${q}`, { cluster });
      for (const [uid, row] of Object.entries(res?.cells ?? {})) cells.set(uid, row);
    });
    if (closed) return;
    queryClient.setQueryData<ObjectList>(key(), (old) => (old ? withCells(old, cells) : old));
    // A row whose read failed is read again, after the wait a 429 asks
    // for; one gone (404) has nothing to read. Past CELLS_ROW_TRIES the
    // list is read once for its cells, after the list's wait: a quiet
    // watch reads it no other time, and the row kept old cells until a
    // reload.
    let wait = 0;
    results.forEach((r, i) => {
      const obj = objects[i]!;
      const uid = uidOf(obj);
      if (r.status === "fulfilled") {
        failedReads.delete(uid);
        return;
      }
      const err = r.reason as unknown;
      const tries = (failedReads.get(uid) ?? 0) + 1;
      if (err instanceof ApiError && err.status === 404) {
        failedReads.delete(uid);
        return;
      }
      if (tries > CELLS_ROW_TRIES) {
        failedReads.delete(uid);
        listNext = true;
        if (!stale.has(uid)) stale.set(uid, obj);
        wait = Math.max(wait, cellsWait);
        return;
      }
      failedReads.set(uid, tries);
      if (!stale.has(uid)) stale.set(uid, obj);
      wait = Math.max(wait, err instanceof ApiError && err.retryAfterMs !== undefined ? err.retryAfterMs : cellsWait);
    });
    if (wait > 0 && stale.size > 0 && !cellsTimer) cellsTimer = setTimeout(refreshCells, wait);
  };
  const refreshCells = () => {
    cellsTimer = undefined;
    const objects = [...stale.values()];
    stale = new Map();
    if (objects.length <= CELLS_ROWS_READ && !listNext) {
      cellsWait = CELLS_REFRESH_MS;
      void readRows(objects);
      return;
    }
    listNext = false;
    cellsWait = Math.min(cellsWait * 2, CELLS_REFRESH_MAX_MS);
    void queryClient.invalidateQueries({ queryKey: key(), exact: true });
  };

  const flush = () => {
    flushTimer = undefined;
    const events = pending;
    pending = [];
    queryClient.setQueryData<ObjectList>(key(), (old) => (old ? applyEvents(old, events) : old));
    if (!table) return;
    for (const evt of events) {
      if (evt.eventType !== "DELETED") stale.set(uidOf(evt.object), evt.object);
    }
    if (stale.size > 0) cellsTimer ??= setTimeout(refreshCells, cellsWait);
  };
  const queue = (events: WatchEvent[]) => {
    pending.push(...events);
    flushTimer ??= setTimeout(flush, FLUSH_MS);
  };

  const connect = () => {
    const params = new URLSearchParams({ resource, version });
    if (group) params.set("group", group);
    if (namespace) params.set("namespace", namespace);
    if (labelSelector) params.set("labelSelector", labelSelector);
    // The rows as listed: the server sends no snapshot if they are current.
    const since = queryClient.getQueryData<ObjectList>(key())?.version;
    if (since) params.set("listVersion", since);
    ws = new WebSocket(wsUrl("/ws/watch", params, { cluster }));
    ws.onopen = () => { attempt = 0; };
    ws.onmessage = (e) => {
      // A message still in flight from before a cluster switch.
      if (useAppStore.getState().currentContext !== context) return;
      let msg: { type?: string; payload?: unknown };
      try { msg = JSON.parse(e.data as string) as typeof msg; } catch { return; }
      const payload = (typeof msg.payload === "string" ? JSON.parse(msg.payload) : msg.payload) as unknown;
      if (msg.type === "resource_watch_snapshot") {
        const snap = payload as { items?: KubeObject[]; summaries?: Record<string, Summary> };
        pending = [];
        queryClient.setQueryData<ObjectList>(key(), (old) => applySnapshot(old, snap.items ?? [], snap.summaries));
        setLive(true);
      } else if (msg.type === "resource_watch_resumed") {
        // The list is current; only changes follow.
        setLive(true);
      } else if (msg.type === "resource_watch") {
        queue([payload as WatchEvent]);
      } else if (msg.type === "resource_watch_batch") {
        queue(payload as WatchEvent[]);
      }
    };
    ws.onclose = (e) => {
      setLive(false);
      if (closed) return;
      // Refused (the user may not list or watch this here): asking again
      // can't change that until the cluster or Act As does, which opens a
      // new watch; the list polls meanwhile.
      if (e.code === WS_CLOSE_FORBIDDEN) return;
      // The cluster's kubeconfig entry changed: open again on the new
      // clients soon; nothing is down.
      if (e.code === WS_CLOSE_KUBECONFIG_CHANGED) {
        attempt = 0;
        retryTimer = setTimeout(connect, 250 + 250 * Math.random());
        return;
      }
      // Refused for another cluster than the session's: the app moves to
      // that one, which opens a new socket; retrying covers the rest.
      // Any other close may be the server stopping: check the connection
      // now, and once it is back (backendHealthy) the watch opens again.
      if (!wsRefusal(e)) checkConnectionSoon();
      // Back off up to 30 s; the list keeps its last state meanwhile and
      // React Query polls while the watch is down.
      const delay = Math.min(1000 * 2 ** attempt++, 30_000) * (1 + Math.random() / 2);
      retryTimer = setTimeout(connect, delay);
    };
  };
  // A short delay lets StrictMode's mount, unmount, mount settle first.
  const start = setTimeout(connect, 50);

  return () => {
    closed = true;
    clearTimeout(start);
    clearTimeout(flushTimer);
    clearTimeout(cellsTimer);
    clearTimeout(retryTimer);
    ws?.close();
    setLive(false);
  };
}

/** What every watch of a list reopens for: Act As, the backend coming back and the current cluster. */
function useWatchScope() {
  const actAs = useAppStore((s) => (s.impersonation ? `${s.impersonation.user}\n${s.impersonation.groups.join(",")}` : ""));
  const backendHealthy = useAppStore((s) => s.backendHealthy);
  // A socket is for one cluster: switching opens a new one, once the
  // switch has ended. Opened during it, it names no cluster and is the
  // session's, which is moving.
  const context = useAppStore((s) => s.currentContext);
  const switching = useAppStore((s) => s.isSwitchingContext);
  return { actAs, backendHealthy, context, switching };
}

/** Keeps the current cluster's list at key current over /ws/watch (watchList). */
function useListWatch(queryClient: QueryClient, kind: KindDef | undefined, namespace: string, labelSelector: string, key: readonly unknown[], enabled: boolean, setLive: (live: boolean) => void): void {
  const { actAs, backendHealthy, context, switching } = useWatchScope();
  const keyRef = useRef(key);
  useEffect(() => { keyRef.current = key; }, [key]);

  const group = kind?.group ?? "";
  const version = kind?.version ?? "";
  const resource = kind?.resource ?? "";
  const table = kind ? tableMode(kind) : false;

  useEffect(() => {
    if (!enabled || !resource || !backendHealthy || switching) return;
    return watchList({ queryClient, resource, group, version, namespace, labelSelector, table, key: () => keyRef.current, context, setLive });
  }, [enabled, resource, group, version, namespace, labelSelector, table, queryClient, actAs, backendHealthy, switching, context, setLive]);
}

/** One watch per other cluster a list shows, each naming its cluster; setLive says which are live. */
function useClusterWatches(queryClient: QueryClient, kind: KindDef | undefined, namespace: string, labelSelector: string, targets: readonly { cluster: string; key: readonly unknown[] }[], setLive: (update: (live: ReadonlySet<string>) => ReadonlySet<string>) => void): void {
  const { actAs, backendHealthy, context, switching } = useWatchScope();
  const group = kind?.group ?? "";
  const version = kind?.version ?? "";
  const resource = kind?.resource ?? "";
  const table = kind ? tableMode(kind) : false;

  useEffect(() => {
    if (!resource || !backendHealthy || switching || targets.length === 0) return;
    const live = (cluster: string) => (on: boolean) => setLive((prev) => {
      if (prev.has(cluster) === on) return prev;
      const next = new Set(prev);
      if (on) next.add(cluster); else next.delete(cluster);
      return next;
    });
    const stops = targets.map((tgt) => watchList({
      queryClient, resource, group, version, namespace, labelSelector, table,
      key: () => tgt.key, context, cluster: tgt.cluster, setLive: live(tgt.cluster),
    }));
    return () => { for (const stop of stops) stop(); };
  }, [targets, resource, group, version, namespace, labelSelector, table, queryClient, actAs, backendHealthy, switching, context, setLive]);
}
