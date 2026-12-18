// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a PodDisruptionBudget allows: its budget in words, the pods it
 * covers, and for each node those pods run on whether a drain could evict
 * them now, would wait for replacements, or stops. The rules are the
 * Eviction API's: only running pods count; a ready pod may go while the
 * budget allows a disruption; a pod that isn't ready may go when the
 * budget says so (unhealthyPodEvictionPolicy); a pod under two budgets
 * can't be evicted at all.
 */
import { type LabelSelector, selectorMatches } from "@/lib/selector";

export interface Pdb {
  metadata?: { name?: string; namespace?: string };
  spec?: {
    minAvailable?: number | string;
    maxUnavailable?: number | string;
    selector?: LabelSelector;
    unhealthyPodEvictionPolicy?: string;
  };
  status?: {
    currentHealthy?: number;
    desiredHealthy?: number;
    disruptionsAllowed?: number;
    expectedPods?: number;
    disruptedPods?: Record<string, string>;
    conditions?: { type?: string; status?: string; reason?: string; message?: string; lastTransitionTime?: string }[];
  };
}

export interface Toleration {
  key?: string;
  operator?: string;
  value?: string;
  effect?: string;
}

export interface PdbPod {
  metadata?: { name?: string; namespace?: string; labels?: Record<string, string>; deletionTimestamp?: string };
  spec?: { nodeName?: string; tolerations?: Toleration[] };
  status?: { phase?: string; conditions?: { type?: string; status?: string }[] };
}

/** What the drain check reads of a node: whether new pods may start on it. */
export interface DrainNode {
  metadata?: { name?: string };
  spec?: { unschedulable?: boolean; taints?: { key?: string; value?: string; effect?: string }[] };
  status?: { conditions?: { type?: string; status?: string }[] };
}

/** Whether toleration lets a pod onto a node with taint, as the scheduler matches them. */
function tolerates(toleration: Toleration, taint: { key?: string; value?: string; effect?: string }): boolean {
  if (toleration.effect && toleration.effect !== taint.effect) return false;
  if (toleration.operator === "Exists") return !toleration.key || toleration.key === taint.key;
  return toleration.key === taint.key && (toleration.value ?? "") === (taint.value ?? "");
}

/**
 * Whether a node other than the drained one could start pods' replacements:
 * ready, not cordoned, and no NoSchedule or NoExecute taint the pods don't
 * tolerate. Their node selectors and affinity aren't weighed.
 */
