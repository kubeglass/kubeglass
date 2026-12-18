// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a list row's menu items and keys need the user to be allowed, asked
 * as the object's own page asks: in the row's namespace, on the row's
 * cluster. One batch per namespace and cluster holds every check a kind's
 * rows need, so a list of 300 rows asks once per namespace, when a menu
 * opens or a key is pressed, and the answer is kept for 30 s. A check the
 * namespace refuses is asked again for the row's object, since a Role can
 * name the objects it allows. So a key or a menu item never does what the
 * object's page refuses, and says why instead.
 */
import { type QueryClient, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { kubeToast } from "@/components/notifications/Toast";
import { retryUpTo } from "@/hooks/kube-query/polling";
import { canPortForwardKind } from "@/hooks/operations/usePortForwards";
import { askCanI } from "@/hooks/security/can-i";
import { sentenceGap, t } from "@/i18n";
import type { ActionNeed, KindDef, Row } from "@/kinds/types";
import type { PermissionBatchResponse, PermissionCheck, PermissionResult } from "@/types";
import { type KubeAction, kubeActionLabel, neededGrant, resolveAction } from "@/types/permissions";

import { namesList } from "./objectNames";

/** The checks of the row commands that aren't the kind's own actions (those carry theirs, KindAction.needs). */
export const NEEDS = {
  logs: { verb: "get", resource: "pods", group: "", subresource: "log", action: "pod:logs" },
  shell: { verb: "create", resource: "pods", group: "", subresource: "exec", action: "pod:exec" },
  forward: { verb: "create", resource: "pods", group: "", subresource: "portforward", action: "pod:portforward" },
  values: { verb: "get", resource: "secrets", group: "", action: "secret:view-values" },
  // The YAML editor saves with a patch of what changed, as on the object's page.
  edit: { verb: "patch", action: "update" },
  restart: { verb: "patch", action: "restart" },
  delete: { verb: "delete", action: "delete" },
} as const satisfies Record<string, ActionNeed>;

/** What a row's tab needs: its Logs and Shell, and its YAML to edit. */
export function tabNeed(tab: string, more?: Record<string, string>): ActionNeed | undefined {
  if (tab === "logs") return NEEDS.logs;
  if (tab === "shell") return NEEDS.shell;
  if (tab === "yaml" && more?.view === "edit") return NEEDS.edit;
  if (tab === "overview" && more?.reveal) return NEEDS.values;
  return undefined;
}

/** Why a row command is refused. */
export interface RowRefusal {
  state: "refused";
  /** What the user may not do, in PermissionGate's words: "restart deployments". */
  action: string;
  /** One line, under a menu item. */
  description: string;
  /** A toast's title. */
  title: string;
  /** Its body: the binding that would allow it. */
  reason?: string;
}

/** What a row command is allowed: yes, no and why, or not known yet (it is offered, and asked again when chosen). */
export type RowAnswer = { state: "allowed" } | { state: "unknown" } | RowRefusal;

/** need as a check of kind's objects in namespace, of the one called name when given. */
function checkOf(kind: KindDef, need: ActionNeed, namespace: string | undefined, name?: string): PermissionCheck {
  return {
    verb: need.verb,
    resource: need.resource ?? kind.resource,
    group: need.group ?? kind.group ?? "",
    ...(need.subresource ? { subresource: need.subresource } : {}),
    // A pod's logs of a node's row would have no namespace either; kinds that have none ask across the cluster.
    namespace: kind.namespaced ? namespace ?? "" : "",
    ...(name ? { name } : {}),
  };
}

/**
 * Whether need is about the row's own object, which a Role can name. A
 * Deployment's Logs is about its pods, and no Role names them after it.
 */
function namesRow(kind: KindDef, need: ActionNeed): boolean {
  return (need.resource ?? kind.resource) === kind.resource && (need.group ?? kind.group ?? "") === (kind.group ?? "");
}

const keyOf = (c: Pick<PermissionCheck, "verb" | "resource" | "group" | "subresource">) => [c.verb, c.group ?? "", c.resource, c.subresource ?? ""].join(":");

/** Every check kind's rows can need, once each. */
export function kindNeeds(kind: KindDef): ActionNeed[] {
  const pod = kind.kind === "Pod" && !kind.group;
  const needs: ActionNeed[] = [NEEDS.edit, NEEDS.delete];
  if (kind.features.logs) needs.push(NEEDS.logs);
  if (pod) needs.push(NEEDS.shell);
  if (canPortForwardKind(kind)) needs.push(NEEDS.forward);
  if (kind.kind === "Secret" && !kind.group) needs.push(NEEDS.values);
  if (kind.features.restart) needs.push(NEEDS.restart);
  for (const a of kind.actions ?? []) if (a.needs) needs.push(a.needs);
  const seen = new Set<string>();
  return needs.filter((n) => {
    const key = keyOf(checkOf(kind, n, ""));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const rowNamespace = (row: Row) => row.obj.metadata.namespace;

/** The query for every check of kind's rows in a namespace on a cluster: one batch, shared by all its rows. */
function namespaceQuery(kind: KindDef, namespace: string | undefined, cluster: string | undefined) {
  const checks = kindNeeds(kind).map((n) => checkOf(kind, n, namespace));
  return {
    queryKey: ["authz", "row-access", cluster ?? "", kind.namespaced ? namespace ?? "" : "", ...checks.map(keyOf)],
    // A check the server couldn't run is no answer: askCanI throws, and the commands stay offered.
    queryFn: ({ signal }: { signal: AbortSignal }) => askCanI(checks, signal, cluster),
    staleTime: 30_000,
    gcTime: 5 * 60_000,
  };
}

/** The checks of one row's own object, asked when the namespace refused some of them. */
function objectQuery(kind: KindDef, row: Row) {
  const { name } = row.obj.metadata;
  const checks = kindNeeds(kind).filter((n) => namesRow(kind, n)).map((n) => checkOf(kind, n, rowNamespace(row), name));
  return {
    queryKey: ["authz", "row-access", row.cluster ?? "", kind.namespaced ? rowNamespace(row) ?? "" : "", ...checks.map(keyOf), "name", name],
    queryFn: ({ signal }: { signal: AbortSignal }) => askCanI(checks, signal, row.cluster),
    staleTime: 30_000,
    gcTime: 60_000,
  };
}

const find = (data: PermissionBatchResponse | undefined, check: PermissionCheck) => data?.results.find((r) => keyOf(r) === keyOf(check));

/** What a refusal calls need: the words of its KubeAction, as the object's page has them, else the verb and resource. */
function needLabel(kind: KindDef, need: ActionNeed, r: PermissionResult): string {
  const name = need.action?.includes(":") ? need.action : need.action && `${kind.kind.toLowerCase()}:${need.action}`;
  const known = name ? resolveAction(name as KubeAction) : undefined;
  if (known) return kubeActionLabel(known);
  return `${r.verb} ${r.resource}${r.group ? `.${r.group}` : ""}${r.subresource ? `/${r.subresource}` : ""}`;
}

function refusal(kind: KindDef, need: ActionNeed, r: PermissionResult): RowRefusal {
  const action = needLabel(kind, need, r);
  return {
    state: "refused",
    action,
    description: neededGrant(r),
    title: t("permissionGate.noPermissionFor", { action }),
    reason: r.requiredBinding || r.reason || undefined,
  };
}

/** need's answer from the namespace's and, when it refused, the object's. */
function answerOf(kind: KindDef, row: Row, need: ActionNeed, inNamespace: PermissionBatchResponse | undefined, forObject: PermissionBatchResponse | undefined): RowAnswer {
  const wide = find(inNamespace, checkOf(kind, need, rowNamespace(row)));
  if (!wide) return { state: "unknown" };
  if (wide.allowed) return { state: "allowed" };
  if (!namesRow(kind, need)) return refusal(kind, need, wide);
  const own = find(forObject, checkOf(kind, need, rowNamespace(row), row.obj.metadata.name));
  if (!own) return { state: "unknown" };
  return own.allowed ? { state: "allowed" } : refusal(kind, need, own);
}

/**
 * What the user may do to row, for its menu while it is open (row
 * undefined while it is closed, which asks nothing). It re-renders as the
 * answers come in.
 */
export function useRowAccess(kind: KindDef, row: Row | undefined): (need: ActionNeed) => RowAnswer {
  const wide = useQuery({
    ...namespaceQuery(kind, row ? rowNamespace(row) : undefined, row?.cluster),
    enabled: !!row,
    retry: retryUpTo(1),
    refetchOnWindowFocus: false,
  });
  const refusedSome = !!wide.data?.results.some((r) => !r.allowed && r.resource === kind.resource && (r.group ?? "") === (kind.group ?? ""));
  const own = useQuery({
    ...(row ? objectQuery(kind, row) : { queryKey: ["authz", "row-access", "none"], queryFn: () => Promise.reject(new Error("no row")) }),
    enabled: !!row && refusedSome,
    retry: retryUpTo(1),
    refetchOnWindowFocus: false,
  });
  const inNamespace = wide.data;
  const forObject = own.data;
  return useCallback((need: ActionNeed) => (row ? answerOf(kind, row, need, inNamespace, forObject) : { state: "unknown" }), [kind, row, inNamespace, forObject]);
}

/** How long a key waits for an answer still on its way; with none by then it goes ahead, as the menu offers it meanwhile. */
const ANSWER_WAIT_MS = 2000;

/** The query's answer, or undefined when it fails or takes longer than ANSWER_WAIT_MS. */
async function fetchSoon(queryClient: QueryClient, query: ReturnType<typeof namespaceQuery>): Promise<PermissionBatchResponse | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A key waits for this answer, so no retries: no answer lets it go.
    const answer = queryClient.query({ ...query, retry: false });
    const late = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, ANSWER_WAIT_MS); });
    return await Promise.race([answer, late]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** The most checks the server takes in one batch (internal/api authzMaxChecks). */
const MAX_CHECKS = 50;

/**
 * Which of rows the user may do need to, asked as useRowAccess asks: per
 * namespace and cluster, then by name for those the namespace refused.
 * Rows whose answer doesn't come count as allowed: the API server still
 * refuses what RBAC doesn't allow. refused is the first refusal, for the
 * toast.
 */
export async function askRows(queryClient: QueryClient, kind: KindDef, rows: Row[], need: ActionNeed): Promise<{ allowed: Row[]; refused: Row[]; refusal?: RowRefusal }> {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = `${row.cluster ?? ""}\u0000${rowNamespace(row) ?? ""}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const allowed = new Set<Row>(rows);
  let first: RowRefusal | undefined;
  const refuse = (row: Row, r: PermissionResult) => {
    allowed.delete(row);
    first ??= refusal(kind, need, r);
  };
  await Promise.all([...groups.values()].map(async (group) => {
    const one = group[0]!;
    const wide = find(await fetchSoon(queryClient, namespaceQuery(kind, rowNamespace(one), one.cluster)), checkOf(kind, need, rowNamespace(one)));
    if (!wide || wide.allowed) return;
    if (!namesRow(kind, need)) {
      for (const row of group) refuse(row, wide);
      return;
    }
    // Refused across the namespace: a Role can still name the object.
    if (group.length === 1) {
      const own = find(await fetchSoon(queryClient, objectQuery(kind, one)), checkOf(kind, need, rowNamespace(one), one.obj.metadata.name));
      if (own && !own.allowed) refuse(one, own);
      return;
    }
    for (let i = 0; i < group.length; i += MAX_CHECKS) {
      const chunk = group.slice(i, i + MAX_CHECKS);
      const checks = chunk.map((r) => checkOf(kind, need, rowNamespace(r), r.obj.metadata.name));
      const answers = await askCanI(checks, AbortSignal.timeout(2 * ANSWER_WAIT_MS), one.cluster).catch(() => undefined);
      chunk.forEach((row, j) => {
        const r = answers?.results[j];
        if (r && !r.allowed) refuse(row, r);
      });
    }
  }));
  return { allowed: rows.filter((r) => allowed.has(r)), refused: rows.filter((r) => !allowed.has(r)), refusal: first };
}

/**
 * The rows the user may do need to, once the API server has said; for
 * those they may not it says why, as the object's page does, and when it
 * leaves out only some, which ones. Without a need it is all of them.
 */
export function useRowGuard(kind: KindDef): (rows: Row[], need: ActionNeed | undefined) => Promise<Row[]> {
  const queryClient = useQueryClient();
  return useCallback(async (rows, need) => {
    if (!need || rows.length === 0) return rows;
    const { allowed, refused, refusal: why } = await askRows(queryClient, kind, rows, need);
    sayRefused(why, allowed.length, refused);
    return allowed;
  }, [queryClient, kind]);
}

/** The toast for rows left out: why, and which when some others go ahead. */
function sayRefused(why: RowRefusal | undefined, allowed: number, refused: Row[]): void {
  if (!why) return;
  if (allowed === 0) {
    kubeToast.refused(why.title, why.reason);
    return;
  }
  // Which rows are left out, then the binding that would allow them.
  const leftOut = t("resourceList.leftOut", { count: refused.length, names: namesList(refused) });
  kubeToast.refused(why.title, why.reason ? leftOut + sentenceGap() + why.reason : leftOut);
}

/** An object of some kind, for the checks over objects of several kinds. */
export interface KindRow {
  kind: KindDef;
  row: Row;
}

/**
 * useRowGuard for objects of several kinds, such as an application's
 * Deployments and StatefulSets: those the user may do need to, with one
 * toast for the others.
 */
export function useKindRowsGuard(): <T extends KindRow>(targets: T[], need: ActionNeed) => Promise<T[]> {
  const queryClient = useQueryClient();
  return useCallback(async <T extends KindRow>(targets: T[], need: ActionNeed) => {
    const byKind = new Map<KindDef, Row[]>();
    for (const x of targets) byKind.set(x.kind, [...(byKind.get(x.kind) ?? []), x.row]);
    const answers = await Promise.all([...byKind].map(([kind, rows]) => askRows(queryClient, kind, rows, need)));
    const allowed = new Set(answers.flatMap((a) => a.allowed));
    sayRefused(answers.find((a) => a.refusal)?.refusal, allowed.size, answers.flatMap((a) => a.refused));
    return targets.filter((x) => allowed.has(x.row));
  }, [queryClient]);
}

/**
 * What the user may do need to each of targets, in their order, for a
 * button over objects of several kinds and namespaces before it is
 * pressed: asked as askRows asks when it is, one batch per kind, namespace
 * and cluster, then the objects that namespace refused, by name, in
 * batches of MAX_CHECKS (a view-only user is refused in the namespace, and
 * one request per object would be 50 for an application of 50 workloads).
 */
export function useKindRowsAccess(targets: KindRow[], need: ActionNeed): RowAnswer[] {
  // One query per batch: useQueries wants each key once.
  const batches: ReturnType<typeof namespaceQuery>[] = [];
  const index = new Map<string, number>();
  const groupOf = targets.map(({ kind, row }) => {
    const query = namespaceQuery(kind, rowNamespace(row), row.cluster);
    const key = JSON.stringify(query.queryKey);
    if (!index.has(key)) index.set(key, batches.push(query) - 1);
    return index.get(key)!;
  });
  const options = { retry: retryUpTo(1), refetchOnWindowFocus: false };
  const wide = useQueries({ queries: batches.map((q) => ({ ...q, ...options })) });
  const wideAnswer = (i: number) => find(wide[groupOf[i]!]?.data, checkOf(targets[i]!.kind, need, rowNamespace(targets[i]!.row)));

  // The targets each namespace batch refused, where a Role can name the object.
  const refusedIn = new Map<number, number[]>();
  targets.forEach(({ kind }, i) => {
    const answer = wideAnswer(i);
    if (answer && !answer.allowed && namesRow(kind, need)) refusedIn.set(groupOf[i]!, [...(refusedIn.get(groupOf[i]!) ?? []), i]);
  });
  // Each refused target's batch and its place in it: the answers come in the checks' order.
  const byName: { queryKey: unknown[]; queryFn: (ctx: { signal: AbortSignal }) => Promise<PermissionBatchResponse>; staleTime: number; gcTime: number }[] = [];
  const placeOf = new Map<number, [number, number]>();
  for (const members of refusedIn.values()) {
    for (let start = 0; start < members.length; start += MAX_CHECKS) {
      const chunk = members.slice(start, start + MAX_CHECKS);
      const { kind, row } = targets[chunk[0]!]!;
      const checks = chunk.map((i) => checkOf(kind, need, rowNamespace(targets[i]!.row), targets[i]!.row.obj.metadata.name));
      chunk.forEach((i, j) => placeOf.set(i, [byName.length, j]));
      byName.push({
        queryKey: ["authz", "row-access", row.cluster ?? "", kind.namespaced ? rowNamespace(row) ?? "" : "", keyOf(checks[0]!), "names", ...checks.map((c) => c.name ?? "")],
        queryFn: ({ signal }) => askCanI(checks, signal, row.cluster),
        staleTime: 30_000,
        gcTime: 60_000,
      });
    }
  }
  const named = useQueries({ queries: byName.map((q) => ({ ...q, ...options })) });

  return targets.map(({ kind }, i): RowAnswer => {
    const wideOne = wideAnswer(i);
    if (!wideOne) return { state: "unknown" };
    if (wideOne.allowed) return { state: "allowed" };
    if (!namesRow(kind, need)) return refusal(kind, need, wideOne);
    const place = placeOf.get(i);
    const own = place ? named[place[0]]?.data?.results[place[1]] : undefined;
    if (!own) return { state: "unknown" };
    return own.allowed ? { state: "allowed" } : refusal(kind, need, own);
  });
}

/** Asks about row's namespace ahead, as the pointer nears its menu, so the menu opens with the answers. */
export function prefetchRowAccess(queryClient: QueryClient, kind: KindDef, row: Row): void {
  queryClient.query({ ...namespaceQuery(kind, rowNamespace(row), row.cluster), retry: false }).catch(() => {});
}
