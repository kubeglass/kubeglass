// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - Drift policies and scan results.
 *
 * Shapes follow store.DriftPolicy and store.DriftScanResult. Findings use the
 * resource identifiers the drift detectors emit (internal/drift/detector.go):
 * "helm-release", "addon", "kubernetes-version", "gitops-app" and CRD GVRs.
 * Policies are KubeGlass's own, as its settings are: a new policy, a delete
 * and a scan show on the next read, until the page reloads.
 */
import { ApiError } from "@/lib/api";
import { randomId } from "@/lib/random-id";

import { ago } from "./helpers";

const PROD = "shopkube-prod-us-east-1";
const STAGING = "shopkube-staging-us-east-1";
const EU = "shopkube-prod-eu-west-1";
const DEV = "shopkube-dev-local";

const POLICY_STAGING = "3f6c2a1e-8b4d-4c7a-9e21-5d0b7f3a1c01";
const POLICY_EU = "7a9e4b2c-1d3f-4e5a-8b6c-2f0d9e8a7b02";
const POLICY_FLEET = "c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e03";

type DriftPolicy = {
  id: string; name: string; description?: string;
  resourceSelectors?: { group: string; version: string; resource: string; namespaces?: string[] }[];
  referenceCluster: string; targetClusters: string[]; skipFields?: string[];
  schedule?: string; enabled: boolean; createdAt: string; updatedAt: string;
};

function demoDriftPolicies(): DriftPolicy[] {
  return [
    {
      id: POLICY_STAGING, name: "prod-vs-staging",
      description: "Compare Helm releases and add-ons in production with staging",
      resourceSelectors: [
        { group: "apps", version: "v1", resource: "deployments", namespaces: ["production"] },
        { group: "", version: "v1", resource: "configmaps", namespaces: ["production"] },
      ],
      referenceCluster: PROD, targetClusters: [STAGING],
      skipFields: ["spec.replicas"],
      schedule: "*/30 * * * *", enabled: true,
      createdAt: ago(20160), updatedAt: ago(4320),
    },
    {
      id: POLICY_EU, name: "us-east-vs-eu-west",
      description: "Keep the two production regions on the same chart and CRD versions",
      resourceSelectors: [
        { group: "apps", version: "v1", resource: "deployments" },
        { group: "apiextensions.k8s.io", version: "v1", resource: "customresourcedefinitions" },
      ],
      referenceCluster: PROD, targetClusters: [EU],
      schedule: "0 * * * *", enabled: true,
      createdAt: ago(10080), updatedAt: ago(10080),
    },
    {
      id: POLICY_FLEET, name: "fleet-baseline",
      description: "Manual check of every cluster against production",
      resourceSelectors: [{ group: "", version: "v1", resource: "namespaces" }],
      referenceCluster: PROD, targetClusters: [STAGING, EU, DEV],
      enabled: false,
      createdAt: ago(5040), updatedAt: ago(5040),
    },
  ];
}

type Severity = "critical" | "warning" | "info";
interface Finding {
  resource: string;
  name: string;
  namespace?: string;
  severity: Severity;
  sourceCluster: string;
  targetCluster: string;
  differences: { path: string; type: "added" | "removed" | "changed"; sourceValue?: unknown; targetValue?: unknown }[];
}

/** Mirrors drift.summarizeFindings. */
function summarize(findings: Finding[], clusterCount: number) {
  const s = { critical: 0, warning: 0, info: 0, totalResources: 0, totalClusters: clusterCount };
  const resources = new Set<string>();
  for (const f of findings) {
    s[f.severity]++;
    resources.add(`${f.resource}/${f.name}`);
  }
  s.totalResources = resources.size;
  return s;
}

function result(id: string, policyRef: string, minutesAgo: number, targets: string[], findings: Finding[]) {
  return {
    id, timestamp: ago(minutesAgo), policyRef, referenceCluster: PROD, targetClusters: targets,
    findings, summary: summarize(findings, targets.length),
  };
}

type DriftResult = ReturnType<typeof result>;

