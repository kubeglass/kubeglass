// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Deployment-specific diagnostic step generators and runners.
 *
 * Checks ReplicaSet status, pod breakdown, rollout conditions,
 * HPA conflicts, and namespace resource quotas.
 */
import { t } from "@/i18n";
import { apiClient } from "@/lib/api";
import type { Pod } from "@/types/kubernetes";

import {
  delay,
  extractPodStatus,
  getNestedValue,
  listObjectsIn,
  type StepStatus,
  type StepUpdater,
  type TroubleshootStep,
} from "./types";
/**
 * Generate Deployment-specific troubleshooting steps.
 *
 * Checks ReplicaSet status, pod breakdown, rollout conditions,
 * HPA conflicts, and namespace resource quotas.
 */
export function buildDeploymentSteps(
  _resource: Record<string, unknown>,
  _namespace: string,
  _name: string,
): TroubleshootStep[] {
  return [
    {
      id: "deploy-replicas",
      title: t("deploySteps.replicasetStatus"),
      description: t("deploySteps.checkOwnedReplicasetsFor"),
      status: "pending",
      detail: "",
      expanded: false,
    },
    {
      id: "deploy-pods",
      title: t("deploySteps.podStatusBreakdown"),
      description: t("deploySteps.summarizeTheStateOf"),
      status: "pending",
      detail: "",
      expanded: false,
    },
    {
      id: "deploy-conditions",
      title: t("deploySteps.rolloutConditions"),
      description: t("deploySteps.reviewDeploymentConditionsFor"),
      status: "pending",
      detail: "",
      expanded: false,
    },
    {
      id: "deploy-hpa",
      title: t("deploySteps.hpaConflicts"),
      description: t("deploySteps.detectHorizontalpodautoscalersThatMay"),
      status: "pending",
      detail: "",
      expanded: false,
    },
    {
      id: "deploy-quotas",
      title: t("deploySteps.namespaceResourceQuotas"),
      description: t("deploySteps.checkIfNamespaceQuotas"),
      status: "pending",
      detail: "",
      expanded: false,
    },
  ];
}


