// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Pod-specific diagnostic step generators and runners.
 *
 * Analyzes container statuses, events, resource limits, image pull,
 * PVC bindings, node conditions, and restart counts.
 */
import { sentenceGap, t } from "@/i18n";
import { apiClient } from "@/lib/api";
import { eventsUID } from "@/lib/kube-objects";
import { lastTermination } from "@/lib/pod-status";
import type { ContainerStatus } from "@/types/kubernetes";

import {
  delay,
  eventsUnreadable,
  extractPodStatus,
  fetchResourceEvents,
  getNestedValue,
  listObjectsIn,
  type StepUpdater,
  type TroubleshootStep,
} from "./types";
/**
 * Generate Pod-specific troubleshooting steps.
 *
 * Analyzes container statuses, events, resource limits, image pull,
 * PVC bindings, node conditions, and restart counts.
 */
export function buildPodSteps(
  resource: Record<string, unknown>,
  _namespace: string,
  _name: string,
): TroubleshootStep[] {
  const status = extractPodStatus(resource);
  const steps: TroubleshootStep[] = [];

  // container Status & Exit Codes
  steps.push({
    id: "pod-container-status",
    title: t("podSteps.containerStatusExitCodes"),
    description: t("podSteps.checkEachContainerS"),
    status: "pending",
    detail: "",
    expanded: false,
  });

  // scheduling Events
  steps.push({
    id: "pod-events",
    title: t("podSteps.eventsSchedulingLifecycle"),
    description: t("podSteps.fetchEventsForScheduling"),
    status: "pending",
    detail: "",
    expanded: false,
  });

  // resource Limits vs Requests
  steps.push({
    id: "pod-resources",
    title: t("podSteps.resourceLimitsVsRequests"),
    description: t("podSteps.compareConfiguredCpuMemory"),
    status: "pending",
    detail: "",
    expanded: false,
  });

  // image Pull Status
  steps.push({
    id: "pod-image-pull",
    title: t("podSteps.imagePullStatus"),
    description: t("podSteps.verifyContainerImagesAre"),
    status: "pending",
    detail: "",
    expanded: false,
  });

  // PVC Binding (if volumes used)
  const volumes = getNestedValue(resource, "spec.volumes") as unknown[] | undefined;
  const hasPVCs = volumes?.some((v) => {
    const vol = v as Record<string, unknown>;
    return vol.persistentVolumeClaim !== undefined;
  });
  if (hasPVCs) {
    steps.push({
      id: "pod-pvc",
      title: t("podSteps.persistentvolumeclaimBinding"),
      description: t("podSteps.checkThatAllReferenced"),
      status: "pending",
      detail: "",
      expanded: false,
    });
  }

  // node Conditions
  const nodeName = getNestedValue(resource, "spec.nodeName") as string | undefined;
  if (nodeName || status === "Pending") {
    steps.push({
      id: "pod-node",
      title: t("podSteps.nodeConditions"),
      description: nodeName
        ? t("podSteps.checkConditionsOnNode", { nodeName })
        : t("podSteps.podIsNotYet"),
      status: "pending",
      detail: "",
      expanded: false,
    });
  }

  // restart History
  steps.push({
    id: "pod-restarts",
    title: t("podSteps.restartCountHistory"),
    description: t("podSteps.reviewContainerRestartCounts"),
    status: "pending",
    detail: "",
    expanded: false,
  });

  // previous Container Logs
  steps.push({
    id: "pod-prev-logs",
    title: t("podSteps.previousContainerLogs"),
    description: t("podSteps.fetchLogsFromThe"),
    status: "pending",
    detail: "",
    expanded: false,
  });

  return steps;
}


