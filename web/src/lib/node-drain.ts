// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import type { QueryClient } from "@tanstack/react-query";

import { confirm } from "@/components/dialogs/ConfirmDialog";
import { kubeToast } from "@/components/notifications/Toast";
import { t } from "@/i18n";
import { apiClient, ApiError, P } from "@/lib/api";
import { clusterIfMoved } from "@/lib/cluster-marks";
import { useAppStore } from "@/stores/appStore";

/** GET /api/v1/nodes/{node}/drain (api.DrainStatus). */
interface DrainStatus {
  node: string;
  state: "running" | "done" | "failed" | "canceled";
  startedAt: string;
  finishedAt?: string;
  message?: string;
  pods: { namespace: string; name: string; state: "pending" | "evicting" | "blocked" | "evicted" | "failed"; message?: string }[];
}

const POLL_MS = 1500;

/** cluster, or the current one: where a change asked about now runs, though the tab moves on while the dialog is up. */
const askedOn = (cluster?: string) => cluster ?? (useAppStore.getState().currentContext || undefined);
/** The cluster to name in its requests: named, or the one asked on only once the tab has moved off it. */
const sendTo = (named: string | undefined, asked: string | undefined) => named ?? clusterIfMoved(asked);

/**
 * Marks a node unschedulable after asking, as kubectl cordon does; on
 * cluster when it is another than the current one (a list of several).
 */
export async function cordonNode(nodeName: string, queryClient: QueryClient, named?: string): Promise<void> {
  const cluster = askedOn(named);
  const confirmed = await confirm({
    title: t("cluster.cordonNode", { nodeName }),
    description: t("cluster.thisWillMarkThe"),
    confirmLabel: t("cluster.cordon"),
    variant: "warning",
    guard: { clusters: cluster ? [cluster] : undefined },
  });
  if (!confirmed) return;
  try {
    await apiClient.post(`/api/v1/nodes/${P(nodeName)}/cordon`, undefined, { cluster: sendTo(named, cluster) });
    void queryClient.invalidateQueries({ queryKey: ["nodes"] });
    kubeToast.success(t("cluster.cordonedNode", { nodeName }));
  } catch (err) {
    kubeToast.apiError(t("cluster.failedToCordon", { nodeName }), err);
  }
}

/** Lets the scheduler use a node again, on cluster when given. */
export async function uncordonNode(nodeName: string, queryClient: QueryClient, cluster?: string): Promise<void> {
  try {
    await apiClient.post(`/api/v1/nodes/${P(nodeName)}/uncordon`, undefined, { cluster });
    void queryClient.invalidateQueries({ queryKey: ["nodes"] });
    kubeToast.success(t("cluster.uncordonedNode", { nodeName }));
  } catch (err) {
    kubeToast.apiError(t("cluster.failedToUncordon", { nodeName }), err);
  }
}

/**
 * Asks to confirm, drains the node, and shows progress in a toast until the
 * drain finishes. When pods would not be recreated, asks again before forcing.
 * On cluster when it is another than the current one (a list of several).
 */
export async function drainNode(nodeName: string, queryClient: QueryClient, named?: string): Promise<void> {
  const cluster = askedOn(named);
  const confirmed = await confirm({
    title: t("cluster.drainNode", { nodeName }),
    description: t("cluster.thisWillEvictAll"),
    confirmLabel: t("cluster.drainNode2"),
    variant: "warning",
    confirmText: nodeName,
    guard: { destructive: true, clusters: cluster ? [cluster] : undefined },
  });
  if (!confirmed) return;

  const path = `/api/v1/nodes/${P(nodeName)}/drain`;
  const target = sendTo(named, cluster);
  const on = target ? { cluster: target } : undefined;
  try {
    await apiClient.post(path, undefined, on);
  } catch (err) {
    if (!(err instanceof ApiError && err.errorCode === "drain_blocked")) {
      kubeToast.apiError(t("cluster.failedToDrain", { nodeName }), err);
      return;
    }
    const force = await confirm({
      title: t("cluster.drainBlockedTitle", { nodeName }),
      description: t("cluster.drainBlockedBody", { reason: err.serverMessage }),
      confirmLabel: t("cluster.drainAnyway"),
      variant: "danger",
      guard: { clusters: cluster ? [cluster] : undefined },
    });
    if (!force) return;
    try {
      // Each pod keeps its own grace period, as kubectl drain gives it.
      await apiClient.post(path, { ignoreDaemonSets: true, deleteEmptyDirData: true, force: true }, on);
    } catch (err2) {
      kubeToast.apiError(t("cluster.failedToDrain", { nodeName }), err2);
      return;
    }
  }
  void queryClient.invalidateQueries({ queryKey: ["nodes"] });
  await followDrain(nodeName, queryClient, named, cluster);
}

/** Polls the drain, on named or the cluster it was asked on (asked) as sendTo says at each poll. */
async function followDrain(nodeName: string, queryClient: QueryClient, named: string | undefined, asked: string | undefined): Promise<void> {
  const path = `/api/v1/nodes/${P(nodeName)}/drain`;
  const toastId = kubeToast.loading(t("cluster.drainingNodeAsync", { nodeName }));
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    let s: DrainStatus | undefined;
    try {
      const cluster = sendTo(named, asked);
      s = (await apiClient.get<{ data: DrainStatus }>(path, cluster ? { cluster } : undefined))?.data;
    } catch (err) {
      kubeToast.dismiss(toastId);
      kubeToast.apiError(t("cluster.failedToDrain", { nodeName }), err);
      return;
    }
    if (!s) {
      kubeToast.dismiss(toastId);
      return;
    }
    const evicted = s.pods.filter((p) => p.state === "evicted").length;
    const blocked = s.pods.find((p) => p.state === "blocked");
    if (s.state === "running") {
      kubeToast.loading(
        blocked
          ? t("cluster.drainWaitingForBudget", { nodeName, pod: blocked.name, done: evicted, total: s.pods.length })
          : t("cluster.drainProgress", { nodeName, done: evicted, total: s.pods.length }),
        toastId,
      );
      continue;
    }
    kubeToast.dismiss(toastId);
    void queryClient.invalidateQueries({ queryKey: ["nodes"] });
    void queryClient.invalidateQueries({ queryKey: ["pods"] });
    if (s.state === "done") {
      kubeToast.success(t("cluster.drainedNode", { nodeName, count: evicted }));
    } else if (s.state === "canceled") {
      kubeToast.info(t("cluster.drainCanceled", { nodeName, count: evicted }));
    } else {
      const stuck = s.pods.find((p) => p.state !== "evicted");
      kubeToast.error(t("cluster.drainFailed", { nodeName, count: s.pods.length - evicted, pod: stuck?.name ?? "", reason: stuck?.message ?? "" }));
    }
    return;
  }
}
