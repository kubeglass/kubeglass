// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { useWhoAmI } from "@/hooks/security/usePermissions";
import type { KindDef, KubeObject } from "@/kinds/types";
import { apiClient, P } from "@/lib/api";
import { syncAcrossTabs } from "@/lib/app-storage";
import { baseScoped } from "@/lib/base-path";
import { type LabelSelector, selectorString } from "@/lib/selector";
import { useAppStore } from "@/stores/appStore";

/** A running port forward (GET /api/v1/portforwards, api.portForwardView). */
export interface PortForward {
  id: string;
  namespace: string;
  pod: string;
  /** Set when the forward was opened on a Service; servicePort is its port. */
  service?: string;
  servicePort?: number;
  localPort: number;
  /** The pod port traffic goes to. */
  remotePort: number;
  createdAt: string;
  expiresAt: string;
  /** A Service forward's latest move to another of its pods, after the one it went to went away. */
  moved?: { from: string; at: string };
  /** Set while a Service forward looks for another ready pod. */
  moving?: boolean;
}

/** Why a forward ended by itself (internal/api portForwardEnd). */
export interface ForwardEnd {
  at: string;
  /** pod_gone, no_ready_pod, lifetime, connection_lost, or cluster_removed (its context left the kubeconfig; detail names it). */
  reason: string;
  /** The pod it went to last. */
  pod?: string;
  /** What the API server or the tunnel said. */
  detail?: string;
}

/** A forward that stopped without anyone stopping it here: its pod went away, the server restarted, or it reached the 12-hour limit. */
export interface EndedForward extends PortForward {
  endedAt: string;
}

/** The Port forwards page. */
export const PORT_FORWARDS_PATH = "/clusters?tab=forwards";

const KEY = ["portforwards"] as const;
const NO_FORWARDS: PortForward[] = [];
/** How many ended forwards are kept, and for how long. */
const MAX_ENDED = 20;
const ENDED_TTL_MS = 24 * 60 * 60 * 1000;

/** The workload a forward was opened for; the server knows only the pod it picked. */
export interface ForwardWorkload {
  name: string;
  selector?: LabelSelector;
}

interface ForwardMemory {
  /** The cluster of each forward started in this browser, by id. The server's list doesn't say. */
  contexts: Record<string, string>;
  /** The workload of each forward started on one in this browser, by id. */
  workloads?: Record<string, ForwardWorkload>;
  /** The last list from the server, to notice forwards that go away. */
  seen: PortForward[] | null;
  /** Newest first. */
  ended: EndedForward[];
  /** Ended forwards removed here that the server still lists, by id. */
  dismissed?: string[];
}

/** Ids being stopped here, so they don't count as ended. */
const stopping = new Set<string>();

const useForwardMemory = create<ForwardMemory>()(persist(
  (): ForwardMemory => ({ contexts: {}, workloads: {}, seen: null, ended: [] }),
  { name: baseScoped("kubeglass-port-forwards") },
));
// A forward started in one tab keeps its cluster when another tab saves.
syncAcrossTabs(useForwardMemory, { key: (name) => name });

const sameIds = (a: readonly PortForward[], b: readonly PortForward[]) => a.length === b.length && a.every((f) => b.some((g) => g.id === f.id));

/**
 * Compares the server's list with the one before; forwards that went away
 * without being stopped here are ended. Calling it again with the same
 * list changes nothing.
 */
export function noteForwards(list: readonly PortForward[], now = Date.now()): void {
  const { seen, ended, contexts, workloads = {} } = useForwardMemory.getState();
  if (seen && sameIds(seen, list)) return;
  const ids = new Set(list.map((f) => f.id));
  const gone = (seen ?? []).filter((f) => !ids.has(f.id));
  const endedAt = new Date(now).toISOString();
  const newlyEnded = gone.filter((f) => !stopping.has(f.id)).map((f) => ({ ...f, endedAt }));
  for (const f of gone) stopping.delete(f.id);
  // One started again on the same local port replaces its ended entry.
  const replaced = (f: EndedForward) => list.some((a) => a.localPort === f.localPort);
  const nextEnded = [...newlyEnded, ...ended]
    .filter((f) => now - Date.parse(f.endedAt) < ENDED_TTL_MS && !replaced(f))
    .slice(0, MAX_ENDED);
  const keep = new Set([...ids, ...nextEnded.map((f) => f.id)]);
  useForwardMemory.setState({
    seen: [...list],
    ended: nextEnded,
    contexts: Object.fromEntries(Object.entries(contexts).filter(([id]) => keep.has(id))),
    workloads: Object.fromEntries(Object.entries(workloads).filter(([id]) => keep.has(id))),
  });
}

