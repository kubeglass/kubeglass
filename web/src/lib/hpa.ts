// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a HorizontalPodAutoscaler is doing, read from its spec and status:
 * each metric's reading against its target and the replica count that
 * reading asks for, and how fast it may scale, with Kubernetes' defaults
 * where the spec leaves them out. An autoscaling/v1 object (one CPU target)
 * reads the same way.
 */
import { formatAmount, formatCores, formatMemoryUsage, formatSpecMemory, quantityValue } from "@/lib/quantity";
import type { LabelSelector } from "@/lib/selector";

export interface MetricTarget {
  type?: string;
  averageUtilization?: number;
  averageValue?: string | number;
  value?: string | number;
}
export type MetricValue = Omit<MetricTarget, "type">;
interface MetricId { name?: string; selector?: LabelSelector }
export interface ObjectRef { apiVersion?: string; kind?: string; name?: string }

export interface MetricSpec {
  type?: string;
  resource?: { name?: string; target?: MetricTarget };
  containerResource?: { name?: string; container?: string; target?: MetricTarget };
  pods?: { metric?: MetricId; target?: MetricTarget };
  object?: { describedObject?: ObjectRef; metric?: MetricId; target?: MetricTarget };
  external?: { metric?: MetricId; target?: MetricTarget };
}

export interface MetricStatus {
  type?: string;
  resource?: { name?: string; current?: MetricValue };
  containerResource?: { name?: string; container?: string; current?: MetricValue };
  pods?: { metric?: MetricId; current?: MetricValue };
  object?: { describedObject?: ObjectRef; metric?: MetricId; current?: MetricValue };
  external?: { metric?: MetricId; current?: MetricValue };
}

export interface HpaCondition {
  type?: string;
  status?: string;
  reason?: string;
  message?: string;
  lastTransitionTime?: string;
}

export interface ScalingPolicy { type?: string; value?: number; periodSeconds?: number }
export interface ScalingRules {
  stabilizationWindowSeconds?: number;
  selectPolicy?: string;
  policies?: ScalingPolicy[];
  /** A fraction such as "0.05" (Kubernetes 1.33 and later). */
  tolerance?: string | number;
}

export interface Hpa {
  metadata?: { name?: string; namespace?: string };
  spec?: {
    scaleTargetRef?: ObjectRef;
    minReplicas?: number;
    maxReplicas?: number;
    metrics?: MetricSpec[];
    behavior?: { scaleUp?: ScalingRules; scaleDown?: ScalingRules };
    /** autoscaling/v1 */
    targetCPUUtilizationPercentage?: number;
  };
  status?: {
    currentReplicas?: number;
    desiredReplicas?: number;
    lastScaleTime?: string;
    currentMetrics?: MetricStatus[] | null;
    /** autoscaling/v1 */
    currentCPUUtilizationPercentage?: number;
    conditions?: HpaCondition[];
  };
}

export type TargetType = "Utilization" | "AverageValue" | "Value";

/** One metric the autoscaler scales on, with its reading. */
export interface HpaMetric {
  key: string;
  /** Resource, ContainerResource, Pods, Object or External. */
  type: string;
  /** The resource (cpu, memory) or the metric's name. */
  name: string;
  container?: string;
  /** For Object metrics, the object the metric describes. */
  object?: ObjectRef;
  selector?: LabelSelector;
  /** Utilization is a percent of the pods' requests; AverageValue is per pod; Value is the total. */
  targetType: TargetType;
  target: number | string;
  current?: number | string;
  /** The reading divided by the target, when both are numbers. */
  ratio?: number;
  /** The replica count this reading alone asks for, before min and max. */
  wants?: number;
  /** No metrics in the spec: Kubernetes scales on 80% CPU. */
  isDefault?: boolean;
}

/** The fraction a reading may be off its target before the count changes (the controller's default). */
export const DEFAULT_TOLERANCE = 0.1;

function targetTypeOf(t: MetricTarget | undefined): TargetType {
  if (t?.type === "Utilization" || t?.type === "AverageValue" || t?.type === "Value") return t.type;
  if (t?.averageUtilization !== undefined) return "Utilization";
  if (t?.averageValue !== undefined) return "AverageValue";
  return "Value";
}

function pick(v: MetricValue | undefined, type: TargetType): number | string | undefined {
  if (!v) return undefined;
  if (type === "Utilization") return v.averageUtilization;
  return type === "AverageValue" ? v.averageValue : v.value;
}

