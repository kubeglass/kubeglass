// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Helm installs, upgrades, rollbacks and uninstalls. Each runs on the
 * server apart from its request: the request answers 202 with the
 * operation, and the page follows it at GET /api/v1/helm/operations/{id}
 * to its end, so no request has to last as long as Helm does. A dialog can
 * be closed, or the page reloaded, and the operation keeps going; a
 * notification says how it ended.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent } from "react";
import { create } from "zustand";

import { kubeToast } from "@/components/notifications/Toast";
import { t } from "@/i18n";
import { apiClient, ApiError, P } from "@/lib/api";
import { baseScoped } from "@/lib/base-path";
import { randomId } from "@/lib/random-id";
import { useAppStore } from "@/stores/appStore";
import type { APIEnvelope } from "@/types/kubernetes";

export type HelmAction = "install" | "upgrade" | "rollback" | "uninstall";

/** A step the server saw in Helm's log (api.HelmProgressEvent). */
export interface HelmProgressEvent {
  time: string;
  step: "chart" | "create" | "update" | "delete" | "wait" | "waiting" | "ready" | "waitDelete" | (string & {});
  count?: number;
  kind?: string;
  name?: string;
  namespace?: string;
  status?: string;
}

/** An operation as the server keeps it (api.HelmOperation): once done, its result or its error. */
export interface HelmOperationState<T = unknown> {
  id: string;
  action?: HelmAction;
  done?: boolean;
  result?: T;
  /** Helm's message, when it failed, with the API's error code and HTTP status for it. */
  error?: string;
  code?: string;
  status?: number;
  events?: HelmProgressEvent[];
}

/**
 * Where an operation is: "unknown" once the server no longer knows it (it
 * restarted while Helm ran) or stopped answering for good.
 */
export type HelmOperationStatus = "running" | "done" | "failed" | "unknown";

export interface HelmOperation {
  id: string;
  action: HelmAction;
  namespace: string;
  /** The release. */
  name: string;
  /** The cluster it runs on: the app's when it started, which the app may have left since. */
  cluster: string;
  startedAt: number;
  finishedAt?: number;
  status: HelmOperationStatus;
  /** Helm's message, when it failed, or why its outcome is unknown. */
  error?: string;
  events: HelmProgressEvent[];
  /** Whether it waits for the objects to be ready. */
  wait: boolean;
  /** Helm's wait timeout, in seconds. */
  timeout: number;
  /** The chart an install is for, so its dialog opened again finds it. */
  chart?: string;
  /** No dialog shows it: a notification says how it ended. */
  detached: boolean;
  /** That notification was shown. */
  notified?: boolean;
  /** What it answered, once done. */
  result?: unknown;
}

interface OperationsState {
  ops: Record<string, HelmOperation>;
}

export const useHelmOperations = create<OperationsState>(() => ({ ops: {} }));

/** Finished operations are forgotten after this long. */
const KEEP_MS = 10 * 60_000;
/** How often a running operation is asked about. */
const POLL_MS = 1000;
/**
 * How long the server may run an operation beyond Helm's wait timeout:
 * api.helmRunGrace (2 minutes) for applying it and running hooks, and for
 * an install or upgrade api.chartFetchTimeout (4 minutes) for getting the
 * chart. A minute more lets the page hear how it ended.
 */
function followGraceMs(action: HelmOperation["action"]): number {
  return (action === "install" || action === "upgrade" ? 7 : 3) * 60_000;
}
/**
 * The header a start request sends (RFC 7240): the server answers 202 with
 * the operation at once. Without it, it waits for the operation until just
 * before the route's deadline, as API clients from before expect.
 */
export const RESPOND_ASYNC = { Prefer: "respond-async" } as const;
/** How long rollbacks and uninstalls wait for the chart's hooks (api.helmHookTimeout). */
export const HELM_HOOK_SECONDS = 300;

/** The operations still running, kept for a reload of this tab. */
const STORAGE_KEY = "kg-helm-operations";

function patch(id: string, p: Partial<HelmOperation>) {
  useHelmOperations.setState((s) => {
    const op = s.ops[id];
    return op ? { ops: { ...s.ops, [id]: { ...op, ...p } } } : s;
  });
}

/** The message to show for a failed request: the server's, which has Helm's. */
export function helmErrorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.serverMessage || e.message;
  return e instanceof Error ? e.message : String(e);
}

/** Thrown when an operation's outcome isn't known: the release may or may not have changed. */
export class HelmOutcomeUnknown extends Error {
  constructor() {
    super(t("helmOps.unknownDetail"));
    this.name = "HelmOutcomeUnknown";
  }
}

/**
 * "Installing podinfo in shop", for a toast or a banner, and "… on lab-eu"
 * when it runs on another cluster than current, the one the app shows.
 */
