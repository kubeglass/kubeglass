// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Real-time Kubernetes resource watching via WebSocket with React Query cache updates. */

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useRef, useState  } from "react";

import type { Summary } from "@/kinds/types";
import { isDemoMode } from "@/lib/api";
import { detailQueryKey, summaryQueryKey } from "@/lib/detail-key";
import { slimKubeList, slimKubeObject } from "@/lib/kube-objects";
import { WS_CLOSE_FORBIDDEN, wsRefusal, wsUrl } from "@/lib/ws-url";
import { useAppStore } from "@/stores/appStore";

/**
 * Maximum events to buffer before the React Query cache is populated.
 * Beyond this limit, the oldest events are dropped (FIFO). Prevents
 * unbounded memory growth during cluster event storms.
 */
const MAX_EVENT_BUFFER = 500;

/**
 * Maximum time (ms) to hold buffered events before discarding them.
 * If the React Query cache never populates (query disabled, network
 * failure), the buffer is cleared after this timeout to prevent
 * indefinite memory retention.
 */
const EVENT_BUFFER_TIMEOUT_MS = 5_000;

/** Minimal shape of a Kubernetes resource with metadata, used for cache matching. */
interface KubeResourceItem {
  metadata?: { name?: string; namespace?: string };
  [key: string]: unknown;
}

/** Shape of a watch event payload sent by the backend ResourceWatcher. */
interface WatchEventPayload<T extends Record<string, unknown> = Record<string, unknown>> {
  eventType: "ADDED" | "MODIFIED" | "DELETED";
  resource: string;
  group: string;
  version: string;
  namespace: string;
  name: string;
  resourceVersion: string;
  object: T;
  /** The server's summary of the object (internal/status). */
  summary?: Summary;
}

/** The WebSocket Message envelope from the backend hub. */
interface WsMessage {
  type: string;
  sessionID: string;
  channel: string;
  payload: string | WatchEventPayload;
  timestamp: string;
}

interface UseResourceWatchOptions {
  /** The Kubernetes resource kind in plural form (e.g. "pods", "deployments", "events"). */
  resource: string;
  /** Namespace to watch. Empty string or undefined = cluster-wide (all namespaces). */
  namespace?: string;
  /** The React Query cache key to update when events arrive. */
  queryKey: unknown[];
  /** API group (e.g. "apps" for deployments). Empty for core resources. */
  group?: string;
  /** API version. Defaults to "v1". */
  version?: string;
  /** Whether watching is enabled. Defaults to true. */
  enabled?: boolean;
  /** Max reconnect attempts before giving up. Defaults to 10. */
  maxReconnectAttempts?: number;
}

interface UseResourceWatchResult {
  /** Whether the watch is live: its snapshot came, and events follow. */
  connected: boolean;
  /** Whether we're in the process of reconnecting. */
  reconnecting: boolean;
  /** Number of live events received in this session. */
  eventsReceived: number;
}

function itemKey(ns: string | undefined, name: string | undefined): string {
  return `${ns ?? ""}\0${name ?? ""}`;
}

/**
 * Applies watch events, in order, to a list of Kubernetes resources: one
 * copy of the list and one index of it for the whole batch, however many
 * events it has. Returns items itself when nothing changed.
 *
 * Pure, for live events and buffered-event replay alike. The server
 * merges events per object, so ADDED and MODIFIED both mean "this is the
 * object now": insert it or replace it.
 */
export function applyEventsToList(items: KubeResourceItem[], events: readonly WatchEventPayload[]): KubeResourceItem[] {
  if (events.length === 0) return items;
  let next: (KubeResourceItem | undefined)[] | undefined;
  let index: Map<string, number> | undefined;
  let removed = false;
  for (const evt of events) {
    if (evt.eventType !== "ADDED" && evt.eventType !== "MODIFIED" && evt.eventType !== "DELETED") continue;
    if (!index) {
      index = new Map();
      for (let i = 0; i < items.length; i++) index.set(itemKey(items[i]!.metadata?.namespace, items[i]!.metadata?.name), i);
    }
    const key = itemKey(evt.namespace, evt.name);
    const at = index.get(key);
    if (evt.eventType === "DELETED") {
      if (at === undefined) continue;
      next ??= items.slice();
      next[at] = undefined;
      index.delete(key);
      removed = true;
      continue;
    }
    next ??= items.slice();
    const obj = slimKubeObject(evt.object as KubeResourceItem);
    if (at === undefined) {
      index.set(key, next.length);
      next.push(obj);
    } else {
      next[at] = obj;
    }
  }
  if (!next) return items;
  return removed ? next.filter((it): it is KubeResourceItem => it !== undefined) : (next as KubeResourceItem[]);
}