/** The parts of a metric that tell it apart from the others of its type. */
function identify(m: MetricSpec | MetricStatus): { type: string; name: string; container?: string; object?: ObjectRef; selector?: LabelSelector } {
  const type = m.type ?? "";
  switch (type) {
    case "Resource": return { type, name: m.resource?.name ?? "" };
    case "ContainerResource": return { type, name: m.containerResource?.name ?? "", container: m.containerResource?.container };
    case "Pods": return { type, name: m.pods?.metric?.name ?? "", selector: m.pods?.metric?.selector };
    case "Object": return { type, name: m.object?.metric?.name ?? "", object: m.object?.describedObject, selector: m.object?.metric?.selector };
    case "External": return { type, name: m.external?.metric?.name ?? "", selector: m.external?.metric?.selector };
    default: return { type, name: "" };
  }
}

function keyOf(m: MetricSpec | MetricStatus): string {
  const id = identify(m);
  const obj = id.object ? `${id.object.kind ?? ""}/${id.object.name ?? ""}` : "";
  return [id.type, id.container ?? "", obj, id.name, id.selector ? JSON.stringify(id.selector) : ""].join("|");
}

function specTarget(m: MetricSpec): MetricTarget | undefined {
  return m.resource?.target ?? m.containerResource?.target ?? m.pods?.target ?? m.object?.target ?? m.external?.target;
}

function statusValue(m: MetricStatus | undefined): MetricValue | undefined {
  return m?.resource?.current ?? m?.containerResource?.current ?? m?.pods?.current ?? m?.object?.current ?? m?.external?.current;
}

const numeric = (v: number | string | undefined): number | undefined => (typeof v === "number" ? v : quantityValue(v));

/**
 * The replica count a reading asks for, as the controller works it out:
 * the current count times reading ÷ target, rounded up, or no change while
 * the reading is within the tolerance of its target.
 */
export function replicasFor(current: number, ratio: number | undefined, tolerance = { up: DEFAULT_TOLERANCE, down: DEFAULT_TOLERANCE }, type = ""): number | undefined {
  if (ratio === undefined || !Number.isFinite(ratio)) return undefined;
  // A target scaled to zero comes back on Object and External metrics alone.
  if (current <= 0) return type === "Object" || type === "External" ? Math.ceil(ratio) : undefined;
  const tol = ratio > 1 ? tolerance.up : tolerance.down;
  if (Math.abs(1 - ratio) <= tol) return current;
  return Math.ceil(ratio * current);
}

/** The metrics in the spec, each with its reading from the status and what it asks for. */
export function hpaMetrics(hpa: Hpa): HpaMetric[] {
  const spec = hpa.spec ?? {};
  const status = hpa.status ?? {};
  const replicas = status.currentReplicas ?? 0;
  const behavior = hpaBehavior(hpa);
  const tolerance = { up: behavior.up.tolerance, down: behavior.down.tolerance };

  let specs = spec.metrics ?? [];
  let statuses = status.currentMetrics ?? [];
  let isDefault = false;
  if (specs.length === 0) {
    // autoscaling/v1, or a spec without metrics: one CPU utilization target, 80% unless set.
    isDefault = spec.targetCPUUtilizationPercentage === undefined;
    specs = [{ type: "Resource", resource: { name: "cpu", target: { type: "Utilization", averageUtilization: spec.targetCPUUtilizationPercentage ?? 80 } } }];
    if (statuses.length === 0 && status.currentCPUUtilizationPercentage !== undefined) {
      statuses = [{ type: "Resource", resource: { name: "cpu", current: { averageUtilization: status.currentCPUUtilizationPercentage } } }];
    }
  }

  const used = new Set<number>();
  const seen = new Map<string, number>();
  return specs.map((m) => {
    const baseKey = keyOf(m);
    const n = seen.get(baseKey) ?? 0;
    seen.set(baseKey, n + 1);
    const idx = statuses.findIndex((s, i) => !used.has(i) && keyOf(s) === baseKey);
    if (idx >= 0) used.add(idx);
    const target = specTarget(m);
    const targetType = targetTypeOf(target);
    const want = pick(target, targetType);
    const cur = pick(statusValue(idx >= 0 ? statuses[idx] : undefined), targetType);
    const tv = numeric(want);
    const cv = numeric(cur);
    const ratio = tv !== undefined && cv !== undefined && tv > 0 ? cv / tv : undefined;
    const id = identify(m);
    return {
      ...id,
      key: n ? `${baseKey}#${n}` : baseKey,
      targetType,
      target: want ?? "",
      current: cur,
      ratio,
      wants: replicasFor(replicas, ratio, tolerance, id.type),
      ...(isDefault && { isDefault }),
    };
  });
}

