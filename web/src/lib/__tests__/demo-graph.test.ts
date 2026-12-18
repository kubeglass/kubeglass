// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { problemChains } from "@/lib/map/chains";
import type { MapGraph } from "@/lib/map/types";

import { getDemoResponse } from "../demo-data";

const has = (g: MapGraph, from: string, to: string, type: string) => g.edges.some((e) => e.from === from && e.to === to && e.type === type);

describe("demo map", () => {
  it("has the broken chain around notification-svc, as the server would draw it", () => {
    const g = getDemoResponse<MapGraph>("/api/v1/graph?namespace=production&groupBy=namespace");
    expect(has(g, "Ingress/production/notifications-ingress", "Service/production/notification-svc", "routes")).toBe(true);
    expect(has(g, "Service/production/notification-svc", "Deployment/production/notification-svc", "selects")).toBe(true);
    expect(has(g, "Deployment/production/notification-svc", "Pod/production/notification-svc-8f7e6d5c4-kl012", "owns")).toBe(true);
    const byId = new Map(g.nodes.map((n) => [n.id, n]));
    expect(byId.get("Service/production/notification-svc")?.problem?.summary.problem).toBe("NoReadyEndpoints");
    expect(byId.get("Deployment/production/notification-svc")?.problem?.summary.problem).toBe("CrashLoop");
    // Config and storage: the api-gateway's env, an Ingress's TLS Secret, a StatefulSet's claim.
    expect(has(g, "Deployment/production/api-gateway", "ConfigMap/production/api-gateway-config", "uses")).toBe(true);
    expect(has(g, "Deployment/production/api-gateway", "Secret/production/api-gateway-db-creds", "uses")).toBe(true);
    expect(byId.get("Secret/production/api-gateway-db-creds")?.missing).toBeUndefined();
    expect(has(g, "Ingress/production/api-gateway-ingress", "Secret/production/api-gateway-tls", "uses")).toBe(true);
    expect(has(g, "StatefulSet/production/postgres-primary", "PersistentVolumeClaim/production/postgres-data", "mounts")).toBe(true);
    // No ReplicaSets: a Deployment stands for them.
    expect(g.nodes.some((n) => n.kind === "ReplicaSet")).toBe(false);
    expect(g.groups.map((gr) => gr.id)).toEqual(["production"]);
  });

  it("groups by application with the Applications page's keys, and keeps only the chains when asked", () => {
    const byApp = getDemoResponse<MapGraph>("/api/v1/graph?groupBy=app");
    expect(byApp.nodes.find((n) => n.id === "Service/production/notification-svc")?.box).toBe("production/notification-svc@argocd");
    const only = getDemoResponse<MapGraph>("/api/v1/graph?groupBy=namespace&problemsOnly=true");
    const chains = problemChains(getDemoResponse<MapGraph>("/api/v1/graph?groupBy=namespace"));
    expect(only.nodes.map((n) => n.id).sort()).toEqual([...chains.nodes].sort());
    expect(only.nodes.some((n) => n.id === "Ingress/production/notifications-ingress")).toBe(true);
    expect(only.nodes.some((n) => n.id === "Deployment/production/api-gateway")).toBe(false);
  });

  it("groups pods by node", () => {
    const g = getDemoResponse<MapGraph>("/api/v1/graph?groupBy=node");
    expect(g.groups.every((gr) => gr.kind === "node")).toBe(true);
    const pod = g.nodes.find((n) => n.kind === "Pod" && n.name.startsWith("notification-svc"));
    expect(pod?.box).toBe(pod?.detail);
  });
});