/** A forward that ended by itself, as the server lists it (GET /api/v1/portforwards/ended). */
export type ServerEndedForward = PortForward & { ended?: ForwardEnd };

const NO_IDS: string[] = [];
const NO_SERVER_ENDED: ServerEndedForward[] = [];

/**
 * The ended forwards to list, newest first: the ones this browser saw end,
 * and the ones the server says ended that it didn't see (it wasn't open
 * then), unless removed here or started again on the same local port.
 */
export function mergeEndedForwards(
  mine: readonly EndedForward[],
  server: readonly ServerEndedForward[],
  running: readonly PortForward[],
  dismissed: readonly string[],
): EndedForward[] {
  const known = new Set(mine.map((f) => f.id));
  const gone = new Set(dismissed);
  const fromServer = server
    .filter((f) => f.ended && !known.has(f.id) && !gone.has(f.id) && !running.some((r) => r.localPort === f.localPort))
    .map(({ ended, ...f }) => ({ ...f, endedAt: ended!.at }));
  if (fromServer.length === 0) return mine as EndedForward[];
  return [...mine, ...fromServer]
    .sort((a, b) => Date.parse(b.endedAt) - Date.parse(a.endedAt))
    .slice(0, MAX_ENDED);
}

/** Forwards that ended by themselves in the last day, newest first. */
export function useEndedForwards(): EndedForward[] {
  const mine = useForwardMemory((s) => s.ended);
  const dismissed = useForwardMemory((s) => s.dismissed ?? NO_IDS);
  const server = useServerEndedForwards();
  const running = usePortForwards();
  return useMemo(() => mergeEndedForwards(mine, server, running, dismissed), [mine, server, running, dismissed]);
}

/** Forgets an ended forward, here and in what the server still lists. */
export function dismissEndedForward(id: string): void {
  useForwardMemory.setState((s) => ({
    ended: s.ended.filter((f) => f.id !== id),
    dismissed: [id, ...(s.dismissed ?? []).filter((d) => d !== id)].slice(0, 2 * MAX_ENDED),
  }));
}

/** The cluster of each forward started in this browser, by id. */
export function useForwardContexts(): Record<string, string> {
  return useForwardMemory((s) => s.contexts);
}

const NO_WORKLOADS: Record<string, ForwardWorkload> = {};

/** The workload of each forward started on one in this browser, by id. */
export function useForwardWorkloads(): Record<string, ForwardWorkload> {
  return useForwardMemory((s) => s.workloads ?? NO_WORKLOADS);
}

/**
 * Whether a forward goes to a pod of the workload: the one it was opened
 * for, or, for a forward started elsewhere, a pod named as the workload's
 * are (web-7d9f8-abcde, web-abcde, db-0). A prefix alone would take
 * api-gateway's pods for api's.
 */
export function forwardsToWorkload(f: PortForward, workload: string, workloads: Record<string, ForwardWorkload>): boolean {
  if (f.service) return false;
  const opened = workloads[f.id];
  if (opened) return opened.name === workload;
  if (!f.pod.startsWith(`${workload}-`)) return false;
  const rest = f.pod.slice(workload.length + 1).split("-");
  return rest.length <= 2 && rest.every((part) => /^[a-z0-9]+$/.test(part));
}

/**
 * Whether port forwarding can work here: only when KubeGlass runs on the
 * user's machine, because the forwarded port opens on the server.
 */
export function usePortForwardAvailable(): boolean {
  return useWhoAmI().data?.portForward === true;
}

const ENDED_KEY = ["portforwards", "ended"] as const;
const NO_ENDS: Record<string, ForwardEnd> = {};

/** The forwards that ended by themselves in the last day, as the server lists them. */
function useServerEndedForwards(): ServerEndedForward[] {
  const available = usePortForwardAvailable();
  const { data } = useQuery({
    queryKey: ENDED_KEY,
    queryFn: async ({ signal }) => (await apiClient.get<{ data: ServerEndedForward[] }>("/api/v1/portforwards/ended", { signal }))?.data ?? [],
    enabled: available,
    staleTime: 5_000,
    refetchInterval: 15_000,
  });
  return Array.isArray(data) ? data : NO_SERVER_ENDED;
}