function demoDriftResults(): DriftResult[] {
  const toStaging = (f: Omit<Finding, "sourceCluster" | "targetCluster">): Finding => ({ ...f, sourceCluster: PROD, targetCluster: STAGING });
  const toEU = (f: Omit<Finding, "sourceCluster" | "targetCluster">): Finding => ({ ...f, sourceCluster: PROD, targetCluster: EU });
  return [
    result("9b1c7e2a-4f3d-4a6b-8c5e-1d2f3a4b5c01", POLICY_STAGING, 25, [STAGING], [
      toStaging({ resource: "helm-release", name: "prometheus", namespace: "monitoring", severity: "critical", differences: [
        { path: "chartVersion", type: "changed", sourceValue: "67.8.0", targetValue: "68.4.0" },
        { path: "valuesHash", type: "changed", sourceValue: "sha256:4f1a9c", targetValue: "sha256:b72e0d" },
      ] }),
      toStaging({ resource: "helm-release", name: "cert-manager", namespace: "cert-manager", severity: "info", differences: [
        { path: "chartVersion", type: "changed", sourceValue: "v1.16.3", targetValue: "v1.16.2" },
        { path: "appVersion", type: "changed", sourceValue: "v1.16.3", targetValue: "v1.16.2" },
      ] }),
    ]),
    result("4e8d2b6f-0a1c-4d3e-9f7a-6b5c4d3e2f02", POLICY_EU, 55, [EU], [
      toEU({ resource: "helm-release", name: "ingress-nginx", namespace: "ingress-nginx", severity: "warning", differences: [
        { path: "chartVersion", type: "changed", sourceValue: "4.12.0", targetValue: "4.11.3" },
        { path: "appVersion", type: "changed", sourceValue: "1.12.0", targetValue: "1.11.3" },
      ] }),
      toEU({ resource: "helm-release", name: "kyverno", namespace: "kyverno", severity: "warning", differences: [{ path: "presence", type: "removed", sourceValue: "3.3.4" }] }),
      toEU({ resource: "addon", name: "kyverno", severity: "warning", differences: [{ path: "presence", type: "removed" }] }),
      toEU({ resource: "apiextensions.k8s.io/v1/customresourcedefinitions", name: "kyverno.io/ClusterPolicy", severity: "warning", differences: [{ path: "presence", type: "removed" }] }),
      toEU({ resource: "apiextensions.k8s.io/v1/customresourcedefinitions", name: "kyverno.io/Policy", severity: "warning", differences: [{ path: "presence", type: "removed" }] }),
    ]),
  ];
}

/** The policies and results as the demo's changes left them, newest result first. */
let state: { policies: DriftPolicy[]; results: DriftResult[] } | undefined;
const current = () => (state ??= { policies: demoDriftPolicies(), results: demoDriftResults() });

/**
 * A scan of reference against targets, as the engine saves it. The demo's
 * clusters don't change, so it finds what the last scan of those clusters
 * found, and nothing between clusters it never compared.
 */
function scan(policyRef: string, reference: string, targets: string[]): DriftResult {
  const findings = targets.flatMap((target) => current().results
    .find((r) => r.referenceCluster === reference && r.targetClusters.includes(target))
    ?.findings.filter((f) => f.targetCluster === target) ?? []);
  const scanned = { id: randomId(), timestamp: new Date().toISOString(), policyRef, referenceCluster: reference, targetClusters: targets, findings, summary: summarize(findings, targets.length) };
  current().results.unshift(scanned);
  return scanned;
}

const invalid = (message: string) => new ApiError(400, "Bad Request", { error: "validation_error", message });

/** A cron field as internal/drift's parser reads it: its values, the highest it takes (7, Sunday again), and its names. */
const CRON_FIELDS: readonly { name: string; min: number; max: number; top: number; names?: readonly string[] }[] = [
  { name: "minute", min: 0, max: 59, top: 59 },
  { name: "hour", min: 0, max: 23, top: 23 },
  { name: "day of month", min: 1, max: 31, top: 31 },
  { name: "month", min: 1, max: 12, top: 12, names: ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"] },
  { name: "day of week", min: 0, max: 6, top: 7, names: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] },
];
const CRON_DESCRIPTORS = ["@yearly", "@annually", "@monthly", "@weekly", "@daily", "@midnight", "@hourly"];
/** Go's %q of a plain string. */
const quote = (s: string) => JSON.stringify(s);
const cut = (s: string, sep: string): [string, string, boolean] => {
  const i = s.indexOf(sep);
  return i < 0 ? [s, "", false] : [s.slice(0, i), s.slice(i + 1), true];
};

