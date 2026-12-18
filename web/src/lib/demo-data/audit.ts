// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - Audit log events, shaped like audit.StoredEvent: the embedded
 * Event fields keep their Go names, Duration is a time.Duration in
 * nanoseconds, Result is success / failure / denied, and the ring buffer
 * returns events oldest first with rising sequence numbers. One log holds
 * every cluster's changes, and those to KubeGlass itself, on none; the
 * filters work as GET /api/v1/audit/events applies them.
 */
import type { AuditEvent } from "@/hooks/observability/useAuditLog";

import { ago, uid } from "./helpers";

const CTX = "shopkube-prod-us-east-1";
const EU = "shopkube-prod-eu-west-1";
const STAGING = "shopkube-staging-us-east-1";
const MS = 1_000_000;

interface DemoAuditEvent {
  minutesAgo: number;
  user: string;
  groups?: string[];
  /** The identity the change was made as, with Act As. */
  actAs?: { user: string; groups?: string[] };
  /** The cluster, CTX when unset; "" for a change to KubeGlass itself. */
  context?: string;
  action: string;
  resource: string;
  apiGroup?: string;
  name?: string;
  namespace?: string;
  result?: "success" | "failure" | "denied" | "accepted" | "unknown";
  error?: string;
  details?: Record<string, string>;
  ms: number;
}

/**
 * The log, oldest first. Each change agrees with what it changed: a pod is
 * no older than the rollout or restart that made it, and a deleted pod
 * isn't one still running.
 */
const EVENTS: DemoAuditEvent[] = [
  // The rollout the user-service pods came from.
  { minutesAgo: 10080, user: "ci-bot", action: "update", resource: "deployments", apiGroup: "apps", name: "user-service", namespace: "production", details: { image: "company/user-service:1.8.0" }, ms: 95 },
  { minutesAgo: 4320, user: "admin@shopkube.io", groups: ["platform-admins"], action: "delete", resource: "namespaces", name: "load-test", ms: 3200 },
  { minutesAgo: 2880, user: "admin@shopkube.io", groups: ["platform-admins"], action: "scale", resource: "deployments", apiGroup: "apps", name: "api-gateway", namespace: "production", details: { replicas: "3" }, ms: 64 },
  { minutesAgo: 360, user: "readonly@shopkube.io", groups: ["viewers"], action: "create", resource: "deployments", apiGroup: "apps", name: "test-deploy", namespace: "production", result: "denied", error: "Forbidden", ms: 8 },
  // A pod of the first revision, before the restart replaced them all.
  { minutesAgo: 240, user: "dev@shopkube.io", groups: ["developers"], action: "delete", resource: "pods", name: "notification-svc-4c7b6a8f0-w8x2m", namespace: "production", ms: 55 },
  { minutesAgo: 240, user: "dev@shopkube.io", groups: ["developers"], action: "restart", resource: "deployments", apiGroup: "apps", name: "recommendation-engine", namespace: "dev", ms: 37 },
  { minutesAgo: 200, user: "dev@shopkube.io", groups: ["developers"], context: STAGING, action: "delete", resource: "pods", name: "ml-pipeline-runner-qr901", namespace: "staging", ms: 48 },
  { minutesAgo: 180, user: "dev@shopkube.io", groups: ["developers"], action: "restart", resource: "deployments", apiGroup: "apps", name: "notification-svc", namespace: "production", ms: 41 },
  { minutesAgo: 120, user: "admin@shopkube.io", groups: ["platform-admins"], action: "cordon", resource: "nodes", name: "node-2.us-east-1b", ms: 28 },
  { minutesAgo: 115, user: "admin@shopkube.io", groups: ["platform-admins"], action: "uncordon", resource: "nodes", name: "node-2.us-east-1b", ms: 26 },
  { minutesAgo: 90, user: "admin@shopkube.io", groups: ["platform-admins"], actAs: { user: "dev@shopkube.io", groups: ["developers"] }, action: "scale", resource: "deployments", apiGroup: "apps", name: "order-processor", namespace: "production", details: { replicas: "1" }, ms: 58 },
  { minutesAgo: 75, user: "admin@shopkube.io", groups: ["platform-admins"], context: "", action: "update", resource: "settings", ms: 12 },
  { minutesAgo: 60, user: "dev@shopkube.io", groups: ["developers"], action: "create", resource: "pods", name: "debug-pod-manual", namespace: "default", ms: 45 },
  { minutesAgo: 60, user: "admin@shopkube.io", groups: ["platform-admins"], action: "patch", resource: "configmaps", name: "api-gateway-config", namespace: "production", details: { field: "data.RATE_LIMIT" }, ms: 32 },
  // Argo CD syncing the SMTP_HOST change, which started the crash loop.
  { minutesAgo: 52, user: "system:serviceaccount:argocd:argocd-application-controller", action: "update", resource: "deployments", apiGroup: "apps", name: "notification-svc", namespace: "production", ms: 85 },
  { minutesAgo: 45, user: "admin@shopkube.io", groups: ["platform-admins"], context: EU, action: "restart", resource: "deployments", apiGroup: "apps", name: "api-gateway", namespace: "production", ms: 39 },
  { minutesAgo: 30, user: "ci-bot", action: "update", resource: "deployments", apiGroup: "apps", name: "api-gateway", namespace: "production", details: { image: "company/api-gateway:2.4.1" }, ms: 120 },
  { minutesAgo: 12, user: "dev@shopkube.io", groups: ["developers"], action: "exec", resource: "pods", name: "postgres-primary-0", namespace: "production", result: "failure", error: "Internal Server Error", ms: 1840 },
];

