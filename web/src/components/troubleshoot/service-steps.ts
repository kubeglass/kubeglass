// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Service-specific diagnostic step generators and runners.
 *
 * Checks selector/pod matches, pod readiness, port alignment,
 * and NetworkPolicy interference.
 */
import { t } from "@/i18n";
import { apiClient } from "@/lib/api";
import type { Pod } from "@/types/kubernetes";

import {
  delay,
  getNestedValue,
  listObjectsIn,
  type StepUpdater,
  type TroubleshootStep,
} from "./types";
/**
 * Generate Service-specific troubleshooting steps.
 *
 * Checks selector/pod matches, pod readiness, port alignment,
 * and NetworkPolicy interference.
 */
export function buildServiceSteps(
  _resource: Record<string, unknown>,
  _namespace: string,
  _name: string,
): TroubleshootStep[] {
  return [
    {
      id: "svc-selector",
      title: t("serviceSteps.selectorPodMatches"),
      description: t("serviceSteps.verifyTheServiceSelector"),
      status: "pending",
      detail: "",
      expanded: false,
    },
    {
      id: "svc-readiness",
      title: t("serviceSteps.podReadiness"),
      description: t("serviceSteps.checkThatMatchingPods"),
      status: "pending",
      detail: "",
      expanded: false,
    },
    {
      id: "svc-ports",
      title: t("common.ports"),
      description: t("serviceSteps.ensureServiceTargetportsMatch"),
      status: "pending",
      detail: "",
      expanded: false,
    },
    {
      id: "svc-netpol",
      title: t("serviceSteps.networkpolicyBlocking"),
      description: t("serviceSteps.detectNetworkpoliciesThatMay"),
      status: "pending",
      detail: "",
      expanded: false,
    },
  ];
}


/** Run all Service troubleshooting steps sequentially. */
export async function runServiceSteps(
  resource: Record<string, unknown>,
  namespace: string,
  _name: string,
  updateStep: StepUpdater,
  signal: AbortSignal,
): Promise<void> {
  const selector = getNestedValue(resource, "spec.selector") as Record<string, string> | undefined;
  const svcPorts = (getNestedValue(resource, "spec.ports") as Array<{ port: number; targetPort: number | string; protocol: string }>) ?? [];

  updateStep("svc-selector", { status: "checking" });
  let matchingPods: Pod[] = [];
  try {
    const res = await apiClient.get<{ data?: Pod[] }>(
      `/api/v1/namespaces/${namespace}/pods`,
      { signal },
    );
    const allPods = res?.data ?? [];
    matchingPods = selector
      ? allPods.filter((p) =>
          Object.entries(selector).every(([k, v]) => p.metadata.labels?.[k] === v),
        )
      : [];
    if (!selector || Object.keys(selector).length === 0) {
      updateStep("svc-selector", {
        status: "warn",
        detail: t("serviceSteps.serviceHasNoSelector"),
      });
    } else if (matchingPods.length === 0) {
      updateStep("svc-selector", {
        status: "fail",
        detail: t("serviceSteps.noPodsMatchSelector", { selector: JSON.stringify(selector) }),
      });
    } else {
      updateStep("svc-selector", {
        status: "pass",
        detail: t("serviceSteps.podSMatchSelector", { count: matchingPods.length, selector: JSON.stringify(selector) }),
      });
    }
  } catch {
    /* Pod list API unavailable - report step failure */
    updateStep("svc-selector", { status: "error", detail: t("serviceSteps.failedToFetchPods") });
  }

  if (signal.aborted) return;

  updateStep("svc-readiness", { status: "checking" });
  await delay(150);
  const readyPods = matchingPods.filter(
    (p) => p.status.conditions?.some((c) => c.type === "Ready" && c.status === "True"),
  );
  if (matchingPods.length === 0) {
    updateStep("svc-readiness", { status: "warn", detail: t("serviceSteps.noMatchingPodsTo") });
  } else if (readyPods.length === 0) {
    updateStep("svc-readiness", {
      status: "fail",
      detail: t("serviceSteps.0MatchingPodsAre", { count: matchingPods.length }),
    });
  } else if (readyPods.length < matchingPods.length) {
    updateStep("svc-readiness", {
      status: "warn",
      detail: t("serviceSteps.podsAreReadySome", { count: readyPods.length, count2: matchingPods.length }),
    });
  } else {
    updateStep("svc-readiness", {
      status: "pass",
      detail: t("serviceSteps.allMatchingPodS", { count: readyPods.length }),
    });
  }

  if (signal.aborted) return;

  updateStep("svc-ports", { status: "checking" });
  await delay(150);
  if (svcPorts.length === 0) {
    updateStep("svc-ports", { status: "warn", detail: t("serviceSteps.serviceHasNoPorts") });
  } else {
    const mismatches: string[] = [];
    for (const sp of svcPorts) {
      const targetPort = sp.targetPort;
      const matched = matchingPods.some((p) =>
        p.spec.containers.some((c) =>
          c.ports?.some((cp) => {
            if (typeof targetPort === "number") return cp.containerPort === targetPort;
            return cp.containerPort === parseInt(String(targetPort), 10);
          }),
        ),
      );
      if (!matched && matchingPods.length > 0) {
        mismatches.push(t("serviceSteps.targetPortOf", { targetPort: String(targetPort), port: String(sp.port) }));
      }
    }
    if (mismatches.length > 0) {
      updateStep("svc-ports", {
        status: "fail",
        detail: t("serviceSteps.portMismatchesNoMatching", { value: mismatches.join(", ") }),
      });
    } else {
      updateStep("svc-ports", {
        status: "pass",
        detail: t("serviceSteps.allServicePortS", { count: svcPorts.length }),
      });
    }
  }

  if (signal.aborted) return;

  updateStep("svc-netpol", { status: "checking" });
  try {
    const policies = await listObjectsIn<{ metadata: { name: string }; spec: { podSelector: { matchLabels?: Record<string, string> }; policyTypes?: string[] } }>("networking.k8s.io", "v1", "networkpolicies", namespace, signal);
    if (policies.length === 0) {
      updateStep("svc-netpol", { status: "pass", detail: t("serviceSteps.noNetworkpoliciesInThis") });
    } else {
      // Check if any policy selects the same pods and has ingress restrictions
      const affecting = policies.filter((np) => {
        const npSelector = np.spec.podSelector.matchLabels ?? {};
        if (Object.keys(npSelector).length === 0) return true; // Applies to all pods
        return matchingPods.some((p) =>
          Object.entries(npSelector).every(([k, v]) => p.metadata.labels?.[k] === v),
        );
      });
      const ingressPolicies = affecting.filter(
        (np) => !np.spec.policyTypes || np.spec.policyTypes.includes("Ingress"),
      );
      if (ingressPolicies.length > 0) {
        updateStep("svc-netpol", {
          status: "warn",
          detail: t("serviceSteps.netpolIngress", { count: ingressPolicies.length, names: ingressPolicies.map((p) => p.metadata.name).join(", ") }),
        });
      } else {
        updateStep("svc-netpol", {
          status: "pass",
          detail: t("serviceSteps.networkpolicyIesPresentNone", { count: policies.length }),
        });
      }
    }
  } catch {
    /* NetworkPolicy API unavailable - report step failure */
    updateStep("svc-netpol", { status: "error", detail: t("serviceSteps.failedToFetchNetworkpolicy") });
  }
}
