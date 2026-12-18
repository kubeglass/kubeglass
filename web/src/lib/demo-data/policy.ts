// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - Policy violations (Gatekeeper & Kyverno).
 */
import { policyRank } from "@/lib/policy-rank";

/**
 * Kyverno PolicyReport results, shaped as internal/api/policy_handlers.go
 * returns them. Kyverno is the only policy engine in the demo cluster (there
 * is no Gatekeeper). A "warn" result is action "warn"; for a "fail" the
 * server reads the policy: "deny" when it is Enforce, "audit" when Audit.
 * A policy without a severity annotation gives no severity.
 */
const kyverno = (
  policy: string, rule: string, severity: "high" | "medium" | "low" | "info" | "", category: string,
  action: "deny" | "audit" | "warn", resourceKind: string, resourceName: string, resourceNamespace: string | undefined, message: string,
) => ({ engine: "kyverno" as const, policy, rule, severity, message, resourceKind, resourceName, resourceNamespace, action, category });

const VIOLATIONS = [
  kyverno("disallow-privileged-containers", "privileged-containers", "high", "Pod Security Standards (Baseline)", "deny", "DaemonSet", "kube-proxy", "kube-system", "validation error: Privileged mode is disallowed. The fields spec.containers[*].securityContext.privileged must be unset or set to `false`. rule privileged-containers failed at path /spec/template/spec/containers/0/securityContext/privileged/"),
  kyverno("restrict-image-registries", "validate-registries", "high", "Best Practices", "deny", "Pod", "debug-pod-manual", "default", "validation error: Unknown image registry. Images must come from ghcr.io/shopkube, registry.k8s.io or quay.io. rule validate-registries failed at path /spec/containers/0/image/"),
  kyverno("require-run-as-nonroot", "run-as-non-root", "high", "Pod Security Standards (Restricted)", "deny", "Pod", "debug-pod-manual", "default", "validation error: Running as root is not allowed. Either the field spec.securityContext.runAsNonRoot or spec.containers[*].securityContext.runAsNonRoot must be set to `true`."),
  kyverno("require-probes", "validate-probes", "medium", "Best Practices", "audit", "Deployment", "order-processor", "production", "validation error: Liveness, readiness, or startup probes are required for all containers. rule autogen-validate-probes failed at path /spec/template/spec/containers/0/readinessProbe/"),
  kyverno("require-probes", "validate-probes", "medium", "Best Practices", "audit", "Deployment", "notification-svc", "production", "validation error: Liveness, readiness, or startup probes are required for all containers. rule autogen-validate-probes failed at path /spec/template/spec/containers/0/livenessProbe/"),
  kyverno("require-ro-rootfs", "validate-readOnlyRootFilesystem", "medium", "Best Practices", "deny", "Deployment", "payment-service", "production", "validation error: Root filesystem must be read-only. rule autogen-validate-readOnlyRootFilesystem failed at path /spec/template/spec/containers/0/securityContext/readOnlyRootFilesystem/"),
  kyverno("require-labels", "check-for-labels", "medium", "Best Practices", "audit", "Deployment", "frontend-preview", "staging", "validation error: The label `app.kubernetes.io/name` is required. rule autogen-check-for-labels failed at path /spec/template/metadata/labels/app.kubernetes.io/name/"),
  kyverno("disallow-latest-tag", "require-image-tag", "medium", "Best Practices", "warn", "Pod", "debug-pod-manual", "default", "validation error: Using a mutable image tag such as 'latest' or a short tag such as '1.36' is not allowed. Pin the image to a digest."),
  kyverno("restrict-nodeport", "validate-nodeport", "medium", "Best Practices", "warn", "Service", "grafana", "monitoring", "validation error: Services of type NodePort are not allowed. rule validate-nodeport failed at path /spec/type/"),
  kyverno("disallow-default-namespace", "validate-pod-namespace", "low", "Multi-Tenancy", "warn", "Pod", "debug-pod-manual", "default", "validation error: Using 'default' namespace is not allowed for pods. rule validate-pod-namespace failed at path /metadata/namespace/"),
  kyverno("require-labels", "check-for-labels", "low", "Best Practices", "warn", "Deployment", "metrics-server", "kube-system", "validation error: The label `team` is required. rule autogen-check-for-labels failed at path /spec/template/metadata/labels/team/"),
  kyverno("require-pdb", "require-pdb", "", "Sample", "audit", "Deployment", "user-service", "production", "Deployment production/user-service has 2 replicas and no matching PodDisruptionBudget."),
  kyverno("restrict-host-path", "check-hostpath", "info", "Other", "warn", "DaemonSet", "node-exporter", "monitoring", "HostPath volumes are discouraged. Volume 'proc' mounts /proc from the host."),
];

function demoPolicyViolations(params: URLSearchParams) {
  const engine = params.get("engine");
  const severity = params.get("severity");
  // One namespace, or several (the allowed ones); cluster-wide objects show with either.
  const namespaces = params.get("namespace") ? [params.get("namespace")!] : params.get("namespaces")?.split(",").filter(Boolean) ?? [];
  const shown = VIOLATIONS
    .filter((v) => (!engine || v.engine === engine) && (!severity || v.severity === (severity === "none" ? "" : severity)) && (namespaces.length === 0 || !v.resourceNamespace || namespaces.includes(v.resourceNamespace)))
    .sort((a, b) => policyRank(a) - policyRank(b));

  // Summary maps only carry keys that occur, as the Go handler builds them.
  const countBy = (key: "severity" | "engine" | "action") =>
    shown.reduce<Record<string, number>>((acc, v) => {
      const k = key === "severity" && !v.severity ? "none" : v[key];
      acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {});

  const summary = {
    total: shown.length,
    bySeverity: countBy("severity"),
    byEngine: countBy("engine"),
    byAction: countBy("action"),
    policyCount: new Set(shown.map((v) => `${v.engine}/${v.policy}`)).size,
  };

  // The demo cluster has Kyverno, whose reports the demo user may read, and no Gatekeeper.
  const engines: Record<string, string> = {};
  if (!engine || engine === "gatekeeper") engines.gatekeeper = "notInstalled";
  if (!engine || engine === "kyverno") engines.kyverno = "ok";

  return { violations: shown, summary, engines };
}

/** Every Kyverno result the demo cluster's PolicyReports hold, for its policy and report objects. */
export function demoKyvernoResults() {
  return VIOLATIONS;
}

/** The violations the server returns for a request's query (engine, severity, namespace, namespaces). */
export function demoPolicyViolationsFor(query: string) {
  return demoPolicyViolations(new URLSearchParams(query));
}

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/policy/violations", () => demoPolicyViolations(new URLSearchParams())],
];