type DemoStoredEvent = AuditEvent & { UserID: string; Name: string; Namespace: string; Context: string };

function demoAuditLog(): DemoStoredEvent[] {
  return EVENTS.map((e, i) => ({
    seq: i + 1,
    timestamp: ago(e.minutesAgo),
    RequestID: uid(),
    UserID: e.user,
    ...(e.groups ? { UserGroups: e.groups } : {}),
    ...(e.actAs ? { ActAsUser: e.actAs.user, ...(e.actAs.groups ? { ActAsGroups: e.actAs.groups } : {}) } : {}),
    Action: e.action,
    Resource: e.resource,
    APIGroup: e.apiGroup ?? "",
    Name: e.name ?? "",
    Namespace: e.namespace ?? "",
    Context: e.context ?? CTX,
    Result: e.result ?? "success",
    ...(e.error ? { ErrorMessage: e.error } : {}),
    ...(e.details ? { Details: e.details } : {}),
    Duration: e.ms * MS,
  }));
}

/** Comma-separated values, as action, result and context take them. */
function valuesOf(v: string | null): Set<string> | undefined {
  const set = new Set((v ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  return set.size ? set : undefined;
}

/** When the demo's log started, as the server says when its log did. */
const DEMO_LOG_START = "2026-10-01T08:00:00Z";

/**
 * GET /api/v1/audit/events with query, as audit_handlers.go answers it:
 * every filter looks through the whole log, then the answer holds the
 * newest limit (100 by default, at most 500) and counts all that match.
 */
export function demoAuditEventsFor(query: string): { events: DemoStoredEvent[]; total: number; logStart: string } {
  const params = new URLSearchParams(query);
  let events = demoAuditLog();
  const after = Number(params.get("after") ?? "");
  if (after > 0) events = events.filter((e) => e.seq > after);
  const before = Number(params.get("before") ?? "");
  if (before > 0) events = events.filter((e) => e.seq < before);
  const actions = valuesOf(params.get("action"));
  if (actions) events = events.filter((e) => actions.has(e.Action));
  const results = valuesOf(params.get("result"));
  if (results) events = events.filter((e) => results.has(e.Result));
  // A cluster's changes keep those to KubeGlass itself, which are on none.
  const contexts = valuesOf(params.get("context"));
  if (contexts) events = events.filter((e) => !e.Context || contexts.has(e.Context));
  const words = (params.get("q") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length) {
    events = events.filter((e) => {
      const text = [e.UserID, e.ActAsUser ?? "", e.Action, e.Resource, e.Name, e.Namespace, e.Context].join(" ").toLowerCase();
      return words.every((w) => text.includes(w));
    });
  }
  const user = params.get("user")?.toLowerCase();
  if (user) events = events.filter((e) => e.UserID.toLowerCase().includes(user));
  const resource = params.get("resource")?.toLowerCase();
  if (resource) events = events.filter((e) => e.Resource.toLowerCase().includes(resource));
  const asked = Number(params.get("limit") ?? "");
  const limit = Math.min(asked > 0 ? asked : 100, 500);
  return { events: events.slice(-limit), total: events.length, logStart: DEMO_LOG_START };
}

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/audit/events", () => demoAuditEventsFor("")],
];