/** Why internal/drift's ValidateSchedule refuses expr, in its words, or undefined when it takes it. */
function scheduleError(expr: string): string | undefined {
  const named = expr.trim();
  if (named.startsWith("@")) {
    if (named.split(/\s+/)[0] === "@every") return "@every isn't taken; a schedule is five fields, such as */30 * * * *";
    if (CRON_DESCRIPTORS.includes(named)) return undefined;
    return `${quote(named)} is none of ${CRON_DESCRIPTORS.slice(0, -1).join(", ")} and ${CRON_DESCRIPTORS.at(-1)}`;
  }
  const fields = named ? named.split(/\s+/) : [];
  if (fields.length !== CRON_FIELDS.length) {
    return `a schedule has five fields (minute, hour, day of month, month, day of week); ${quote(expr)} has ${fields.length}`;
  }
  for (const [i, f] of CRON_FIELDS.entries()) {
    const value = (text: string, term: string): string | undefined => {
      const n = /^[+-]?\d+$/.test(text) ? Number(text) : NaN;
      if (f.names?.includes(text.toLowerCase()) || (n >= f.min && n <= f.top)) return undefined;
      const what = `${f.min}-${f.top}${f.name === "month" ? " or JAN-DEC" : f.name === "day of week" ? " or SUN-SAT" : ""}`;
      return text === term ? `the ${f.name} ${quote(term)} isn't ${what}` : `${quote(text)} in the ${f.name} ${quote(term)} isn't ${what}`;
    };
    const number = (text: string) => (f.names?.includes(text.toLowerCase()) ? f.names.indexOf(text.toLowerCase()) + f.min : Number(text));
    for (const term of fields[i]!.split(",")) {
      const [span, step, stepped] = cut(term, "/");
      if (span !== "*" && span !== "?") {
        const [first, last, isRange] = cut(span, "-");
        const bad = isRange ? value(first, term) ?? value(last, term) : value(span, term);
        if (bad) return bad;
        if (isRange && number(first) > number(last)) return `the ${f.name} range ${quote(term)} starts after it ends`;
      }
      if (stepped && !(/^[+-]?\d+$/.test(step) && Number(step) > 0)) return `the step in the ${f.name} ${quote(term)} is no number above 0`;
    }
  }
  return undefined;
}

/**
 * /api/v1/drift/policies, its {id} and {id}/run, /api/v1/drift/scan and
 * /api/v1/drift/results, as internal/api/drift_policy_handlers.go answers
 * them; undefined for other paths. changed: the answers cached before are
 * out of date.
 */
export function demoDrift(path: string, method: string, query: string, body: unknown): { data: unknown; changed?: boolean } | undefined {
  const s = current();
  if (path === "/api/v1/drift/policies") {
    if (method === "GET") return { data: s.policies };
    if (method !== "POST") return undefined;
    const input = (body ?? {}) as Partial<DriftPolicy>;
    if (!input.name) throw invalid("Policy name is required");
    if (!input.referenceCluster) throw invalid("Reference cluster is required");
    // The reference isn't compared with itself.
    const targetClusters = (input.targetClusters ?? []).filter((c) => c !== input.referenceCluster);
    if (targetClusters.length === 0) throw invalid("A target cluster other than the reference cluster is required");
    // Spaces around the schedule are dropped.
    const schedule = input.schedule?.trim() || undefined;
    const why = schedule ? scheduleError(schedule) : undefined;
    if (why) throw invalid(`Schedule: ${why}`);
    const now = new Date().toISOString();
    const policy: DriftPolicy = { ...input, id: randomId(), name: input.name, referenceCluster: input.referenceCluster, targetClusters, schedule, enabled: input.enabled ?? false, createdAt: now, updatedAt: now };
    s.policies.push(policy);
    return { data: policy, changed: true };
  }
  const one = /^\/api\/v1\/drift\/policies\/([^/]+)(\/run)?$/.exec(path);
  if (one) {
    const id = decodeURIComponent(one[1]!);
    if (method === "DELETE" && !one[2]) {
      s.policies = s.policies.filter((p) => p.id !== id);
      return { data: null, changed: true };
    }
    if (method === "POST" && one[2]) {
      const policy = s.policies.find((p) => p.id === id);
      if (!policy) throw new ApiError(404, "Not Found", { error: "not_found", message: "Policy not found" });
      return { data: scan(policy.id, policy.referenceCluster, policy.targetClusters), changed: true };
    }
    return undefined;
  }
  if (path === "/api/v1/drift/scan" && method === "POST") {
    const req = (body ?? {}) as { referenceCluster?: string; targetClusters?: string[] };
    if (!req.referenceCluster || !req.targetClusters?.length) throw invalid("referenceCluster and targetClusters are required");
    return { data: scan("", req.referenceCluster, req.targetClusters), changed: true };
  }
  if (path === "/api/v1/drift/results" && method === "GET") {
    const q = new URLSearchParams(query);
    const ref = q.get("policyRef");
    const limit = Number(q.get("limit") ?? "");
    const list = s.results.filter((r) => !ref || r.policyRef === ref);
    return { data: limit > 0 ? list.slice(0, limit) : list };
  }
  return undefined;
}