/** Run all Deployment troubleshooting steps sequentially. */
export async function runDeploymentSteps(
  resource: Record<string, unknown>,
  namespace: string,
  name: string,
  updateStep: StepUpdater,
  signal: AbortSignal,
): Promise<void> {
  const specReplicas = (getNestedValue(resource, "spec.replicas") as number) ?? 0;
  const readyReplicas = (getNestedValue(resource, "status.readyReplicas") as number) ?? 0;
  const conditions = (getNestedValue(resource, "status.conditions") as Array<{ type: string; status: string; reason?: string; message?: string }>) ?? [];
  const matchLabels = getNestedValue(resource, "spec.selector.matchLabels") as Record<string, string> | undefined;

  updateStep("deploy-replicas", { status: "checking" });
  try {
    const res = await apiClient.get<{ data?: Array<{ metadata: { name: string; ownerReferences?: Array<{ kind: string; name: string }> }; status: { replicas: number; readyReplicas: number; availableReplicas: number } }> }>(
      `/api/v1/namespaces/${namespace}/replicasets`,
      { signal },
    );
    const allRS = res?.data ?? [];
    const ownedRS = allRS.filter((rs) =>
      rs.metadata.ownerReferences?.some((or) => or.kind === "Deployment" && or.name === name),
    );
    if (ownedRS.length === 0) {
      updateStep("deploy-replicas", { status: "warn", detail: t("deploySteps.noReplicasetsFoundOwned") });
    } else {
      const active = ownedRS.filter((rs) => rs.status.replicas > 0);
      const lines = active.map(
        (rs) => `• ${rs.metadata.name}: ${rs.status.readyReplicas ?? 0}/${rs.status.replicas} ready`,
      );
      const allHealthy = active.every((rs) => rs.status.readyReplicas === rs.status.replicas);
      updateStep("deploy-replicas", {
        status: allHealthy ? "pass" : "fail",
        detail: `${t("deploySteps.replicaSets", { count: ownedRS.length, active: active.length })}\n${lines.join("\n")}`,
      });
    }
  } catch {
    /* ReplicaSet API unavailable - report step failure */
    updateStep("deploy-replicas", { status: "error", detail: t("deploySteps.failedToFetchReplicasets") });
  }

  if (signal.aborted) return;

  updateStep("deploy-pods", { status: "checking" });
  try {
    const res = await apiClient.get<{ data?: Pod[] }>(
      `/api/v1/namespaces/${namespace}/pods`,
      { signal },
    );
    const allPods = res?.data ?? [];
    const matchingPods = matchLabels
      ? allPods.filter((p) =>
          Object.entries(matchLabels).every(([k, v]) => p.metadata.labels?.[k] === v),
        )
      : [];
    const byPhase: Record<string, number> = {};
    for (const p of matchingPods) {
      const phase = extractPodStatus(p as unknown as Record<string, unknown>);
      byPhase[phase] = (byPhase[phase] ?? 0) + 1;
    }
    const lines = Object.entries(byPhase).map(([phase, count]) => `• ${phase}: ${count}`);
    const hasUnhealthy = matchingPods.some(
      (p) => p.status.phase !== "Running" && p.status.phase !== "Succeeded",
    );
    updateStep("deploy-pods", {
      status: hasUnhealthy ? "fail" : "pass",
      detail: matchingPods.length > 0
        ? `${t("deploySteps.matchingPods", { count: matchingPods.length })}\n${lines.join("\n")}`
        : t("deploySteps.noPodsMatchThe"),
    });
  } catch {
    /* Pod list API unavailable - report step failure */
    updateStep("deploy-pods", { status: "error", detail: t("deploySteps.failedToFetchPods") });
  }

  if (signal.aborted) return;

  updateStep("deploy-conditions", { status: "checking" });
  await delay(150);
  const progressing = conditions.find((c) => c.type === "Progressing");
  const available = conditions.find((c) => c.type === "Available");
  const conditionLines: string[] = [];
  let condStatus: StepStatus = "pass";
  if (progressing) {
    conditionLines.push(`Progressing: ${progressing.status} - ${progressing.reason ?? ""} ${progressing.message ?? ""}`);
    if (progressing.status !== "True") condStatus = "warn";
    if (progressing.reason === "ProgressDeadlineExceeded") condStatus = "fail";
  }
  if (available) {
    conditionLines.push(`Available: ${available.status} - ${available.reason ?? ""} ${available.message ?? ""}`);
    if (available.status !== "True") condStatus = "fail";
  }
  updateStep("deploy-conditions", {
    status: condStatus,
    detail: conditionLines.length > 0
      ? conditionLines.join("\n")
      : t("deploySteps.desiredReadyNoConditions", { specReplicas, readyReplicas }),
  });

  if (signal.aborted) return;

  updateStep("deploy-hpa", { status: "checking" });
  try {
    const res = await apiClient.get<{ data?: Array<{ spec: { scaleTargetRef: { kind: string; name: string }; minReplicas?: number; maxReplicas: number }; status: { currentReplicas: number; desiredReplicas: number } }> }>(
      `/api/v1/namespaces/${namespace}/horizontalpodautoscalers`,
      { signal },
    );
    const hpas = res?.data ?? [];
    const matching = hpas.filter(
      (h) => h.spec.scaleTargetRef.kind === "Deployment" && h.spec.scaleTargetRef.name === name,
    );
    if (matching.length === 0) {
      updateStep("deploy-hpa", { status: "pass", detail: t("deploySteps.noHpaTargetsThis") });
    } else {
      const hpa = matching[0];
      if (!hpa) {
        updateStep("deploy-hpa", { status: "pass", detail: t("deploySteps.noHpaTargetsThis") });
      } else {
        const conflict = specReplicas < (hpa.spec.minReplicas ?? 1) || specReplicas > hpa.spec.maxReplicas;
        updateStep("deploy-hpa", {
          status: conflict ? "warn" : "pass",
          detail: [
            t("deploySteps.hpaRange", { min: hpa.spec.minReplicas ?? 1, max: hpa.spec.maxReplicas, current: hpa.status.currentReplicas, desired: hpa.status.desiredReplicas, spec: specReplicas }),
            conflict ? t("deploySteps.hpaConflict") : "",
          ].filter(Boolean).join(" "),
        });
      }
    }
  } catch {
    /* HPA API unavailable - report step failure */
    updateStep("deploy-hpa", { status: "error", detail: t("deploySteps.failedToFetchHpa") });
  }

  if (signal.aborted) return;

  updateStep("deploy-quotas", { status: "checking" });
  try {
    const quotas = await listObjectsIn<{ metadata: { name: string }; status: { hard: Record<string, string>; used: Record<string, string> } }>("", "v1", "resourcequotas", namespace, signal);
    if (quotas.length === 0) {
      updateStep("deploy-quotas", { status: "pass", detail: t("deploySteps.noResourcequotasInThis") });
    } else {
      const issues: string[] = [];
      for (const q of quotas) {
        for (const [key, hardVal] of Object.entries(q.status.hard)) {
          const usedVal = q.status.used[key];
          if (usedVal && key.includes("pods") && parseInt(usedVal, 10) >= parseInt(hardVal, 10)) {
            issues.push(`• ${q.metadata.name}: ${key} used ${usedVal}/${hardVal}`);
          }
        }
      }
      if (issues.length > 0) {
        updateStep("deploy-quotas", {
          status: "fail",
          detail: `${t("deploySteps.quotaReached")}\n${issues.join("\n")}`,
        });
      } else {
        updateStep("deploy-quotas", {
          status: "pass",
          detail: t("deploySteps.quotaSPresentNone", { count: quotas.length }),
        });
      }
    }
  } catch {
    /* ResourceQuota API unavailable - report step failure */
    updateStep("deploy-quotas", { status: "error", detail: t("deploySteps.failedToFetchResourcequota") });
  }
}