/** Why each forward that ended by itself in the last day did, by id (GET /api/v1/portforwards/ended). */
export function useForwardEnds(): Record<string, ForwardEnd> {
  const list = useServerEndedForwards();
  return useMemo(() => (list.length === 0 ? NO_ENDS : Object.fromEntries(list.flatMap((f) => (f.ended ? [[f.id, f.ended]] : [])))), [list]);
}

/** Forwards running on the server. They outlive page reloads, so the list comes from there. */
export function usePortForwards(): PortForward[] {
  const available = usePortForwardAvailable();
  const { data } = useQuery({
    queryKey: KEY,
    queryFn: async ({ signal }) => (await apiClient.get<{ data: PortForward[] }>("/api/v1/portforwards", { signal }))?.data ?? [],
    enabled: available,
    staleTime: 5_000,
    refetchInterval: 15_000,
  });
  const list = Array.isArray(data) ? data : undefined;
  useEffect(() => {
    if (list) noteForwards(list);
  }, [list]);
  return list ?? NO_FORWARDS;
}

export interface ForwardPort {
  port: number;
  name?: string;
  protocol?: string;
}

/** What a forward goes to: a pod, a Service, or a ready pod of a workload. */
export interface ForwardTarget {
  kind: "pod" | "service" | "workload";
  /** The object's kind, for a workload ("Deployment"). */
  kindName?: string;
  namespace: string;
  name: string;
  ports: ForwardPort[];
  /** The pods of a workload. */
  selector?: LabelSelector;
}

interface PodSpecLike {
  containers?: { ports?: { containerPort?: number; name?: string; protocol?: string }[] }[];
}

function containerPorts(spec: PodSpecLike | undefined): ForwardPort[] {
  return (spec?.containers ?? []).flatMap((c) => c.ports ?? []).filter((p) => p.containerPort).map((p) => ({ port: p.containerPort!, name: p.name, protocol: p.protocol }));
}

/** Whether ⇧F forwards a port of this kind's objects: pods, Services and the workloads that run pods. */
export function canPortForwardKind(kind: Pick<KindDef, "builtin" | "features">): boolean {
  return kind.builtin && kind.features.portForward === true;
}

/**
 * What PortForwardDialog needs for an object of kind: a Service's ports, a
 * pod's container ports, or a workload's pod template ports and selector.
 * Undefined for kinds that can't be forwarded to.
 */
export function portForwardTarget(kind: Pick<KindDef, "kind" | "builtin" | "features">, obj: KubeObject): ForwardTarget | undefined {
  if (!canPortForwardKind(kind)) return undefined;
  const namespace = obj.metadata.namespace ?? "";
  const name = obj.metadata.name;
  const spec = obj.spec as (PodSpecLike & {
    ports?: { port?: number; name?: string; protocol?: string }[];
    selector?: LabelSelector;
    template?: { spec?: PodSpecLike };
  }) | undefined;
  switch (kind.kind) {
    case "Pod":
      return { kind: "pod", namespace, name, ports: containerPorts(spec) };
    case "Service":
      return { kind: "service", namespace, name, ports: (spec?.ports ?? []).filter((p) => p.port).map((p) => ({ port: p.port!, name: p.name, protocol: p.protocol })) };
    default:
      return { kind: "workload", kindName: kind.kind, namespace, name, ports: containerPorts(spec?.template?.spec), selector: spec?.selector };
  }
}

function podReady(pod: KubeObject): boolean {
  const status = pod.status as { phase?: string; conditions?: { type: string; status: string }[] } | undefined;
  return status?.phase === "Running" && !pod.metadata.deletionTimestamp && !!status.conditions?.some((c) => c.type === "Ready" && c.status === "True");
}

/**
 * A ready pod of a workload, as kubectl port-forward deploy/NAME picks one:
 * running, ready and not being deleted. The oldest, so it stays the same.
 */