/** Run all Pod troubleshooting steps sequentially. */
export async function runPodSteps(
  resource: Record<string, unknown>,
  namespace: string,
  name: string,
  updateStep: StepUpdater,
  signal: AbortSignal,
): Promise<void> {
  const ownStatuses = (getNestedValue(resource, "status.containerStatuses") as ContainerStatus[]) ?? [];
  const containers = (getNestedValue(resource, "spec.containers") as Array<Record<string, unknown>>) ?? [];
  // The pod's native sidecars (init containers with restartPolicy Always)
  // run beside its own containers, so their state and restarts count as
  // the list's Ready and Restarts count them.
  const initSpecs = (getNestedValue(resource, "spec.initContainers") as Array<{ name: string; restartPolicy?: string }> | undefined) ?? [];
  const sidecarNames = new Set(initSpecs.filter((c) => c.restartPolicy === "Always").map((c) => c.name));
  const sidecarStatuses = ((getNestedValue(resource, "status.initContainerStatuses") as ContainerStatus[] | undefined) ?? []).filter((cs) => sidecarNames.has(cs.name));
  const containerStatuses = [...sidecarStatuses, ...ownStatuses];
  const nameOf = (cs: ContainerStatus) => (sidecarNames.has(cs.name) ? t("podContainers.role.sidecar", { name: cs.name }) : cs.name);

  updateStep("pod-container-status", { status: "checking" });
  await delay(200); // Small delay for visual feedback
  const crashingContainers = containerStatuses.filter(
    (cs) => cs.state.waiting?.reason === "CrashLoopBackOff" || cs.state.terminated,
  );
  // A crash-looping container waits to restart; how it stopped is in its last
  // state. One that runs again and is ready got past an old kill.
  const oomKilled = (cs: ContainerStatus) => lastTermination(cs)?.reason === "OOMKilled";
  const oomContainers = containerStatuses.filter((cs) => oomKilled(cs) && !(cs.state.running && cs.ready));
  const pastOom = containerStatuses.filter((cs) => oomKilled(cs) && cs.state.running && cs.ready);
  if (oomContainers.length > 0) {
    const names = oomContainers.map((c) => t("podSteps.exitCode", { name: nameOf(c), exitCode: lastTermination(c)?.exitCode ?? "-" })).join(", ");
    updateStep("pod-container-status", {
      status: "fail",
      detail: t("podSteps.oomkilledContainersIncreaseMemory", { names }),
    });
  } else if (crashingContainers.length > 0) {
    const lines = crashingContainers.map((cs) => {
      const exitCode = lastTermination(cs)?.exitCode ?? "-";
      const reason = cs.state.waiting?.reason ?? cs.state.terminated?.reason ?? t("common.unknown");
      return `• ${t("podSteps.containerExit", { name: nameOf(cs), reason, exitCode, restarts: cs.restartCount })}`;
    });
    updateStep("pod-container-status", {
      status: "fail",
      detail: `${t("podSteps.unhealthyContainers")}\n${lines.join("\n")}`,
    });
  } else if (containerStatuses.every((cs) => cs.ready)) {
    updateStep("pod-container-status", pastOom.length > 0 ? {
      status: "warn",
      detail: t("podSteps.allContainerSAre", { count: containerStatuses.length }) + sentenceGap()
        + t("podSteps.pastOomKill", { count: pastOom.length, names: pastOom.map(nameOf).join(", ") }),
    } : {
      status: "pass",
      detail: t("podSteps.allContainerSAre", { count: containerStatuses.length }),
    });
  } else {
    const waiting = containerStatuses.filter((cs) => cs.state.waiting);
    const detail = waiting.length > 0
      ? t("podSteps.waitingContainers", { containers: waiting.map((cs) => `${nameOf(cs)} (${cs.state.waiting?.reason})`).join(", ") })
      : t("podSteps.containersNotReady", { count: containerStatuses.filter((cs) => !cs.ready).length });
    updateStep("pod-container-status", { status: "warn", detail });
  }

  if (signal.aborted) return;

  updateStep("pod-events", { status: "checking" });
  // Unread events are an error the step says, not a pass; the checks after it go on.
  const events = await fetchResourceEvents(namespace, "Pod", name, signal, eventsUID(resource)).catch((e: unknown) => {
    if (!signal.aborted) updateStep("pod-events", { status: "error", detail: eventsUnreadable(e) });
    return undefined;
  });
  if (signal.aborted) return;

  const warningEvents = (events ?? []).filter((e) => e.type === "Warning");
  const schedulingErrors = warningEvents.filter((e) =>
    ["FailedScheduling", "Unschedulable", "FailedMount", "FailedAttachVolume"].includes(e.reason),
  );
  const pullErrors = warningEvents.filter((e) =>
    ["Failed", "ErrImagePull", "ImagePullBackOff"].includes(e.reason),
  );
  const probeErrors = warningEvents.filter((e) =>
    ["Unhealthy", "ProbeWarning"].includes(e.reason),
  );

  if (!events) {
    // Said above.
  } else if (schedulingErrors.length > 0 || pullErrors.length > 0 || probeErrors.length > 0) {
    const lines: string[] = [];
    if (schedulingErrors.length > 0) {
      lines.push(t("podSteps.eventsScheduling", { messages: schedulingErrors.map((e) => e.message).join("; ") }));
    }
    if (pullErrors.length > 0) {
      lines.push(t("podSteps.eventsImagePull", { messages: pullErrors.map((e) => e.message).join("; ") }));
    }
    if (probeErrors.length > 0) {
      lines.push(t("podSteps.eventsProbes", { messages: probeErrors.map((e) => e.message).join("; ") }));
    }
    updateStep("pod-events", {
      status: "fail",
      detail: lines.join("\n"),
    });
  } else if (warningEvents.length > 0) {
    updateStep("pod-events", {
      status: "warn",
      detail: t("podSteps.warningEvents", { count: warningEvents.length, reasons: warningEvents.slice(0, 3).map((e) => e.reason).join(", ") }),
    });
  } else {
    updateStep("pod-events", {
      status: "pass",
      detail: events.length > 0
        ? t("podSteps.eventSFoundNo", { count: events.length })
        : t("podSteps.noEventsFoundFor"),
    });
  }

  if (signal.aborted) return;

  updateStep("pod-resources", { status: "checking" });
  await delay(150);
  const resourceIssues: string[] = [];
  for (const c of containers) {
    const cName = (c.name as string) ?? "unknown";
    const resources = c.resources as Record<string, Record<string, string>> | undefined;
    if (!resources) {
      resourceIssues.push(`• ${t("podSteps.noRequestsOrLimits", { name: cName })}`);
      continue;
    }
    const requests = resources.requests;
    const limits = resources.limits;
    if (!requests && !limits) {
      resourceIssues.push(`• ${t("podSteps.noRequestsOrLimits", { name: cName })}`);
    } else if (!limits) {
      resourceIssues.push(`• ${t("podSteps.requestsNoLimits", { name: cName })}`);
    } else if (!requests) {
      resourceIssues.push(`• ${t("podSteps.limitsNoRequests", { name: cName })}`);
    }
  }
  if (resourceIssues.length > 0) {
    updateStep("pod-resources", {
      status: "warn",
      detail: resourceIssues.join("\n"),
    });
  } else {
    updateStep("pod-resources", {
      status: "pass",
      detail: t("podSteps.allContainersHaveBoth"),
    });
  }

  if (signal.aborted) return;

  updateStep("pod-image-pull", { status: "checking" });
  await delay(150);
  const pullBackoff = containerStatuses.filter(
    (cs) => cs.state.waiting?.reason === "ImagePullBackOff" || cs.state.waiting?.reason === "ErrImagePull",
  );
  if (pullBackoff.length > 0) {
    const details = pullBackoff.map((cs) => `• ${nameOf(cs)}: ${cs.image} - ${cs.state.waiting?.message ?? cs.state.waiting?.reason}`);
    updateStep("pod-image-pull", {
      status: "fail",
      detail: `${t("podSteps.imagePullFailures")}\n${details.join("\n")}\n\n${t("podSteps.imagePullHint")}`,
    });
  } else {
    const images = containerStatuses.map((cs) => cs.image);
    updateStep("pod-image-pull", {
      status: "pass",
      detail: t("podSteps.allImagesPulledSuccessfully", { value: images.join(", ") }),
    });
  }

  if (signal.aborted) return;

  const volumes = (getNestedValue(resource, "spec.volumes") as Array<Record<string, unknown>>) ?? [];
  const pvcVolumes = volumes.filter((v) => v.persistentVolumeClaim !== undefined);
  if (pvcVolumes.length > 0) {
    updateStep("pod-pvc", { status: "checking" });
    try {
      const pvcs = await listObjectsIn<{ metadata: { name: string }; status: { phase: string } }>("", "v1", "persistentvolumeclaims", namespace, signal);
      const pvcNames = pvcVolumes.map((v) => ((v.persistentVolumeClaim as Record<string, string>)?.claimName) ?? "unknown");
      const unboundPVCs = pvcNames.filter((pName) => {
        const found = pvcs.find((p) => p.metadata.name === pName);
        return !found || found.status.phase !== "Bound";
      });
      if (unboundPVCs.length > 0) {
        updateStep("pod-pvc", {
          status: "fail",
          detail: t("podSteps.unboundPvcsCheckStorageclass", { value: unboundPVCs.join(", ") }),
        });
      } else {
        updateStep("pod-pvc", {
          status: "pass",
          detail: t("podSteps.allPvcSAre", { count: pvcNames.length }),
        });
      }
    } catch {
      /* PVC API unavailable - report step failure */
      updateStep("pod-pvc", {
        status: "error",
        detail: t("podSteps.failedToFetchPvc"),
      });
    }
  }

  if (signal.aborted) return;

  const nodeName = getNestedValue(resource, "spec.nodeName") as string | undefined;
  if (nodeName) {
    updateStep("pod-node", { status: "checking" });
    try {
      const res = await apiClient.get<{ data?: Array<{ metadata: { name: string }; status: { conditions: Array<{ type: string; status: string }> } }> }>(
        "/api/v1/nodes",
        { signal },
      );
      const nodes = res?.data ?? [];
      const node = nodes.find((n) => n.metadata.name === nodeName);
      if (!node) {
        updateStep("pod-node", { status: "warn", detail: t("podSteps.nodeNotFoundIn", { nodeName }) });
      } else {
        const badConditions = node.status.conditions.filter(
          (c) => (c.type === "Ready" && c.status !== "True") || (c.type !== "Ready" && c.status === "True"),
        );
        if (badConditions.length > 0) {
          updateStep("pod-node", {
            status: "fail",
            detail: t("podSteps.nodeIssues", { node: nodeName, conditions: badConditions.map((c) => `${c.type}=${c.status}`).join(", ") }),
          });
        } else {
          updateStep("pod-node", {
            status: "pass",
            detail: t("podSteps.nodeIsHealthyAll", { nodeName }),
          });
        }
      }
    } catch {
      /* Node API unavailable - report step failure */
      updateStep("pod-node", { status: "error", detail: t("podSteps.failedToFetchNode") });
    }
  } else if (extractPodStatus(resource) === "Pending") {
    updateStep("pod-node", {
      status: "warn",
      detail: t("podSteps.podHasNotBeen"),
    });
  }

  if (signal.aborted) return;

  updateStep("pod-restarts", { status: "checking" });
  await delay(100);
  const totalRestarts = containerStatuses.reduce((sum, cs) => sum + cs.restartCount, 0);
  if (totalRestarts > 10) {
    const breakdown = containerStatuses.map((cs) => `• ${nameOf(cs)}: ${t("podSteps.restartCount", { count: cs.restartCount })}`).join("\n");
    updateStep("pod-restarts", {
      status: "fail",
      detail: `${t("podSteps.highRestarts", { count: totalRestarts })}\n${breakdown}`,
    });
  } else if (totalRestarts > 0) {
    const breakdown = containerStatuses.map((cs) => `• ${nameOf(cs)}: ${t("podSteps.restartCount", { count: cs.restartCount })}`).join("\n");
    updateStep("pod-restarts", {
      status: "warn",
      detail: `${t("podSteps.restarts", { count: totalRestarts })}\n${breakdown}`,
    });
  } else {
    updateStep("pod-restarts", {
      status: "pass",
      detail: t("podSteps.noContainerRestartsRecorded"),
    });
  }

  if (signal.aborted) return;

  updateStep("pod-prev-logs", { status: "checking" });
  // The container that restarted, the crashing one first: the first container may never have.
  const restarted = containerStatuses.filter((cs) => cs.restartCount > 0);
  const previous = restarted.find((cs) => crashingContainers.includes(cs)) ?? restarted[0];
  if (previous) {
    try {
      const logs = await apiClient.get<string>(
        `/api/v1/namespaces/${namespace}/pods/${name}/log`,
        { params: { container: previous.name, previous: "true", tailLines: "50" }, signal },
      );
      const logText = typeof logs === "string" ? logs : JSON.stringify(logs);
      if (logText && logText.length > 0) {
        updateStep("pod-prev-logs", {
          status: "warn",
          detail: `${t("podSteps.previousLogs", { container: nameOf(previous) })}\n\n${logText.slice(0, 2000)}`,
        });
      } else {
        updateStep("pod-prev-logs", {
          status: "pass",
          detail: t("podSteps.noPreviousContainerLogs"),
        });
      }
    } catch {
      /* Previous logs unavailable - container may not have restarted */
      updateStep("pod-prev-logs", {
        status: "warn",
        detail: t("podSteps.couldNotFetchPrevious"),
      });
    }
  } else {
    updateStep("pod-prev-logs", {
      status: "pass",
      detail: t("podSteps.noRestartsDetectedPrevious"),
    });
  }
}