/** The count the autoscaler aims for from its metrics: the highest any metric asks for, kept between min and max. */
export function proposedReplicas(hpa: Hpa, metrics = hpaMetrics(hpa)): number | undefined {
  const wants = metrics.map((m) => m.wants).filter((n): n is number => n !== undefined);
  if (wants.length === 0) return undefined;
  const min = hpa.spec?.minReplicas ?? 1;
  const max = hpa.spec?.maxReplicas ?? Infinity;
  return Math.min(max, Math.max(min, ...wants));
}

/**
 * A metric's target or reading as people read it: "70%", "250m" of CPU,
 * "128Mi" of memory. A memory target is written as the spec writes it
 * (formatAmount), a reading in whole Mi, as kubectl top prints usage.
 */
export function formatMetricValue(m: Pick<HpaMetric, "type" | "name" | "targetType">, v: number | string | undefined, what: "target" | "current" = "target"): string {
  if (v === undefined || v === "") return "";
  if (m.targetType === "Utilization") return `${v}%`;
  const n = numeric(v);
  if (n !== undefined && (m.type === "Resource" || m.type === "ContainerResource")) {
    if (m.name === "cpu") return formatCores(n);
    if (m.name === "memory" || m.name === "ephemeral-storage") {
      if (what === "current") return formatMemoryUsage(n);
      return typeof v === "string" ? formatAmount("bytes", v) : formatSpecMemory(n);
    }
  }
  return String(v);
}

export interface ScalingDirection {
  /** Seconds of earlier readings it considers before acting; 0 acts on the latest. */
  window: number;
  /** Max: the policy that allows the larger change; Min: the smaller; Disabled: never this way. */
  select: string;
  policies: { type: string; value: number; periodSeconds: number }[];
  tolerance: number;
  /** Not set in the spec: Kubernetes' defaults. */
  isDefault: boolean;
}

const DEFAULT_UP: ScalingDirection = {
  window: 0,
  select: "Max",
  policies: [{ type: "Pods", value: 4, periodSeconds: 15 }, { type: "Percent", value: 100, periodSeconds: 15 }],
  tolerance: DEFAULT_TOLERANCE,
  isDefault: true,
};
const DEFAULT_DOWN: ScalingDirection = {
  window: 300,
  select: "Max",
  policies: [{ type: "Percent", value: 100, periodSeconds: 15 }],
  tolerance: DEFAULT_TOLERANCE,
  isDefault: true,
};

function direction(rules: ScalingRules | undefined, defaults: ScalingDirection): ScalingDirection {
  if (!rules) return defaults;
  const tolerance = numeric(rules.tolerance);
  return {
    window: rules.stabilizationWindowSeconds ?? defaults.window,
    select: rules.selectPolicy ?? defaults.select,
    policies: rules.policies?.length
      ? rules.policies.map((p) => ({ type: p.type ?? "Pods", value: p.value ?? 0, periodSeconds: p.periodSeconds ?? 15 }))
      : defaults.policies,
    tolerance: tolerance ?? defaults.tolerance,
    isDefault: false,
  };
}

/** How fast it may scale up and down: the spec's behavior, or Kubernetes' defaults. */
export function hpaBehavior(hpa: Hpa): { up: ScalingDirection; down: ScalingDirection } {
  const b = hpa.spec?.behavior;
  return { up: direction(b?.scaleUp, DEFAULT_UP), down: direction(b?.scaleDown, DEFAULT_DOWN) };
}

/** The conditions in the order people read them: can it scale, does it read its metrics, is it held at a bound. */
const CONDITION_ORDER = ["AbleToScale", "ScalingActive", "ScalingLimited"];

export function hpaConditions(hpa: Hpa): HpaCondition[] {
  const rank = (c: HpaCondition) => {
    const i = CONDITION_ORDER.indexOf(c.type ?? "");
    return i < 0 ? CONDITION_ORDER.length : i;
  };
  return [...(hpa.status?.conditions ?? [])].sort((a, b) => rank(a) - rank(b));
}

/**
 * Whether a condition is as it should be: ScalingLimited is good when false,
 * the rest when true. Resting at the minimum because the load is low, or
 * scaling down step by step, is how it should be too.
 */
export function hpaConditionOk(c: HpaCondition): boolean {
  if (c.type === "ScalingLimited") return c.status !== "True" || c.reason === "TooFewReplicas" || c.reason === "ScaleDownLimit";
  // A target scaled to zero on purpose isn't a fault.
  if (c.type === "ScalingActive" && c.reason === "ScalingDisabled") return true;
  return c.status === "True";
}