/**
 * The namespaces an every-namespace list of allowed namespaces holds:
 * ["pods", "", "blog,shop"] (resource-hooks' listKey) holds blog and shop.
 */
function allowedOf(qk: readonly unknown[]): Set<string> | undefined {
  return qk.length === 3 && qk[1] === "" && typeof qk[2] === "string" && qk[2] ? new Set(qk[2].split(",")) : undefined;
}

/**
 * Replaces a list with a watch snapshot. A cluster-wide snapshot also
 * replaces the per-namespace lists already in the cache, and those of the
 * allowed namespaces.
 */
export function applySnapshot(queryClient: QueryClient, key: readonly unknown[], items: KubeResourceItem[]): void {
  queryClient.setQueryData(key, items);
  if (key[1] !== "") return;
  const resource = key[0];
  for (const query of queryClient.getQueryCache().findAll({ queryKey: [resource] })) {
    const qk = query.queryKey;
    const allowed = allowedOf(qk);
    if (allowed) {
      queryClient.setQueryData(qk, items.filter((it) => allowed.has(it.metadata?.namespace ?? "")));
      continue;
    }
    if (qk.length !== 2 || typeof qk[1] !== "string" || qk[1] === "") continue;
    queryClient.setQueryData(qk, items.filter((it) => it.metadata?.namespace === qk[1]));
  }
}

/**
 * Applies watch events to the namespaces' list caches (["pods", "shop"]),
 * one update per namespace, and to the open detail pages' caches.
 */
export function patchRelatedCaches(queryClient: QueryClient, resource: string, events: readonly WatchEventPayload[]): void {
  const byNamespace = new Map<string, WatchEventPayload[]>();
  for (const evt of events) {
    if (!evt.namespace) continue;
    const list = byNamespace.get(evt.namespace);
    if (list) list.push(evt);
    else byNamespace.set(evt.namespace, [evt]);
  }
  for (const [namespace, evts] of byNamespace) {
    if (queryClient.getQueryData([resource, namespace]) === undefined) continue;
    queryClient.setQueryData<KubeResourceItem[]>([resource, namespace], (old) => (Array.isArray(old) ? applyEventsToList(old, evts) : old));
  }
  // Every namespace, of the allowed ones (["pods", "", "blog,shop"]): theirs.
  if (byNamespace.size > 0) {
    for (const query of queryClient.getQueryCache().findAll({ queryKey: [resource, ""] })) {
      const allowed = allowedOf(query.queryKey);
      const evts = allowed && events.filter((evt) => allowed.has(evt.namespace));
      if (!evts?.length) continue;
      queryClient.setQueryData<KubeResourceItem[]>(query.queryKey, (old) => (Array.isArray(old) ? applyEventsToList(old, evts) : old));
    }
  }
  for (const evt of events) {
    const detailKey = detailQueryKey(evt.group, resource, evt.namespace, evt.name);
    if (evt.eventType === "MODIFIED") {
      if (queryClient.getQueryData(detailKey) === undefined) continue;
      queryClient.setQueryData<Record<string, unknown>>(detailKey, (old) => {
        if (!old) return old;
        // The page shows the whole object, kubectl's last-applied copy
        // included, as the detail response has it: without managedFields
        // only, unlike the slimmed lists. apiVersion and kind come from the
        // detail response; watch objects may lack them.
        const { managedFields: _managedFields, ...metadata } = (evt.object.metadata ?? {}) as Record<string, unknown>;
        return { ...evt.object, metadata, apiVersion: old.apiVersion, kind: old.kind };
      });
      // The header and the problem banner say what the summary says.
      if (evt.summary) queryClient.setQueryData(summaryQueryKey(evt.group, resource, evt.namespace, evt.name), evt.summary);
    } else if (evt.eventType === "DELETED") {
      void queryClient.invalidateQueries({ queryKey: detailKey, exact: true });
    } else if (evt.eventType === "ADDED" && queryClient.getQueryState(detailKey)?.status === "error") {
      // One of the name of an object a page shows as gone: the page shows it.
      void queryClient.invalidateQueries({ queryKey: detailKey, exact: true });
    }
  }
}

