// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - the demo clusters' events, and how they are named.
 * Nothing here imports the app, so the e2e specs can name an event the
 * demo lists.
 */

/** The API version of each kind the demo's events are about, which a cluster's events name. */
export const EVENT_API_VERSIONS: Record<string, string> = {
  Pod: "v1", Node: "v1", Endpoints: "v1", Deployment: "apps/v1", Job: "batch/v1", Lease: "coordination.k8s.io/v1",
  Certificate: "cert-manager.io/v1", Application: "argoproj.io/v1alpha1",
};

/** Who holds the scheduler's Lease: the node's host name and the process's id, as kube-scheduler names itself. */
export const SCHEDULER_LEADER = "node-1.us-east-1a_5d0f2c3e-8b1a-4f6e-9c7d-2a4b6e8f0c1d";

/** How long ago the scheduler's current leader took its Lease, as its LeaderElection event says. */
export const SCHEDULER_ELECTED_MINUTES = 38;

/**
 * An event about one object; objNamespace is empty for a node. The API
 * server keeps an event for an hour after it last happened (--event-ttl), so
 * each one here last happened within the hour: one that happened once is
 * recent, one that keeps happening has its count and was first seen when it
 * started, after the object it is about was made.
 */
export interface DemoEventSpec {
  type: "Normal" | "Warning";
  reason: string;
  message: string;
  objKind: string;
  objName: string;
  objNamespace: string;
  source: string;
  /** When it first happened, in minutes before the demo's clock started. */
  firstMinutes: number;
  /** When it last happened, when that is later than the first time. */
  lastMinutes?: number;
  count: number;
}

