// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - Health Scan results and rules.
 */
import { gradeForScore } from "@/lib/health-grade";

import { ago, envelope } from "./helpers";

type Severity = "critical" | "warning" | "info";

interface Finding {
  severity: Severity;
  category: string;
  rule: string;
  message: string;
  params: Record<string, string>;
  resource: { kind: string; name: string; namespace?: string };
  remediation: string;
}

const DEDUCTION: Record<Severity, number> = { critical: 10, warning: 3, info: 1 };

/** One finding per container, worded as the scanner words its container checks. */
function perContainer(severity: Severity, category: string, rule: string, what: string, remediation: string, containers: [container: string, pod: string, namespace: string][]): Finding[] {
  return containers.map(([container, name, namespace]) => ({
    severity, category, rule, remediation,
    message: `Container "${container}" in pod "${name}" ${what}`,
    params: { container, pod: name },
    resource: { kind: "Pod", name, namespace },
  }));
}

/**
 * Health scan of the non-system namespaces (the default scope). Findings use
 * the server's rule IDs and categories and point at resources in demo-data.ts.
 * Score, grade, summary and category summaries are worked out with the same
 * arithmetic as the scanner: critical -10, warning -3, info -1.
 */
function demoHealthScanResult() {
  const findings: Finding[] = [
    { severity: "critical", category: "security", rule: "SEC-002", message: 'Container "busybox" in pod "debug-pod-manual" runs in privileged mode', params: { container: "busybox", pod: "debug-pod-manual" }, resource: { kind: "Pod", name: "debug-pod-manual", namespace: "default" }, remediation: "Remove privileged mode unless the container needs full access to the host." },
    ...perContainer("warning", "security", "SEC-001", "may run as root (no runAsNonRoot set)", "Set securityContext.runAsNonRoot: true and specify a non-root runAsUser.", [
      ["api-gateway", "api-gateway-7b9f4c6d8-xq2lm", "production"],
      ["api-gateway", "api-gateway-7b9f4c6d8-kp7mn", "production"],
      ["api-gateway", "api-gateway-7b9f4c6d8-rz8vw", "production"],
      ["frontend", "frontend-preview-9a8b7c6d5-q6p7m", "staging"],
      ["catalog-service", "catalog-service-9c8d7e6f5-bx2c4", "dev"],
    ]),
    ...perContainer("warning", "pods", "POD-005", "has no readiness probe", "Add a readiness probe to ensure traffic is only sent to healthy pods.", [
      ["api-gateway", "api-gateway-canary-8c7d6e5f4-mn4q5", "staging"],
      ["frontend", "frontend-preview-9a8b7c6d5-q6p7m", "staging"],
      ["recommendation-engine", "recommendation-engine-7a6b5c4d3-cd456", "dev"],
    ]),
    { severity: "warning", category: "networking", rule: "NET-002", message: 'Deployment "ingress-nginx-controller" in "ingress-nginx" runs Ingress NGINX (registry.k8s.io/ingress-nginx/controller:v1.12.0), which gets no more releases or security fixes', params: { kind: "Deployment", name: "ingress-nginx-controller", namespace: "ingress-nginx", image: "registry.k8s.io/ingress-nginx/controller:v1.12.0" }, resource: { kind: "Deployment", name: "ingress-nginx-controller", namespace: "ingress-nginx" }, remediation: "The Kubernetes project retired Ingress NGINX in March 2026; it keeps working but gets no fixes. Move to Gateway API (ingress2gateway converts Ingress objects) or to another Ingress controller." },
    { severity: "info", category: "workloads", rule: "WRK-006", message: 'Deployment "user-service" (2 replicas) has no PodDisruptionBudget', params: { name: "user-service", replicas: "2" }, resource: { kind: "Deployment", name: "user-service", namespace: "production" }, remediation: "Create a PDB to protect availability during voluntary disruptions (node drain, upgrades)." },
    ...perContainer("info", "pods", "POD-006", "has no liveness probe", "Add a liveness probe to detect and restart hung processes.", [
      ["order-processor", "order-processor-6e5a8b7c3-gh567", "production"],
      ["catalog-service", "catalog-service-9c8d7e6f5-bx2c4", "dev"],
      ["recommendation-engine", "recommendation-engine-7a6b5c4d3-cd456", "dev"],
    ]),
    { severity: "info", category: "security", rule: "SEC-004", message: 'Container "payment-service" in pod "payment-service-4c3b2a1d0-j9kxn" has a writable root filesystem', params: { container: "payment-service", pod: "payment-service-4c3b2a1d0-j9kxn" }, resource: { kind: "Pod", name: "payment-service-4c3b2a1d0-j9kxn", namespace: "production" }, remediation: "Set readOnlyRootFilesystem: true and use emptyDir volumes for writeable paths." },
    ...([["staging-env", "staging"], ["dev-env", "dev"], ["catalog-service-config", "dev"], ["grafana-dashboards", "monitoring"], ["argocd-ssh-known-hosts-cm", "argocd"]] as const).map(([name, namespace]): Finding => (
      { severity: "info", category: "config", rule: "CFG-001", message: `ConfigMap "${name}" in "${namespace}" isn't used by any pod or workload in its namespace`, params: { name, namespace }, resource: { kind: "ConfigMap", name, namespace }, remediation: "Verify if this ConfigMap is needed. It may be referenced by a CronJob, init container, or sidecar." }
    )),
  ];

  const summary = { critical: 0, warning: 0, info: 0, total: findings.length, passed: 0 };
  const categorySummaries: Record<string, { critical: number; warning: number; info: number; score: number; grade: string }> = {};
  let deduction = 0;
  for (const f of findings) {
    summary[f.severity] += 1;
    deduction += DEDUCTION[f.severity];
    const cat = (categorySummaries[f.category] ??= { critical: 0, warning: 0, info: 0, score: 100, grade: "A" });
    cat[f.severity] += 1;
    cat.score = Math.max(0, cat.score - DEDUCTION[f.severity]);
    cat.grade = gradeForScore(cat.score);
  }
  const score = Math.max(0, 100 - deduction);

  return {
    summary,
    score,
    grade: gradeForScore(score),
    findings,
    scannedAt: ago(5),
    durationMs: 1840,
    scope: "cluster",
    // Counts exclude kube-system and kube-public, as the scanner does by default.
    resourceCounts: { pods: 38, deployments: 22, statefulsets: 4, daemonsets: 1, jobs: 3, services: 19, endpoints: 19, pvcs: 4, pvs: 5, nodes: 3, pdbs: 3, configmaps: 11, secrets: 14 },
    categorySummaries,
  };
}

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/health-scan", () => envelope(demoHealthScanResult())],
];