/**
 * useResourceWatch - Real-time Kubernetes resource watching via WebSocket.
 *
 * Opens a WebSocket to `/ws/watch` and receives ADDED, MODIFIED, DELETED events
 * from the Kubernetes watch API. Updates the React Query cache in real-time so
 * pages reflect changes instantly without waiting for the next polling interval.
 *
 * Falls back gracefully: if the WebSocket disconnects, existing polling hooks
 * continue working. This hook is purely additive.
 *
 * @returns `{ connected, reconnecting, eventsReceived }` - live status of the watch connection.
 */
export function useResourceWatch({
  resource,
  namespace = "",
  queryKey,
  group = "",
  version = "v1",
  enabled = true,
  maxReconnectAttempts = 10,
}: UseResourceWatchOptions): UseResourceWatchResult {
  // Hooks must be called unconditionally per Rules of Hooks
  const demo = isDemoMode();
  // Reconnect when "Act As" changes, so events come for the new identity,
  // and when the tab switches cluster.
  const actAs = useAppStore((s) => (s.impersonation ? `${s.impersonation.user}\n${s.impersonation.groups.join(",")}` : ""));
  const context = useAppStore((s) => s.currentContext);
  // A socket opened during a switch names no cluster, so it would be on the
  // one the session is leaving: it opens when the switch ends.
  const switching = useAppStore((s) => s.isSwitchingContext);

  const queryClient = useQueryClient();
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectCountRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const connectDelayRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  // Whether this watch counts as live (its snapshot came): the status bar
  // counts it, and polling of what it covers slows down.
  const liveRef = useRef(false);
  // Generation counter: each effect invocation bumps this so that stale
  // onclose handlers (from a previous mount in React StrictMode) are ignored.
  const generationRef = useRef(0);

  const [connected, setConnected] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [eventsReceived, setEventsReceived] = useState(0);

  // Events that arrive before the React Query cache is populated are
  // buffered here and replayed once the cache has data.
  const eventBufferRef = useRef<WatchEventPayload[]>([]);
  const bufferFlushTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const bufferTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Stored in refs so the connect() callback and the main effect don't
  // need to list them as dependencies - preventing WebSocket churn when
  // React re-renders but the logical watch target hasn't changed.
  const queryKeyRef = useRef(queryKey);
  const resourceRef = useRef(resource);
  const namespaceRef = useRef(namespace);
  const groupRef = useRef(group);
  const versionRef = useRef(version);
  const enabledRef = useRef(enabled);
  const maxReconnectAttemptsRef = useRef(maxReconnectAttempts);
  // Layout effects run before other effects, so callbacks always see current values.
  useLayoutEffect(() => {
    queryKeyRef.current = queryKey;
    resourceRef.current = resource;
    namespaceRef.current = namespace;
    groupRef.current = group;
    versionRef.current = version;
    enabledRef.current = enabled;
    maxReconnectAttemptsRef.current = maxReconnectAttempts;
  });

  const cleanup = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (connectDelayRef.current) {
      clearTimeout(connectDelayRef.current);
      connectDelayRef.current = null;
    }
  }, []);

  /**
   * Applies watch events to the React Query cache: the list the watch
   * keeps, in one update for the batch.
   *
   * The cache stores arrays of Kubernetes objects (as returned by list endpoints).
   * We update in place so the UI re-renders immediately.
   *
   * Events arriving before the cache is populated are buffered and replayed
   * once the initial fetch completes.
   */
  const applyCacheUpdates = useCallback(
    (events: readonly WatchEventPayload[]) => {
      const currentKey = queryKeyRef.current;

      queryClient.setQueryData<KubeResourceItem[]>(currentKey, (oldData) => {
        // If the cache is not yet populated, buffer the events for replay.
        if (!oldData || !Array.isArray(oldData)) {
          eventBufferRef.current.push(...events);
          // Enforce buffer cap - drop oldest events when full.
          if (eventBufferRef.current.length > MAX_EVENT_BUFFER) {
            eventBufferRef.current = eventBufferRef.current.slice(-Math.floor(MAX_EVENT_BUFFER / 2));
          }
          // Start a flush timer that periodically checks if the cache is ready.
          if (!bufferFlushTimerRef.current) {
            bufferFlushTimerRef.current = setInterval(() => {
              const data = queryClient.getQueryData<KubeResourceItem[]>(currentKey);
              if (data && Array.isArray(data) && eventBufferRef.current.length > 0) {
                // Replay buffered events
                const buffered = eventBufferRef.current.splice(0);
                queryClient.setQueryData<KubeResourceItem[]>(currentKey, (current) => (current && Array.isArray(current) ? applyEventsToList(current, buffered) : current));
                if (bufferFlushTimerRef.current) {
                  clearInterval(bufferFlushTimerRef.current);
                  bufferFlushTimerRef.current = null;
                }
              }
            }, 200);
            // Safety timeout: clear buffer if cache never populates.
            bufferTimeoutRef.current = setTimeout(() => {
              eventBufferRef.current = [];
              if (bufferFlushTimerRef.current) {
                clearInterval(bufferFlushTimerRef.current);
                bufferFlushTimerRef.current = null;
              }
            }, EVENT_BUFFER_TIMEOUT_MS);
          }
          return oldData;
        }

        return applyEventsToList(oldData, events);
      });

      // A cluster-wide watch also keeps the per-namespace lists and the open
      // detail page current; polling slows down once a watch is live.
      if (currentKey[1] === "") patchRelatedCaches(queryClient, currentKey[0] as string, events);
    },
    [queryClient]
  );

  // Stable connect function - reads everything from refs so its identity
  // never changes across renders and will not cause the effect to re-fire.
  // Lets the reconnect timer call the latest connect without a circular reference.
  const connectRef = useRef<() => void>(() => {});
  const connect = useCallback(() => {
    if (!enabledRef.current || !mountedRef.current) return;

    // Clear any pending reconnect timer (but NOT connectDelayRef - the
    // caller already handled that).
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }

    // Capture the generation at the time of this connection so stale
    // onclose / onmessage handlers from a previous React StrictMode mount
    // cycle are silently ignored.
    const gen = generationRef.current;

    // Build the WebSocket URL with query params matching the backend HandleWatch handler.
    const curResource = resourceRef.current;
    const curNamespace = namespaceRef.current;
    const curGroup = groupRef.current;
    const curVersion = versionRef.current;
    const params = new URLSearchParams({ resource: curResource });
    if (curNamespace) params.set("namespace", curNamespace);
    if (curGroup) params.set("group", curGroup);
    if (curVersion && curVersion !== "v1") params.set("version", curVersion);

    const cluster = useAppStore.getState().currentContext;
    const ws = new WebSocket(wsUrl("/ws/watch", params));
    wsRef.current = ws;

    // Live once the snapshot has come, as useObjects counts a list's watch:
    // an open socket whose List the server can't make (a user who may read
    // only some namespaces) sends errors, not objects, and polling of what it
    // covers must not slow down for it.
    const goLive = () => {
      if (liveRef.current) return;
      liveRef.current = true;
      setConnected(true);
      // Update global watch connection count for the StatusBar indicator.
      useAppStore.getState().incrementWatchConnected();
      // Register this resource so polling hooks can reduce their intervals.
      useAppStore.getState().registerWatchResource(`${curResource}/${curNamespace}`);
    };

    ws.onopen = () => {
      // Stale connection from a previous generation - close silently.
      if (gen !== generationRef.current) {
        ws.close();
        return;
      }
      reconnectCountRef.current = 0;
      setReconnecting(false);

      // Note: No application-level heartbeat is needed here. The server
      // implements WebSocket-level Ping/Pong keepalive (runPingPong), which
      // keeps connections alive through load balancers and detects dead peers.
      // A client-side heartbeat would send compressed data frames that trigger
      // a gorilla/websocket decompression reader bug (double-close -> log noise).
    };

    ws.onmessage = (event) => {
      if (gen !== generationRef.current) return;
      // A message still in flight from before a cluster switch.
      if (useAppStore.getState().currentContext !== cluster) return;
      try {
        const msg = JSON.parse(event.data as string) as WsMessage;

        if (msg.type === "resource_watch") {
          // A single event; several come as resource_watch_batch.
          const payload = (
            typeof msg.payload === "string"
              ? JSON.parse(msg.payload)
              : msg.payload
          ) as WatchEventPayload;

          applyCacheUpdates([payload]);
          setEventsReceived((n) => n + 1);
        } else if (msg.type === "resource_watch_snapshot") {
          // Every object the watch covers, sent once when it starts.
          const snapshot = (typeof msg.payload === "string" ? JSON.parse(msg.payload) : msg.payload) as { items?: KubeResourceItem[] };
          applySnapshot(queryClient, queryKeyRef.current, slimKubeList(snapshot.items ?? []));
          goLive();
        } else if (msg.type === "resource_watch_resumed") {
          goLive();
        } else if (msg.type === "resource_watch_batch") {
          // Micro-batched events - apply all in a single React Query update.
          const payloads = (
            typeof msg.payload === "string"
              ? JSON.parse(msg.payload)
              : msg.payload
          ) as WatchEventPayload[];

          applyCacheUpdates(payloads);
          setEventsReceived((n) => n + payloads.length);
        }
        // Silently ignore other message types (ping, error, etc.).
      } catch (e) {
        // Non-JSON or malformed messages - ignore.
        if (import.meta.env.DEV) console.warn('Failed to parse WebSocket message as JSON', e);
      }
    };

    ws.onclose = (event) => {
      // Stale connection - the effect has already been cleaned up and
      // possibly re-mounted (React StrictMode). Do not reconnect.
      if (gen !== generationRef.current) return;
      // Refused for another cluster than the session's: the app moves to
      // that one, which reconnects; the backoff below covers the rest.
      wsRefusal(event);

      // Decrement global watch count when disconnecting (guard against double-decrement).
      if (liveRef.current) {
        liveRef.current = false;
        useAppStore.getState().decrementWatchConnected();
        // Unregister so polling hooks resume normal intervals.
        useAppStore.getState().unregisterWatchResource(`${curResource}/${curNamespace}`);
      }

      setConnected(false);

      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }

      // Refused (the user may not list or watch this here): asking again
      // can't change that until the cluster or Act As does, which opens a
      // new watch. Polling carries on at its normal pace.
      if (event?.code === WS_CLOSE_FORBIDDEN) {
        setReconnecting(false);
        return;
      }

      // Reconnect with exponential backoff + wide jitter (stagger
      // multiple watches so they don't all hit the backend at once).
      // Skip reconnection when the backend is known-unreachable to avoid
      // futile connection attempts - the connect-on-recovery effect below
      // will re-establish watches once health is restored.
      const backendUp = useAppStore.getState().backendHealthy;
      if (backendUp && reconnectCountRef.current < maxReconnectAttemptsRef.current) {
        setReconnecting(true);
        const baseDelay = Math.min(1000 * Math.pow(2, reconnectCountRef.current), 30_000);
        // Wide jitter (0-50% of base) spreads reconnects across time.
        const jitter = baseDelay * 0.5 * Math.random();
        reconnectTimerRef.current = setTimeout(() => {
          if (gen !== generationRef.current) return;
          reconnectCountRef.current++;
          connectRef.current();
        }, baseDelay + jitter);
      } else {
        setReconnecting(false);
      }
    };

    ws.onerror = (event) => {
      if (gen !== generationRef.current) return;
      // Log in development for easier debugging of connection failures.
      if (import.meta.env.DEV) {
        console.warn(
          `[useResourceWatch] WebSocket error for ${curResource}${curNamespace ? `/${curNamespace}` : ''}:`,
          event,
        );
      }
      // onclose will fire after onerror - reconnect logic lives there.
    };
  }, [applyCacheUpdates, queryClient]);
  useEffect(() => { connectRef.current = connect; }, [connect]);

  // Connect on mount / when the watched resource or namespace changes.
  // The connect function is stable (deps: [applyCacheUpdate] which is
  // stable), so this effect only re-fires when resource/namespace/group/
  // version/enabled actually change - not on every render.
  useEffect(() => {
    // In demo mode, skip all WebSocket connections - data comes from mock API.
    if (demo || switching) return;

    mountedRef.current = true;
    reconnectCountRef.current = 0;
    // Bump generation so any in-flight async callbacks (onclose, onmessage)
    // from the previous mount cycle become stale and are ignored.
    generationRef.current++;

    // Small delay before opening the WebSocket. This lets React StrictMode
    // complete its mount -> unmount -> mount cycle without creating a throwaway
    // connection that the backend immediately tears down, avoiding the
    // "context canceled" / EPIPE errors seen in development.
    const gen = generationRef.current;
    connectDelayRef.current = setTimeout(() => {
      connectDelayRef.current = null;
      if (gen === generationRef.current && mountedRef.current) {
        connect();
      }
    }, 100);

    return () => {
      mountedRef.current = false;
      // Bump generation on unmount so that the current connection's async
      // callbacks see a stale generation immediately.
      generationRef.current = gen + 1;
      cleanup();
      // Clear event buffer, flush timer, and safety timeout on unmount.
      eventBufferRef.current = [];
      if (bufferFlushTimerRef.current) {
        clearInterval(bufferFlushTimerRef.current);
        bufferFlushTimerRef.current = null;
      }
      if (bufferTimeoutRef.current) {
        clearTimeout(bufferTimeoutRef.current);
        bufferTimeoutRef.current = null;
      }
      // Only a live watch was counted.
      if (liveRef.current) {
        liveRef.current = false;
        useAppStore.getState().decrementWatchConnected();
        // Unregister watch resource on cleanup.
        useAppStore.getState().unregisterWatchResource(`${resource}/${namespace}`);
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      setConnected(false);
      setReconnecting(false);
    };
  }, [resource, namespace, group, version, enabled, connect, cleanup, demo, actAs, context, switching]);

  // Reconnect when the backend recovers from an outage.
  // While unhealthy, the onclose handler above skips reconnection to avoid
  // futile attempts. This effect detects a false -> true health transition
  // and re-establishes the watch with a fresh reconnect budget.
  const backendHealthy = useAppStore((s) => s.backendHealthy);
  const prevHealthyRef = useRef(backendHealthy);
  useEffect(() => {
    const wasDown = !prevHealthyRef.current;
    prevHealthyRef.current = backendHealthy;
    // Only act on a genuine recovery transition (false -> true).
    if (!wasDown || !backendHealthy) return;
    if (demo || !enabled) return;
    // Already connected - nothing to do.
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) return;
    // Reset reconnect counter so the watch gets a fresh budget.
    reconnectCountRef.current = 0;
    // Small delay to let other hooks settle after recovery.
    const timer = setTimeout(() => {
      if (mountedRef.current) connect();
    }, 500 + Math.random() * 1000);
    return () => clearTimeout(timer);
  }, [backendHealthy, enabled, connect, demo]);

  // In demo mode, return static no-op result (WebSocket never opens).
  if (demo) return { connected: false, reconnecting: false, eventsReceived: 0 };

  return { connected, reconnecting, eventsReceived };
}

/**
 * useWatchStatus - reads the global watch connection count from the app store.
 * Used by StatusBar to show a "Live" indicator when any resource watch is active. *
 * @returns `{ anyConnected, connectionCount }` - live watch connection summary. */
export function useWatchStatus(): { anyConnected: boolean; connectionCount: number } {
  const watchConnectedCount = useAppStore((s) => s.watchConnectedCount);
  return {
    anyConnected: watchConnectedCount > 0,
    connectionCount: watchConnectedCount,
  };
}

// Accept HMR updates so edits to this file don't trigger a full page reload
// (which tears down all WebSocket connections and causes a reconnection storm).
if (import.meta.hot) {
  import.meta.hot.accept();
}