export async function readyPodFor(namespace: string, selector: LabelSelector | undefined, signal?: AbortSignal): Promise<string | undefined> {
  const labelSelector = selectorString(selector);
  if (!labelSelector) return undefined;
  const q = new URLSearchParams({ namespace, labelSelector });
  const res = await apiClient.get<{ data?: KubeObject[] }>(`/api/v1/objects/_core/v1/pods?${q.toString()}`, { signal });
  const ready = (res?.data ?? []).filter(podReady);
  ready.sort((a, b) => (a.metadata.creationTimestamp ?? "").localeCompare(b.metadata.creationTimestamp ?? "") || a.metadata.name.localeCompare(b.metadata.name));
  return ready[0]?.metadata.name;
}

/** A workload with no ready pod to forward to. */
export class NoReadyPodError extends Error {
  constructor(readonly workload: string) {
    super(`${workload} has no ready pod`);
  }
}

/** Starts a forward to a pod, a ready pod behind a Service, or a ready pod of a workload. */
export async function startPortForward(
  queryClient: QueryClient,
  target: { kind: ForwardTarget["kind"]; namespace: string; name: string; remotePort: number; localPort: number; selector?: LabelSelector },
  signal?: AbortSignal,
): Promise<PortForward | undefined> {
  let podName = target.name;
  if (target.kind === "workload") {
    const pod = await readyPodFor(target.namespace, target.selector, signal);
    if (!pod) throw new NoReadyPodError(target.name);
    podName = pod;
  }
  const body = target.kind === "service"
    ? { serviceName: target.name, remotePort: target.remotePort, localPort: target.localPort }
    : { podName, remotePort: target.remotePort, localPort: target.localPort };
  const context = useAppStore.getState().currentContext;
  const res = await apiClient.post<{ data: PortForward }>(`/api/v1/namespaces/${P(target.namespace)}/portforward`, body, { signal });
  const fwd = res?.data;
  if (fwd?.id && context) useForwardMemory.setState((s) => ({ contexts: { ...s.contexts, [fwd.id]: context } }));
  // Started again later, it picks a ready pod of the workload again.
  if (fwd?.id && target.kind === "workload") {
    useForwardMemory.setState((s) => ({ workloads: { ...s.workloads, [fwd.id]: { name: target.name, selector: target.selector } } }));
  }
  await queryClient.invalidateQueries({ queryKey: KEY });
  return fwd;
}

export async function stopPortForward(queryClient: QueryClient, id: string): Promise<void> {
  stopping.add(id);
  try {
    await apiClient.delete(`/api/v1/portforward/${encodeURIComponent(id)}`);
  } finally {
    await queryClient.invalidateQueries({ queryKey: KEY });
  }
}

/** Time for a stopped forward's local port to close on the server. */
const PORT_RELEASE_MS = 300;

/**
 * Starts a forward again on the same local port, stopping it first while
 * it still runs. A Service forward picks a ready pod again, and so does
 * one opened on a workload: its pod may be gone after a rollout.
 */
export async function restartPortForward(queryClient: QueryClient, f: PortForward, running: boolean): Promise<PortForward | undefined> {
  if (running) {
    await stopPortForward(queryClient, f.id);
    await new Promise((resolve) => setTimeout(resolve, PORT_RELEASE_MS));
  }
  const workload = f.service ? undefined : useForwardMemory.getState().workloads?.[f.id];
  const fwd = await startPortForward(queryClient, {
    kind: f.service ? "service" : workload ? "workload" : "pod",
    namespace: f.namespace,
    name: f.service ?? workload?.name ?? f.pod,
    remotePort: f.servicePort ?? f.remotePort,
    localPort: f.localPort,
    selector: workload?.selector,
  });
  dismissEndedForward(f.id);
  return fwd;
}

/** The URL a forward is reachable at. */
export function portForwardURL(f: Pick<PortForward, "localPort">): string {
  return `http://localhost:${f.localPort}`;
}

/**
 * The port this page comes from, which a forward can't take: KubeGlass's
 * own, or the dev server's in front of it. Undefined for a default port.
 */
export function pagePort(): number | undefined {
  return Number(window.location.port) || undefined;
}

/** Where ports below 1024 move to: 80 becomes 8080. */
const LOW_PORT_BASE = 8000;

/**
 * The local port to suggest for a remote port: the same number, unless it
 * is below 1024, which needs admin rights on most systems; then 8000 plus
 * the port. Ports other forwards use are skipped.
 */
export function suggestLocalPort(remote: number, inUse: Iterable<number> = []): number {
  const used = new Set(inUse);
  let port = remote >= 1024 ? remote : LOW_PORT_BASE + remote;
  while (used.has(port) && port < 65535) port++;
  return port;
}