export function describeOperation(op: Pick<HelmOperation, "action" | "name" | "namespace"> & { cluster?: string }, state: HelmOperationStatus, current = useAppStore.getState().currentContext): string {
  const what = t(`helmOps.${state}.${op.action}`, { name: op.name, namespace: op.namespace });
  return op.cluster && op.cluster !== current ? t("helmOps.onCluster", { what, cluster: op.cluster }) : what;
}

export function newOperationId(): string {
  return randomId();
}

/** Records how operation id ended, and says so in a notification when no dialog shows it. */
function settle(id: string, end: Pick<HelmOperation, "status" | "error" | "result">) {
  const op = useHelmOperations.getState().ops[id];
  if (!op || op.status !== "running") return;
  patch(id, { ...end, finishedAt: Date.now(), notified: op.detached });
  if (!op.detached) return;
  kubeToast.dismiss(id);
  const what = describeOperation(op, end.status);
  if (end.status === "done") kubeToast.success(what);
  else if (end.status === "failed") kubeToast.error(`${what}: ${end.error ?? ""}`);
  else kubeToast.warning(`${what}. ${end.error ?? ""}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Follows operation id, whose start answered first (if known), to its end:
 * its result when done, with onDone called first, an ApiError with Helm's
 * message when it failed, or HelmOutcomeUnknown when the server lost it.
 */
async function follow<T>(id: string, first?: HelmOperationState<T>, onDone?: (result: T | undefined) => void): Promise<T | undefined> {
  let state = first;
  if (state?.events) patch(id, { events: state.events });
  while (!state?.done) {
    await sleep(POLL_MS);
    const op = useHelmOperations.getState().ops[id];
    if (!op || op.status !== "running") return undefined;
    try {
      const res = await apiClient.get<APIEnvelope<HelmOperationState<T>>>(`/api/v1/helm/operations/${P(id)}`, { retries: 0 });
      state = res?.data;
      if (state?.events) patch(id, { events: state.events });
    } catch (e) {
      // The server doesn't know it: it restarted, or ended it too long ago.
      const lost = e instanceof ApiError && e.status === 404;
      // Else a moment without an answer, as while KubeGlass restarts: ask
      // again until the server would have ended it.
      if (lost || Date.now() - op.startedAt > op.timeout * 1000 + followGraceMs(op.action)) {
        settle(id, { status: "unknown", error: t("helmOps.unknownDetail") });
        throw new HelmOutcomeUnknown();
      }
    }
  }
  if (state.error) {
    settle(id, { status: "failed", error: state.error });
    throw new ApiError(state.status ?? 500, "", { error: state.code ?? "helm_error", message: state.error });
  }
  onDone?.(state.result);
  settle(id, { status: "done", result: state.result });
  return state.result;
}

/** Adds an operation to the store as running, dropping those finished long ago. */
function register(op: HelmOperation) {
  const now = Date.now();
  useHelmOperations.setState((s) => {
    const ops = Object.fromEntries(Object.entries(s.ops).filter(([, o]) => o.status === "running" || now - (o.finishedAt ?? now) < KEEP_MS));
    ops[op.id] = op;
    return { ops };
  });
}

/**
 * Starts operation start with send, the request that carries start.id as
 * its operation ID and answers with the operation, and follows it to its
 * end: its result, or the error it failed with. onDone runs when it
 * succeeds, whether or not a dialog still shows it. Detached, a
 * notification shows from the start.
 */
export async function runHelmOperation<T>(
  start: Pick<HelmOperation, "id" | "action" | "namespace" | "name"> & { wait?: boolean; timeout?: number; chart?: string; detached?: boolean },
  send: () => Promise<APIEnvelope<HelmOperationState<T>> | undefined>,
  onDone?: (result: T | undefined) => void,
): Promise<T | undefined> {
  const { detached = false, wait = false, timeout = HELM_HOOK_SECONDS, ...rest } = start;
  // The request goes to the cluster the app shows now.
  register({ ...rest, cluster: useAppStore.getState().currentContext, wait, timeout, startedAt: Date.now(), status: "running", events: [], detached: false });
  if (detached) detachHelmOperation(start.id);
  let accepted: APIEnvelope<HelmOperationState<T>> | undefined;
  try {
    accepted = await send();
  } catch (e) {
    settle(start.id, { status: "failed", error: helmErrorMessage(e) });
    throw e;
  }
  return follow<T>(start.id, accepted?.data, onDone);
}

/**
 * Leaves a running operation to finish on its own: a notification shows
 * while it runs and says how it ended.
 */
export function detachHelmOperation(id: string): void {
  const op = useHelmOperations.getState().ops[id];
  if (!op || op.status !== "running" || op.detached) return;
  patch(id, { detached: true });
  kubeToast.loading(describeOperation(op, "running"), id);
}

/** Shows a running operation in a dialog again: its notification goes. */
function attachHelmOperation(id: string): void {
  const op = useHelmOperations.getState().ops[id];
  if (!op || op.status !== "running" || !op.detached) return;
  patch(id, { detached: false });
  kubeToast.dismiss(id);
}

/** Forgets a finished operation, as the banner's dismiss does. */
export function dismissHelmOperation(id: string): void {
  useHelmOperations.setState((s) => {
    const { [id]: _gone, ...ops } = s.ops;
    return { ops };
  });
}

/**
 * The operation running on the cluster the app shows for release (its
 * namespace and name) or, for an install, chart, if one is: a dialog
 * opened while one runs shows it rather than starting another, which Helm
 * would refuse.
 */
export function runningHelmOperation(match: { namespace: string; name: string } | { chart: string }): HelmOperation | undefined {
  const cluster = useAppStore.getState().currentContext;
  return Object.values(useHelmOperations.getState().ops).find((o) =>
    o.status === "running" && o.cluster === cluster
    && ("chart" in match ? o.action === "install" && o.chart === match.chart : o.namespace === match.namespace && o.name === match.name));
}

/**
 * While a dialog shows operation id: no notification for it, and onEnd
 * once it has ended. When the dialog goes while it runs, the operation
 * goes on with a notification.
 */
export function useHelmOperationEnd(id: string | null, onEnd: (op: HelmOperation) => void): void {
  const ended = useEffectEvent(onEnd);
  useEffect(() => {
    if (!id) return;
    attachHelmOperation(id);
    let seen = false;
    const check = (s: OperationsState) => {
      const op = s.ops[id];
      if (seen || !op || op.status === "running") return;
      seen = true;
      ended(op);
    };
    const unsubscribe = useHelmOperations.subscribe(check);
    check(useHelmOperations.getState());
    return () => {
      unsubscribe();
      detachHelmOperation(id);
    };
  }, [id]);
}

/**
 * Refreshes what the page shows of a release once an operation on it
 * ends, also one followed again after a reload or shown again in a dialog.
 */
export function useRefreshWhenHelmOperationsEnd(): void {
  const qc = useQueryClient();
  useEffect(() => useHelmOperations.subscribe((s, before) => {
    const ended = Object.values(s.ops).filter((o) => o.status !== "running" && before.ops[o.id]?.status === "running");
    if (!ended.length) return;
    void qc.invalidateQueries({ queryKey: ["helm-releases"] });
    for (const o of ended) {
      for (const key of ["helm-history", "helm-values", "helm-release"]) void qc.invalidateQueries({ queryKey: [key, o.namespace, o.name] });
    }
  }), [qc]);
}

/** Keeps the running operations for a reload of this tab. */
function save(ops: Record<string, HelmOperation>) {
  const running = Object.values(ops).filter((o) => o.status === "running").map((o) => ({ ...o, events: [] }));
  try {
    if (running.length) sessionStorage.setItem(baseScoped(STORAGE_KEY), JSON.stringify(running));
    else sessionStorage.removeItem(baseScoped(STORAGE_KEY));
  } catch {
    /* storage blocked or full */
  }
}

/**
 * Follows again the operations this tab was following before a reload:
 * they kept running on the server, and a notification says how they end.
 */
export function resumeHelmOperations(): void {
  let saved: unknown;
  try {
    saved = JSON.parse(sessionStorage.getItem(baseScoped(STORAGE_KEY)) ?? "[]");
  } catch {
    return;
  }
  for (const op of Array.isArray(saved) ? (saved as HelmOperation[]) : []) {
    if (!op?.id || !op.action || useHelmOperations.getState().ops[op.id]) continue;
    register({ ...op, status: "running", events: [], detached: false });
    detachHelmOperation(op.id);
    follow(op.id).catch(() => { /* its notification says how it ended */ });
  }
}

useHelmOperations.subscribe((s) => save(s.ops));
resumeHelmOperations();

/** What an install or upgrade answers (the data of POST /helm/releases, PUT /helm/releases/{ns}/{name}). */
export interface HelmRunResult {
  status?: string;
  name?: string;
  namespace?: string;
  release?: { revision?: string | number; chart?: string; app_version?: string; status?: string };
  /** A dry run's objects, as one YAML stream. */
  manifest?: string;
  hooks?: { path: string; events: string[]; manifest: string }[];
  notes?: string;
  /** The user-supplied values the release would store. */
  config?: Record<string, unknown>;
  /** What the API server said of the objects, sent as a server-side apply dry run. */
  check?: {
    checked: number;
    /** conflicts: fields the object sets that other field managers own, when they are why it was refused. */
    problems: { kind: string; name: string; namespace?: string; message: string; conflicts?: { field: string; manager?: string }[] }[];
    /** "namespace": it doesn't exist yet; "error": unchecked says why. */
    skipped?: "namespace" | "time" | "error";
    unchecked?: string;
  };
}

/** Helm's wait timeout, in seconds, for installs and upgrades from the UI. */
export const HELM_WAIT_SECONDS = 300;
