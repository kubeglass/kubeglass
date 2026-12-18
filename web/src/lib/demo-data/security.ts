// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - Security, NetworkPolicies, HPAs, VPAs, PDBs, ResourceQuotas, LimitRanges.
 */
import { DEMO_PRIMARY, demoContext } from "./connect";
import { ago, envelope, uid } from "./helpers";

export function demoNetworkPolicies(namespace?: string) {
  const all = [
    { name: "deny-all-ingress", namespace: "production", spec: { podSelector: {}, policyTypes: ["Ingress" as const], ingress: [] } },
    { name: "allow-api-gateway", namespace: "production", spec: { podSelector: { matchLabels: { app: "api-gateway" } }, policyTypes: ["Ingress" as const], ingress: [{ from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ingress-nginx" } } }], ports: [{ port: 8080, protocol: "TCP" }] }] } },
    { name: "allow-db-access", namespace: "production", spec: { podSelector: { matchLabels: { app: "postgres" } }, policyTypes: ["Ingress" as const], ingress: [{ from: [{ podSelector: { matchLabels: { "db-access": "true" } } }], ports: [{ port: 5432, protocol: "TCP" }] }] } },
    { name: "allow-monitoring", namespace: "monitoring", spec: { podSelector: {}, policyTypes: ["Ingress" as const], ingress: [{ from: [{ namespaceSelector: {} }], ports: [{ port: 9090, protocol: "TCP" }, { port: 9100, protocol: "TCP" }] }] } },
  ];
  const filtered = namespace ? all.filter((n) => n.namespace === namespace) : all;
  return filtered.map((n) => ({
    metadata: { name: n.name, namespace: n.namespace, uid: uid(), creationTimestamp: ago(20160), labels: {} },
    spec: n.spec,
  }));
}

/**
 * The demo's autoscalers. In the first demo cluster, user-service's can't
 * read its metrics, so its application needs attention though every pod is
 * ready; elsewhere it scales. api-gateway's scales down slowly.
 */
export function demoHPAs(namespace?: string) {
  const all = [
    { name: "api-gateway", namespace: "production", target: "api-gateway", minReplicas: 2, maxReplicas: 8, currentReplicas: 3, cpuTarget: 70, cpuCurrent: 58, memTarget: 80, memCurrent: 62, scaledAgo: 62, slowDown: true },
    { name: "user-service", namespace: "production", target: "user-service", minReplicas: 2, maxReplicas: 6, currentReplicas: 2, cpuTarget: 70, cpuCurrent: 41, memTarget: 80, memCurrent: 55, blind: true, scaledAgo: 4320 },
    { name: "frontend-preview", namespace: "staging", target: "frontend-preview", minReplicas: 1, maxReplicas: 4, currentReplicas: 1, cpuTarget: 75, cpuCurrent: 32, memTarget: 85, memCurrent: 41 },
  ];
  const filtered = namespace ? all.filter((h) => h.namespace === namespace) : all;
  return filtered.map((h) => {
    const blind = !!h.blind && demoContext() === DEMO_PRIMARY;
    const atMin = h.currentReplicas <= h.minReplicas;
    return {
      metadata: { name: h.name, namespace: h.namespace, uid: uid(), creationTimestamp: ago(10080), labels: {} },
      spec: {
        scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: h.target },
        minReplicas: h.minReplicas,
        maxReplicas: h.maxReplicas,
        metrics: [{ type: "Resource", resource: { name: "cpu", target: { type: "Utilization", averageUtilization: h.cpuTarget } } }, { type: "Resource", resource: { name: "memory", target: { type: "Utilization", averageUtilization: h.memTarget } } }],
        ...(h.slowDown && {
          behavior: {
            scaleUp: { stabilizationWindowSeconds: 0, selectPolicy: "Max", policies: [{ type: "Pods", value: 2, periodSeconds: 60 }, { type: "Percent", value: 50, periodSeconds: 60 }] },
            scaleDown: { stabilizationWindowSeconds: 600, selectPolicy: "Max", policies: [{ type: "Pods", value: 1, periodSeconds: 120 }] },
          },
        }),
      },
      status: {
        currentReplicas: h.currentReplicas,
        desiredReplicas: h.currentReplicas,
        ...(h.scaledAgo !== undefined && { lastScaleTime: ago(h.scaledAgo) }),
        currentMetrics: blind ? [] : [{ type: "Resource", resource: { name: "cpu", current: { averageUtilization: h.cpuCurrent, averageValue: `${h.cpuCurrent}m` } } }, { type: "Resource", resource: { name: "memory", current: { averageUtilization: h.memCurrent, averageValue: `${Math.round(128 * h.memCurrent / 100)}Mi` } } }],
        conditions: blind
          ? [
            { type: "AbleToScale", status: "True", reason: "SucceededGetScale", lastTransitionTime: ago(10080), message: "the HPA controller was able to get the target's current scale" },
            { type: "ScalingActive", status: "False", reason: "FailedGetResourceMetric", lastTransitionTime: ago(95), message: "the HPA was unable to compute the replica count: failed to get cpu utilization: unable to get metrics for resource cpu: no metrics returned from resource metrics API" },
          ]
          : [
            { type: "AbleToScale", status: "True", reason: "ReadyForNewScale", lastTransitionTime: ago(10080), message: "recommended size matches current size" },
            { type: "ScalingActive", status: "True", reason: "ValidMetricFound", lastTransitionTime: ago(10080), message: "the HPA was able to successfully calculate a replica count from cpu resource utilization (percentage of request)" },
            atMin
              ? { type: "ScalingLimited", status: "True", reason: "TooFewReplicas", lastTransitionTime: ago(600), message: "the desired replica count is less than the minimum replica count" }
              : { type: "ScalingLimited", status: "False", reason: "DesiredWithinRange", lastTransitionTime: ago(h.scaledAgo ?? 600), message: "the desired count is within the acceptable range" },
          ],
      },
    };
  });
}

/** The demo's disruption budgets: postgres and redis run one pod each that may not go, so draining their nodes stops. */
export function demoPDBs(namespace?: string) {
  const all = [
    { name: "postgres-pdb", namespace: "production", selector: { app: "postgres" }, minAvailable: 1, currentHealthy: 1, desiredHealthy: 1, disruptionsAllowed: 0 },
    { name: "redis-pdb", namespace: "production", selector: { app: "redis" }, minAvailable: 1, currentHealthy: 1, desiredHealthy: 1, disruptionsAllowed: 0 },
    { name: "api-gateway-pdb", namespace: "production", selector: { app: "api-gateway" }, maxUnavailable: 1, currentHealthy: 3, desiredHealthy: 2, disruptionsAllowed: 1 },
  ];
  const filtered = namespace ? all.filter((p) => p.namespace === namespace) : all;
  return filtered.map((p) => ({
    metadata: { name: p.name, namespace: p.namespace, uid: uid(), creationTimestamp: ago(20160), labels: {} },
    spec: { selector: { matchLabels: p.selector }, ...("minAvailable" in p ? { minAvailable: p.minAvailable } : { maxUnavailable: p.maxUnavailable }) },
    status: {
      currentHealthy: p.currentHealthy, desiredHealthy: p.desiredHealthy, disruptionsAllowed: p.disruptionsAllowed, expectedPods: p.currentHealthy, observedGeneration: 1,
      conditions: [p.disruptionsAllowed > 0
        ? { type: "DisruptionAllowed", status: "True", reason: "SufficientPods", lastTransitionTime: ago(20160), message: "" }
        : { type: "DisruptionAllowed", status: "False", reason: "InsufficientPods", lastTransitionTime: ago(20160), message: "" }],
    },
  }));
}

export function demoResourceQuotas(namespace?: string) {
  const all = [
    // Used values follow POD_SPECS in demo-data.ts: 13 non-terminated pods in
    // production and 4 in staging, each requesting 100m/128Mi with 500m/512Mi limits.
    { name: "production-quota", namespace: "production", hard: { "requests.cpu": "16", "requests.memory": "32Gi", "limits.cpu": "32", "limits.memory": "64Gi", pods: "50", services: "20", configmaps: "50", secrets: "50", "requests.storage": "200Gi", persistentvolumeclaims: "10" }, used: { "requests.cpu": "1300m", "requests.memory": "1664Mi", "limits.cpu": "6500m", "limits.memory": "6656Mi", pods: "13", services: "9", configmaps: "2", secrets: "4", "requests.storage": "60Gi", persistentvolumeclaims: "3" } },
    { name: "staging-quota", namespace: "staging", hard: { "requests.cpu": "4", "requests.memory": "8Gi", "limits.cpu": "8", "limits.memory": "16Gi", pods: "20", services: "10", "services.loadbalancers": "0" }, used: { "requests.cpu": "400m", "requests.memory": "512Mi", "limits.cpu": "2", "limits.memory": "2Gi", pods: "4", services: "2", "services.loadbalancers": "0" } },
    // No best-effort pods: every dev pod sets requests.
    { name: "dev-best-effort", namespace: "dev", scopes: ["BestEffort"], hard: { pods: "0" }, used: { pods: "0" } },
  ];
  const filtered = namespace ? all.filter((q) => q.namespace === namespace) : all;
  return filtered.map((q) => ({
    metadata: { name: q.name, namespace: q.namespace, uid: uid(), creationTimestamp: ago(30240), labels: {} },
    spec: { hard: q.hard, ...("scopes" in q && { scopes: q.scopes }) },
    status: { hard: q.hard, used: q.used },
  }));
}

export function demoLimitRanges(namespace?: string) {
  const all = [
    { name: "default-limits", namespace: "production", limits: [
      { type: "Container", default: { cpu: "500m", memory: "512Mi" }, defaultRequest: { cpu: "100m", memory: "128Mi" }, max: { cpu: "4", memory: "8Gi" }, min: { cpu: "50m", memory: "64Mi" }, maxLimitRequestRatio: { cpu: "10" } },
      { type: "Pod", max: { cpu: "8", memory: "16Gi" } },
      { type: "PersistentVolumeClaim", min: { storage: "1Gi" }, max: { storage: "100Gi" } },
    ] },
    { name: "default-limits", namespace: "staging", limits: [{ type: "Container", default: { cpu: "250m", memory: "256Mi" }, defaultRequest: { cpu: "50m", memory: "64Mi" }, max: { cpu: "2", memory: "4Gi" }, min: { cpu: "25m", memory: "32Mi" } }] },
  ];
  const filtered = namespace ? all.filter((l) => l.namespace === namespace) : all;
  return filtered.map((l) => ({
    metadata: { name: l.name, namespace: l.namespace, uid: uid(), creationTimestamp: ago(30240), labels: {} },
    spec: { limits: l.limits },
  }));
}

/**
 * The demo's vertical autoscalers. api-gateway's pods ask for less CPU
 * than they use and more memory; user-service's are about right; order-
 * processor's has no recommendation yet.
 */
export function demoVPAs(namespace?: string) {
  const all = [
    {
      name: "api-gateway", namespace: "production", mode: "Off",
      policies: [{ containerName: "*", minAllowed: { cpu: "50m", memory: "64Mi" }, maxAllowed: { cpu: "2", memory: "2Gi" }, controlledResources: ["cpu", "memory"] }],
      recs: [{ containerName: "api-gateway", lowerBound: { cpu: "180m", memory: "90Mi" }, target: { cpu: "250m", memory: "96Mi" }, uncappedTarget: { cpu: "250m", memory: "96Mi" }, upperBound: { cpu: "600m", memory: "120Mi" } }],
      conditions: [{ type: "RecommendationProvided", status: "True", lastTransitionTime: ago(2880) }],
    },
    {
      name: "user-service", namespace: "production", mode: "Recreate", minReplicas: 2,
      policies: [{ containerName: "user-service", maxAllowed: { cpu: "1", memory: "1Gi" }, controlledValues: "RequestsOnly" }],
      recs: [{ containerName: "user-service", lowerBound: { cpu: "60m", memory: "100Mi" }, target: { cpu: "93m", memory: "131072k" }, uncappedTarget: { cpu: "93m", memory: "131072k" }, upperBound: { cpu: "400m", memory: "400Mi" } }],
      conditions: [
        { type: "RecommendationProvided", status: "True", lastTransitionTime: ago(600) },
        { type: "LowConfidence", status: "True", lastTransitionTime: ago(600), message: "" },
      ],
    },
    {
      name: "order-processor", namespace: "production", mode: "Initial",
      policies: [],
      recs: [],
      conditions: [{ type: "RecommendationProvided", status: "False", lastTransitionTime: ago(3) }],
    },
  ];
  const filtered = namespace ? all.filter((v) => v.namespace === namespace) : all;
  return filtered.map((v) => ({
    metadata: { name: v.name, namespace: v.namespace, uid: uid(), creationTimestamp: ago(4320), labels: {} },
    spec: {
      targetRef: { apiVersion: "apps/v1", kind: "Deployment", name: v.name },
      updatePolicy: { updateMode: v.mode, ...(v.minReplicas !== undefined && { minReplicas: v.minReplicas }) },
      ...(v.policies.length > 0 && { resourcePolicy: { containerPolicies: v.policies } }),
    },
    status: {
      ...(v.recs.length > 0 && { recommendation: { containerRecommendations: v.recs } }),
      conditions: v.conditions,
    },
  }));
}

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/networkpolicies", () => envelope(demoNetworkPolicies())],
  ["/api/v1/horizontalpodautoscalers", () => envelope(demoHPAs())],
  ["/api/v1/poddisruptionbudgets", () => envelope(demoPDBs())],
  ["/api/v1/resourcequotas", () => envelope(demoResourceQuotas())],
  ["/api/v1/limitranges", () => envelope(demoLimitRanges())],
  ["/api/v1/verticalpodautoscalers", () => envelope(demoVPAs())],
];

export const namespacedRoutes: ReadonlyArray<readonly [string, (ns: string) => unknown]> = [
  ["networkpolicies", (ns) => envelope(demoNetworkPolicies(ns))],
  ["horizontalpodautoscalers", (ns) => envelope(demoHPAs(ns))],
  ["poddisruptionbudgets", (ns) => envelope(demoPDBs(ns))],
  ["resourcequotas", (ns) => envelope(demoResourceQuotas(ns))],
  ["limitranges", (ns) => envelope(demoLimitRanges(ns))],
  ["verticalpodautoscalers", (ns) => envelope(demoVPAs(ns))],
];
