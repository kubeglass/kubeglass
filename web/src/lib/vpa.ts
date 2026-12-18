// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A VerticalPodAutoscaler (autoscaling.k8s.io) next to what its target's
 * pods ask for now: per container and resource, the requests in use, the
 * recommendation with its bounds, and whether the requests are below the
 * lower bound (less than the pods need) or above the upper bound (more
 * than they use).
 */
import { formatAmount, quantityValue } from "@/lib/quantity";
import { type LabelSelector, selectorMatches } from "@/lib/selector";

type Resources = Record<string, string>;

export interface ContainerPolicy {
  containerName?: string;
  mode?: string;
  minAllowed?: Resources;
  maxAllowed?: Resources;
  controlledResources?: string[];
  controlledValues?: string;
}

export interface ContainerRecommendation {
  containerName?: string;
  target?: Resources;
  lowerBound?: Resources;
  upperBound?: Resources;
  uncappedTarget?: Resources;
}

export interface Vpa {
  metadata?: { name?: string; namespace?: string };
  spec?: {
    targetRef?: { apiVersion?: string; kind?: string; name?: string };
    updatePolicy?: { updateMode?: string; minReplicas?: number };
    resourcePolicy?: { containerPolicies?: ContainerPolicy[] };
    recommenders?: { name?: string }[];
  };
  status?: {
    recommendation?: { containerRecommendations?: ContainerRecommendation[] };
    conditions?: { type?: string; status?: string; reason?: string; message?: string; lastTransitionTime?: string }[];
  };
}

/** The update mode, Auto when the spec leaves it out. */
export function vpaMode(vpa: Vpa): string {
  return vpa.spec?.updatePolicy?.updateMode ?? "Auto";
}

/** The policy for a container: its own, or the one for every container ("*"). */
export function containerPolicy(vpa: Vpa, container: string): ContainerPolicy | undefined {
  const policies = vpa.spec?.resourcePolicy?.containerPolicies ?? [];
  return policies.find((p) => p.containerName === container) ?? policies.find((p) => p.containerName === "*");
}

export const amountUnit = (resource: string) => (resource === "cpu" ? "cores" : resource === "memory" || resource === "ephemeral-storage" ? "bytes" : "count");

/** A recommendation or request as people read it: "250m", "1.5", "96Mi". */
export const formatResource = (resource: string, q: string | undefined) => (q === undefined ? "" : formatAmount(amountUnit(resource), q));

interface ContainerLike { name?: string; resources?: { requests?: Resources } }
export interface PodLikeForVpa {
  metadata?: { namespace?: string; labels?: Record<string, string>; deletionTimestamp?: string };
  spec?: { containers?: ContainerLike[] };
  status?: { phase?: string };
}
export interface VpaTarget {
  spec?: {
    selector?: LabelSelector;
    template?: { spec?: { containers?: ContainerLike[] } };
    jobTemplate?: { spec?: { template?: { spec?: { containers?: ContainerLike[] } } } };
  };
}

/** What a container asks for now, and where that was read. */
export interface CurrentRequests {
  /** container → resource → quantity */
  requests: Record<string, Resources>;
  from: "pods" | "template" | "none";
  /** Containers whose pods don't all ask for the same. */
  varies: string[];
}

function mostCommon(values: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/**
 * The requests in use: the running pods' (the VPA's admission controller
 * may have changed them from the template), or the pod template's when
 * no pod runs.
 */
export function currentRequests(target: VpaTarget | undefined, pods: readonly PodLikeForVpa[], namespace: string): CurrentRequests {
  const selector = target?.spec?.selector;
  const running = selector
    ? pods.filter((p) => p.metadata?.namespace === namespace && p.status?.phase === "Running" && !p.metadata?.deletionTimestamp && selectorMatches(selector, p.metadata?.labels))
    : [];
  if (running.length > 0) {
    const seen = new Map<string, Map<string, string[]>>();
    for (const p of running) {
      for (const c of p.spec?.containers ?? []) {
        const byRes = seen.get(c.name ?? "") ?? new Map<string, string[]>();
        seen.set(c.name ?? "", byRes);
        for (const [res, q] of Object.entries(c.resources?.requests ?? {})) byRes.set(res, [...(byRes.get(res) ?? []), q]);
      }
    }
    const requests: Record<string, Resources> = {};
    const varies: string[] = [];
    for (const [container, byRes] of seen) {
      requests[container] = {};
      for (const [res, qs] of byRes) {
        requests[container][res] = mostCommon(qs)!;
        if (new Set(qs.map((q) => quantityValue(q))).size > 1 && !varies.includes(container)) varies.push(container);
      }
    }
    return { requests, from: "pods", varies };
  }
  const containers = target?.spec?.template?.spec?.containers ?? target?.spec?.jobTemplate?.spec?.template?.spec?.containers;
  if (!containers) return { requests: {}, from: "none", varies: [] };
  return { requests: Object.fromEntries(containers.map((c) => [c.name ?? "", { ...(c.resources?.requests ?? {}) }])), from: "template", varies: [] };
}

export type Fit = "under" | "over" | "within" | "unset" | "unknown";

export interface RecommendationRow {
  container: string;
  resource: string;
  current?: string;
  lower?: string;
  target?: string;
  upper?: string;
  /** The target before minAllowed and maxAllowed; set only when it differs. */
  uncapped?: string;
  /** How the current request sits against the bounds. */
  fit: Fit;
}

/** One row per container and resource the recommendation covers. */
export function recommendationRows(vpa: Vpa, current: CurrentRequests): RecommendationRow[] {
  const rows: RecommendationRow[] = [];
  for (const rec of vpa.status?.recommendation?.containerRecommendations ?? []) {
    const container = rec.containerName ?? "";
    const resources = [...new Set([...Object.keys(rec.target ?? {}), ...Object.keys(rec.lowerBound ?? {}), ...Object.keys(rec.upperBound ?? {})])].sort();
    for (const resource of resources) {
      const now = current.requests[container]?.[resource];
      const lower = rec.lowerBound?.[resource];
      const upper = rec.upperBound?.[resource];
      const target = rec.target?.[resource];
      const uncapped = rec.uncappedTarget?.[resource];
      const n = quantityValue(now);
      const lo = quantityValue(lower);
      const hi = quantityValue(upper);
      let fit: Fit = "unknown";
      if (current.from !== "none" && now === undefined) fit = "unset";
      else if (n !== undefined && lo !== undefined && n < lo) fit = "under";
      else if (n !== undefined && hi !== undefined && n > hi) fit = "over";
      else if (n !== undefined && (lo !== undefined || hi !== undefined)) fit = "within";
      rows.push({
        container,
        resource,
        current: now,
        lower,
        target,
        upper,
        ...(uncapped !== undefined && quantityValue(uncapped) !== quantityValue(target) && { uncapped }),
        fit,
      });
    }
  }
  return rows;
}

/** Whether a condition is as it should be: RecommendationProvided true, the others false. */
export function vpaConditionOk(c: { type?: string; status?: string }): boolean {
  if (c.type === "RecommendationProvided") return c.status === "True";
  // Reading past usage is part of starting up.
  if (c.type === "FetchingHistory") return true;
  return c.status !== "True";
}