function otherNodeTakes(drained: string, pods: readonly PdbPod[], nodes: readonly DrainNode[]): boolean {
  const tolerations = pods[0]?.spec?.tolerations ?? [];
  return nodes.some((n) => n.metadata?.name !== drained
    && !n.spec?.unschedulable
    && (n.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True") ?? false)
    && (n.spec?.taints ?? []).every((taint) => (taint.effect !== "NoSchedule" && taint.effect !== "NoExecute") || tolerations.some((tol) => tolerates(tol, taint))));
}

/** The budget as written: at least so many available, or at most so many unavailable. */
export function pdbBudget(pdb: Pdb): { rule: "minAvailable" | "maxUnavailable"; value: string } | undefined {
  const s = pdb.spec ?? {};
  if (s.minAvailable !== undefined) return { rule: "minAvailable", value: String(s.minAvailable) };
  if (s.maxUnavailable !== undefined) return { rule: "maxUnavailable", value: String(s.maxUnavailable) };
  return undefined;
}

/**
 * Whether a budget's selector picks a pod with these labels. An empty
 * selector ({}) picks every pod in the budget's namespace, as in
 * policy/v1; no selector picks none. Services and workloads read an empty
 * selector the other way (selectorMatches).
 */
export function pdbSelects(selector: LabelSelector | null | undefined, labels: Record<string, string> | undefined): boolean {
  if (!selector) return false;
  const all = Object.keys(selector.matchLabels ?? {}).length + (selector.matchExpressions?.length ?? 0) === 0;
  return all || selectorMatches(selector, labels);
}

/** The pods of the budget's namespace its selector picks (pdbSelects). */
export function coveredPods<P extends PdbPod>(pdb: Pdb, pods: readonly P[]): P[] {
  const sel = pdb.spec?.selector;
  const ns = pdb.metadata?.namespace;
  return pods.filter((p) => (!ns || p.metadata?.namespace === ns) && pdbSelects(sel, p.metadata?.labels));
}

const ready = (p: PdbPod) => p.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True") ?? false;

/** Pods the Eviction API removes without asking the budget: not running yet, finished, or already going. */
const ignoresBudget = (p: PdbPod) => !!p.metadata?.deletionTimestamp || p.status?.phase !== "Running";

/** The budget wants every pod it covers healthy, so it never allows a disruption. */
export function wantsEveryPod(pdb: Pdb): boolean {
  const expected = pdb.status?.expectedPods ?? 0;
  return expected > 0 && (pdb.status?.desiredHealthy ?? 0) >= expected;
}

export type DrainVerdict = "free" | "waits" | "blocked";

export interface NodeDrainCheck {
  node: string;
  /** The covered pods on the node, by name. */
  pods: { name: string; healthy: boolean }[];
  verdict: DrainVerdict;
  /** How many of them a drain could evict right away. */
  evictNow: number;
  /** Pods that are also under another budget, which the API won't evict. */
  shared: string[];
  /**
   * Set when the drain needs replacements of the pods it evicts to be
   * ready before it may evict the rest, and no other node can start them
   * (a cluster of one node), so it never gets there.
   */
  nowhere?: true;
}

/**
 * Whether draining each node the covered pods run on would get past this
 * budget. `others` are the namespace's other budgets: a pod two of them
 * cover can't be evicted. With the cluster's `nodes`, a drain that waits
 * for replacements no other node can start is blocked; without them (a
 * user who may not list nodes) it waits.
 */
export function drainChecks(pdb: Pdb, pods: readonly PdbPod[], others: readonly Pdb[] = [], nodes?: readonly DrainNode[]): NodeDrainCheck[] {
  const allowed = Math.max(0, pdb.status?.disruptionsAllowed ?? 0);
  const desired = pdb.status?.desiredHealthy ?? 0;
  // A pod that isn't ready may go without using up the budget when the
  // policy is AlwaysAllow, or (IfHealthyBudget, the default) while the
  // budget has the healthy pods it wants.
  const unhealthyMayGo = pdb.spec?.unhealthyPodEvictionPolicy === "AlwaysAllow" || (desired > 0 && (pdb.status?.currentHealthy ?? 0) >= desired);
  const otherBudgets = others.filter((o) => o.metadata?.name !== pdb.metadata?.name);

  const byNode = new Map<string, PdbPod[]>();
  for (const p of coveredPods(pdb, pods)) {
    const node = p.spec?.nodeName;
    if (!node || ignoresBudget(p)) continue;
    byNode.set(node, [...(byNode.get(node) ?? []), p]);
  }

  return [...byNode.entries()].map(([node, list]) => {
    const shared = list.filter((p) => otherBudgets.some((o) => coveredPods(o, [p]).length > 0)).map((p) => p.metadata?.name ?? "");
    const rest = list.filter((p) => !shared.includes(p.metadata?.name ?? ""));
    const free = rest.filter((p) => !ready(p) && unhealthyMayGo).length;
    // The others each use up one allowed disruption.
    const needBudget = rest.length - free;
    let verdict: DrainVerdict;
    let nowhere: true | undefined;
    if (shared.length > 0 || (needBudget > 0 && allowed === 0)) verdict = "blocked";
    else if (needBudget > allowed) {
      // The rest wait for the evicted ones' replacements to be ready, which needs another node.
      nowhere = nodes && !otherNodeTakes(node, rest, nodes) ? true : undefined;
      verdict = nowhere ? "blocked" : "waits";
    } else verdict = "free";
    const evictNow = free + Math.min(allowed, needBudget);
    return {
      node,
      pods: list.map((p) => ({ name: p.metadata?.name ?? "", healthy: ready(p) })).sort((a, b) => a.name.localeCompare(b.name)),
      verdict,
      evictNow,
      shared,
      nowhere,
    };
  }).sort((a, b) => VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict] || a.node.localeCompare(b.node));
}

const VERDICT_ORDER: Record<DrainVerdict, number> = { blocked: 0, waits: 1, free: 2 };