export const EVENT_SPECS: DemoEventSpec[] = [
  // Normal events
  // The api-gateway 2.4.1 rollout 30 minutes ago: its first new pod, and the last step of the rolling update.
  { type: "Normal", reason: "Scheduled", message: "Successfully assigned production/api-gateway-7b9f4c6d8-xq2lm to node-1.us-east-1a", objKind: "Pod", objName: "api-gateway-7b9f4c6d8-xq2lm", objNamespace: "production", source: "default-scheduler", firstMinutes: 30, count: 1 },
  { type: "Normal", reason: "Pulling", message: "Pulling image \"company/api-gateway:2.4.1\"", objKind: "Pod", objName: "api-gateway-7b9f4c6d8-xq2lm", objNamespace: "production", source: "kubelet", firstMinutes: 30, count: 1 },
  { type: "Normal", reason: "Pulled", message: "Successfully pulled image \"company/api-gateway:2.4.1\"", objKind: "Pod", objName: "api-gateway-7b9f4c6d8-xq2lm", objNamespace: "production", source: "kubelet", firstMinutes: 30, count: 1 },
  { type: "Normal", reason: "Created", message: "Created container api-gateway", objKind: "Pod", objName: "api-gateway-7b9f4c6d8-xq2lm", objNamespace: "production", source: "kubelet", firstMinutes: 30, count: 1 },
  { type: "Normal", reason: "Started", message: "Started container api-gateway", objKind: "Pod", objName: "api-gateway-7b9f4c6d8-xq2lm", objNamespace: "production", source: "kubelet", firstMinutes: 30, count: 1 },
  { type: "Normal", reason: "ScalingReplicaSet", message: "Scaled up replica set api-gateway-7b9f4c6d8 from 2 to 3", objKind: "Deployment", objName: "api-gateway", objNamespace: "production", source: "deployment-controller", firstMinutes: 28, count: 1 },
  { type: "Normal", reason: "ScalingReplicaSet", message: "Scaled down replica set api-gateway-5d8c7b9a1 from 1 to 0", objKind: "Deployment", objName: "api-gateway", objNamespace: "production", source: "deployment-controller", firstMinutes: 28, count: 1 },
  { type: "Normal", reason: "NoPods", message: "No matching pods found", objKind: "Endpoints", objName: "notification-svc", objNamespace: "production", source: "endpoint-controller", firstMinutes: 45, lastMinutes: 15, count: 3 },
  // The migration Job that ran before the rollout.
  { type: "Normal", reason: "SuccessfulCreate", message: "Created pod: db-migration-fz7kq-p4s5n", objKind: "Job", objName: "db-migration-fz7kq", objNamespace: "production", source: "job-controller", firstMinutes: 36, count: 1 },
  { type: "Normal", reason: "Completed", message: "Job completed", objKind: "Job", objName: "db-migration-fz7kq", objNamespace: "production", source: "job-controller", firstMinutes: 31, count: 1 },
  // Warning events: notification-svc's pod has crashed since it started 50 minutes ago.
  { type: "Warning", reason: "BackOff", message: "Back-off restarting failed container notification-svc in pod notification-svc-8f7e6d5c4-kl012_production", objKind: "Pod", objName: "notification-svc-8f7e6d5c4-kl012", objNamespace: "production", source: "kubelet", firstMinutes: 49, lastMinutes: 2, count: 14 },
  { type: "Warning", reason: "Unhealthy", message: "Readiness probe failed: HTTP probe failed with statuscode: 503", objKind: "Pod", objName: "notification-svc-8f7e6d5c4-kl012", objNamespace: "production", source: "kubelet", firstMinutes: 49, lastMinutes: 3, count: 28 },
  // ml-pipeline-runner, made 45 minutes ago: no room at first, then an image that isn't there.
  { type: "Warning", reason: "FailedScheduling", message: "0/3 nodes are available: insufficient memory", objKind: "Pod", objName: "ml-pipeline-runner-qr901", objNamespace: "staging", source: "default-scheduler", firstMinutes: 45, count: 1 },
  { type: "Warning", reason: "Failed", message: "Failed to pull image \"company/ml-pipeline:0.9.1\": rpc error: code = NotFound desc = failed to pull and unpack image", objKind: "Pod", objName: "ml-pipeline-runner-qr901", objNamespace: "staging", source: "kubelet", firstMinutes: 44, lastMinutes: 4, count: 6 },
  { type: "Warning", reason: "Failed", message: "Error: ImagePullBackOff", objKind: "Pod", objName: "ml-pipeline-runner-qr901", objNamespace: "staging", source: "kubelet", firstMinutes: 44, lastMinutes: 1, count: 12 },
  // recommendation-engine (java, on node-3) ran out of memory again; its earlier kills' events have expired.
  { type: "Warning", reason: "SystemOOM", message: "System OOM encountered, victim process: java, pid: 12451", objKind: "Node", objName: "node-3.us-east-1c", objNamespace: "", source: "kubelet", firstMinutes: 25, count: 1 },
  { type: "Normal", reason: "LeaderElection", message: `${SCHEDULER_LEADER} became leader`, objKind: "Lease", objName: "kube-scheduler", objNamespace: "kube-system", source: "default-scheduler", firstMinutes: SCHEDULER_ELECTED_MINUTES, count: 1 },
  { type: "Warning", reason: "EvictionThresholdMet", message: "Attempting to reclaim ephemeral-storage", objKind: "Node", objName: "node-2.us-east-1b", objNamespace: "", source: "kubelet", firstMinutes: 50, lastMinutes: 20, count: 2 },
  { type: "Normal", reason: "SandboxChanged", message: "Pod sandbox changed, it will be killed and re-created.", objKind: "Pod", objName: "api-gateway-canary-8c7d6e5f4-mn4q5", objNamespace: "staging", source: "kubelet", firstMinutes: 200, lastMinutes: 35, count: 2 },
  // dev namespace events
  { type: "Normal", reason: "Pulling", message: "Pulling image \"company/search-indexer:0.1.0-alpha\"", objKind: "Pod", objName: "search-indexer-3e4f5a6b7-f7h8z", objNamespace: "dev", source: "kubelet", firstMinutes: 4, count: 1 },
  // cert-manager events: grafana's Certificate, made 5 minutes ago, waits for its first certificate.
  { type: "Normal", reason: "Issuing", message: "Issuing certificate as Secret does not exist", objKind: "Certificate", objName: "grafana", objNamespace: "monitoring", source: "cert-manager-certificates-trigger", firstMinutes: 5, count: 1 },
  // argocd events
  // The api-gateway Application's last sync (gitops.ts).
  { type: "Normal", reason: "OperationCompleted", message: "Sync operation to a3f8b2c41d9e07f6b5a2c8d1e4f7a0b3c6d9e2f5 succeeded", objKind: "Application", objName: "api-gateway", objNamespace: "argocd", source: "argocd-application-controller", firstMinutes: 30, count: 1 },
  { type: "Normal", reason: "ResourceUpdated", message: "Updated Deployment/api-gateway in namespace production", objKind: "Application", objName: "api-gateway", objNamespace: "argocd", source: "argocd-application-controller", firstMinutes: 30, count: 1 },
];

/** FNV-1a, 64 bits, in hex, as the server's computeDeduplicationKey. */
function fnv64a(text: string): string {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(text)) h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
  return h.toString(16).padStart(16, "0");
}

/** The namespace an event is in: its object's, or default for a node's, as the kubelet writes them. */
export const eventNamespace = (spec: DemoEventSpec) => spec.objNamespace || "default";

/** An event's deduplication key, from the event itself (reason, object, message) as the server keys it, so it is the same in every answer. */
export const eventKey = (spec: DemoEventSpec) => fnv64a(`${spec.reason}|${spec.objKind}/${spec.objNamespace}|${spec.objName}|${spec.message}`);

/** An Event object's name, as the API names them: the object's name, a dot and the hash. */
export const eventName = (objectName: string, key: string) => `${objectName}.${key}`;
