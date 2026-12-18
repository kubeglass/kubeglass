// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * One object, kept live while its page is open: /ws/watch with
 * fieldSelector metadata.name=<name>, the same socket path as lists, so a
 * page doesn't poll. The server serves it from its shared informer for the
 * built-in kinds.
 */
import { useEffect, useRef, useState } from "react";

import { isDemoMode } from "@/lib/api";
import { wsRefusal, wsUrl } from "@/lib/ws-url";
import { useAppStore } from "@/stores/appStore";

import type { KindDef, KubeObject } from "./types";

/**
 * What changed: the object's resource version now, or null when it is gone.
 * The first call comes with the watch's snapshot.
 */
export type ObjectChange = (resourceVersion: string | null) => void;

interface WatchMessage {
  type?: string;
  payload?: unknown;
}

interface ObjectEvent {
  eventType?: string;
  object?: KubeObject;
}

/** The resource versions a watch message reports, in order; null for a deletion. */
export function objectVersions(msg: WatchMessage): (string | null)[] | undefined {
  if (msg.type !== "resource_watch_snapshot" && msg.type !== "resource_watch" && msg.type !== "resource_watch_batch") return undefined;
  const payload = (typeof msg.payload === "string" ? JSON.parse(msg.payload) : msg.payload) as unknown;
  const versionOf = (evt: ObjectEvent) => (evt.eventType === "DELETED" ? null : evt.object?.metadata.resourceVersion ?? null);
  switch (msg.type) {
    case "resource_watch_snapshot": {
      const items = (payload as { items?: KubeObject[] } | undefined)?.items ?? [];
      return [items[0]?.metadata.resourceVersion ?? null];
    }
    case "resource_watch":
      return [versionOf(payload as ObjectEvent)];
    default:
      return (payload as ObjectEvent[]).map(versionOf);
  }
}

/**
 * Names a field selector can carry as they are, as the server allows them
 * (internal/ws fieldSelectorAllowlist): RBAC objects' colons among them. An
 * RBAC object may have any name that fits in a path; one with a comma, an
 * equals sign or a space isn't watched, and its page polls instead.
 */
const SELECTOR_NAME = /^[\w.:-]+$/;

/**
 * Watches the object kind/namespace/name while enabled and calls onChange
 * when it changes. Returns whether the watch is live.
 */
export function useObjectWatch(kind: KindDef | undefined, namespace: string, name: string, enabled: boolean, onChange: ObjectChange): boolean {
  const [live, setLive] = useState(false);
  const onChangeRef = useRef(onChange);
  useEffect(() => { onChangeRef.current = onChange; }, [onChange]);
  const actAs = useAppStore((s) => (s.impersonation ? `${s.impersonation.user}\n${s.impersonation.groups.join(",")}` : ""));
  const backendHealthy = useAppStore((s) => s.backendHealthy);
  const context = useAppStore((s) => s.currentContext);
  // Opened during a switch, the socket would name no cluster and be the
  // session's, which is moving: it opens when the switch ends.
  const switching = useAppStore((s) => s.isSwitchingContext);

  const resource = kind?.resource ?? "";
  const group = kind?.group ?? "";
  const version = kind?.version ?? "";

  useEffect(() => {
    if (!enabled || !resource || !SELECTOR_NAME.test(name) || !backendHealthy || switching || isDemoMode()) return;
    let ws: WebSocket | undefined;
    let closed = false;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const connect = () => {
      const params = new URLSearchParams({ resource, version, fieldSelector: `metadata.name=${name}` });
      if (group) params.set("group", group);
      if (namespace) params.set("namespace", namespace);
      ws = new WebSocket(wsUrl("/ws/watch", params));
      ws.onopen = () => { attempt = 0; };
      ws.onmessage = (e) => {
        // A message still in flight from before a cluster switch.
        if (useAppStore.getState().currentContext !== context) return;
        let msg: WatchMessage;
        try { msg = JSON.parse(e.data as string) as WatchMessage; } catch { return; }
        const versions = objectVersions(msg);
        if (!versions) return;
        if (msg.type === "resource_watch_snapshot") setLive(true);
        for (const rv of versions) onChangeRef.current(rv);
      };
      ws.onclose = (e) => {
        setLive(false);
        if (closed) return;
        wsRefusal(e);
        const delay = Math.min(1000 * 2 ** attempt++, 30_000) * (1 + Math.random() / 2);
        retryTimer = setTimeout(connect, delay);
      };
    };
    // A short delay lets StrictMode's mount, unmount, mount settle first.
    const start = setTimeout(connect, 50);
    return () => {
      closed = true;
      clearTimeout(start);
      clearTimeout(retryTimer);
      ws?.close();
      setLive(false);
    };
  }, [enabled, resource, group, version, namespace, name, backendHealthy, switching, context, actAs]);

  return live;
}
