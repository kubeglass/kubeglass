// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import type { Summary } from "@/kinds/types";

import type { EdgeType, MapEdge, MapGraph, MapNode } from "../types";

const KINDS: Record<string, [string, string]> = {
  Ingress: ["networking.k8s.io/v1", "ingresses"], Service: ["v1", "services"], Deployment: ["apps/v1", "deployments"],
  StatefulSet: ["apps/v1", "statefulsets"], CronJob: ["batch/v1", "cronjobs"], Job: ["batch/v1", "jobs"], Pod: ["v1", "pods"],
  ConfigMap: ["v1", "configmaps"], Secret: ["v1", "secrets"], PersistentVolumeClaim: ["v1", "persistentvolumeclaims"],
};

export function node(id: string, extra: Partial<MapNode> = {}): MapNode {
  const [kind = "", namespace = "", name = ""] = id.split("/");
  const [apiVersion, resource] = KINDS[kind] ?? ["v1", kind.toLowerCase()];
  return { id, apiVersion, resource, kind, namespace, name, summary: { tone: "neutral", state: "" }, box: namespace, ...extra };
}

export const problem = (code: string, tone: Summary["tone"] = "error", count = 1) => ({
  problem: { summary: { tone, state: code, problem: code }, count },
});

export const edge = (from: string, to: string, type: EdgeType): MapEdge => ({ from, to, type });

/**
 * shop: a healthy web app behind an Ingress, a crash-looping notify app
 * behind another, a Service that selects nothing, a StatefulSet with a
 * claim. pay: one healthy Deployment.
 */
export function shopGraph(): MapGraph {
  const ok: Partial<MapNode> = { summary: { tone: "ok", state: "Running", ready: "1/1" } };
  const nodes = [
    node("Ingress/shop/web", { detail: "shop.example.com" }),
    node("Ingress/shop/notify"),
    node("Service/shop/web"),
    node("Service/shop/notification-svc", problem("NoReadyEndpoints")),
    node("Service/shop/orphan", problem("NoMatchingPods", "warn")),
    node("Deployment/shop/web", { summary: { tone: "ok", state: "Available", ready: "2/2" } }),
    node("Deployment/shop/notify", problem("CrashLoop")),
    node("Pod/shop/web-a", ok),
    node("Pod/shop/web-b", ok),
    node("Pod/shop/notify-x", { summary: { tone: "error", state: "CrashLoopBackOff" }, ...problem("CrashLoop") }),
    node("ConfigMap/shop/app-config"),
    node("Secret/shop/db-creds"),
    node("StatefulSet/shop/db", ok),
    node("Pod/shop/db-0", ok),
    node("PersistentVolumeClaim/shop/data-db-0"),
    node("Deployment/pay/pay", ok),
    node("Pod/pay/pay-a", ok),
  ];
  const edges = [
    edge("Ingress/shop/web", "Service/shop/web", "routes"),
    edge("Service/shop/web", "Deployment/shop/web", "selects"),
    edge("Deployment/shop/web", "Pod/shop/web-a", "owns"),
    edge("Deployment/shop/web", "Pod/shop/web-b", "owns"),
    edge("Deployment/shop/web", "ConfigMap/shop/app-config", "mounts"),
    edge("Deployment/shop/web", "Secret/shop/db-creds", "uses"),
    edge("Ingress/shop/notify", "Service/shop/notification-svc", "routes"),
    edge("Service/shop/notification-svc", "Deployment/shop/notify", "selects"),
    edge("Deployment/shop/notify", "Pod/shop/notify-x", "owns"),
    edge("Deployment/shop/notify", "ConfigMap/shop/app-config", "mounts"),
    edge("StatefulSet/shop/db", "Pod/shop/db-0", "owns"),
    edge("StatefulSet/shop/db", "PersistentVolumeClaim/shop/data-db-0", "mounts"),
    edge("Deployment/pay/pay", "Pod/pay/pay-a", "owns"),
  ];
  return {
    nodes, edges, groupBy: "namespace", truncated: false, total: nodes.length, unavailable: [],
    groups: [{ id: "pay", kind: "namespace", label: "pay", namespace: "pay" }, { id: "shop", kind: "namespace", label: "shop", namespace: "shop" }],
  };
}
