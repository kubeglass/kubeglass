// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - realistic mock Kubernetes resources.
 *
 * When the backend API is unreachable (e.g. no cluster configured, running
 * in a static preview, or network failure), the frontend falls back to this
 * module so the UI remains fully interactive. All resources are synthetic
 * but mirror real-world shapes to exercise every table, detail view, and
 * status badge.
 */

 
import { load } from "js-yaml";

import type { ChangeEntry } from "@/hooks/observability/useChanges";
import type { Summary } from "@/kinds/types";
import { ApiError } from "@/lib/api";
import { type PodLike, podStatus } from "@/lib/pod-status";
import { parseSelectorString, requirementsMatch } from "@/lib/selector";
import type { SearchResponseItem } from "@/types/search";

import {
  allDomainNamespacedRoutes,
  allDomainRoutes,
} from "./demo-data/all-routes";
import { demoApply } from "./demo-data/apply";
import { demoAuditEventsFor } from "./demo-data/audit";
import { demoCertificatesFor } from "./demo-data/certificates";
import { demoClusterSettings } from "./demo-data/cluster-settings";
import { asDemoContext, DEMO_PRIMARY, DEMO_UNREACHABLE, demoClusterDown, demoContext, demoHasContext, demoRemoveContext, switchDemoContext } from "./demo-data/connect";
import { demoCrdVersions } from "./demo-data/crds";
import { DEMO_CRONJOBS, type DemoCronJobName, demoCronJobName, demoCronLastRun, demoCronPreviousRun } from "./demo-data/cron";
import { demoCrossCluster } from "./demo-data/cross-cluster";
import { CRD_GROUPS, demoCustomList, demoCustomObject, isDemoCustomKind } from "./demo-data/custom-resources";
import { demoAddDebugContainer, withDemoDebugContainers } from "./demo-data/debug";
import { demoDrift } from "./demo-data/drift";
import { type DemoEventSpec, EVENT_API_VERSIONS, EVENT_SPECS, eventKey, eventNamespace, SCHEDULER_ELECTED_MINUTES, SCHEDULER_LEADER } from "./demo-data/events";
import { demoExtensions } from "./demo-data/extensions";
import { ARGO_FIRST_SYNC_MINUTES } from "./demo-data/gitops";
import { demoGraph } from "./demo-data/graph";
import {
  demoChartLatest, demoChartReadme, demoChartValues, demoChartVersions, demoHelmCharts, demoHelmOperation,
  demoHelmReposWithChart, demoRenderedChart,
} from "./demo-data/helm-catalog";
import {
  ago,
  DEMO_EPOCH,
  DEMO_KUBERNETES_VERSION,
  DEMO_NODE_ALLOCATABLE,
  DEMO_NODE_USAGE,
  demoPodResources,
  demoPodRuns,
  demoPodUsage,
  demoQuantity,
} from "./demo-data/helpers";
import { demoImagesFor } from "./demo-data/images";
import { DEMO_TYPES, type DemoChangeFinder, demoProblems, demoSummary, eventObjects, objectsResponse } from "./demo-data/objects";
import { demoPodFileContent, demoPodFiles, uploadDemoPodFile } from "./demo-data/pod-files";
import { type DemoContainer, type DemoPodSpec, POD_SPECS } from "./demo-data/pods";
import { demoPolicyViolationsFor } from "./demo-data/policy";
import { demoCreatedNamespaces, demoNamespaceCreatedAt, demoProjectApply, demoProjectLabels } from "./demo-data/projects";
import { DEMO_IDENTITY, demoAccessMatrix, demoClusterRoleBindings, demoClusterRoles, demoRBACBindings, demoRBACRoles, demoRoleBindings, demoRoles, demoWhoCan, demoWhoCanGroup, demoWhoCanServed, demoWhoCanServedAs } from "./demo-data/rbac";
import { demoRightsizing, type DemoWorkload } from "./demo-data/rightsizing";
import { demoHPAs, demoLimitRanges, demoNetworkPolicies, demoPDBs, demoResourceQuotas, demoVPAs } from "./demo-data/security";
import { demoPodMetrics } from "./demo-data/top-resources";
import { demoUsageHistory } from "./demo-data/usage-history";
import { demoVulnerabilitiesFor } from "./demo-data/vulnerabilities";
import { objectSearchTerms } from "./object-search";
import { podOwner } from "./problems";

// Helpers

/** Minimal shape of the options bag forwarded from api.request(). */
interface DemoRequestOptions {
  method?: string;
  body?: unknown;
}

let _uidCounter = 0;
/** Generate a unique UID string for demo resources. */
function uid(): string {
  _uidCounter += 1;
  const hex = (n: number) =>
    Math.floor(n).toString(16).padStart(8, "0");
  return `${hex(_uidCounter)}-abcd-4def-8abc-${hex(Date.now() % 1e12)}`;
}

/** Wrap data in the standard API envelope shape. */
function demoSetting(
  key: string,
  label: string,
  description: string,
  category: string,
  type: "string" | "bool" | "number",
  value: string | number | boolean,
  defaultValue: string | number | boolean,
  requiresRestart = false,
) {
  return {
    key, label, description, category, type, value,
    default: defaultValue,
    source: value === defaultValue ? "default" : "override",
    editable: true,
    requires_restart: requiresRestart,
  };
}

function envelope<T>(data: T) {
  return { data, meta: {} };
}

// getDemoResponse caches GET responses by path so that repeated poll
// cycles return the same object references. React Query's structural
// sharing detects identical references -> zero GC pressure, zero re-renders.
const _demoCache = new Map<string, unknown>();

/** Clear all cached demo responses. Called on demo-mode exit to prevent stale data. */
export function clearDemoCache(): void {
  _demoCache.clear();
}

/** An upload in demo mode (lib/pod-upload): the file shows in the listing from then on. */
export async function demoUploadPodFile(...args: Parameters<typeof uploadDemoPodFile>): Promise<void> {
  await uploadDemoPodFile(...args);
  _demoCache.clear();
}

/**
 * The demo clusters share one set of objects; what is broken in them
 * differs, so each looks as the cluster list says it is. The first has
 * every problem, staging those in its own staging namespace, the rest none.
 */
function troubled(namespace: string): boolean {
  const cluster = demoContext();
  return cluster === DEMO_PRIMARY || (cluster === "shopkube-staging-us-east-1" && namespace === "staging");
}

/** fn's answer for the current demo cluster, made once per cluster. */
function perCluster<T>(fn: () => T): () => T {
  const made = new Map<string, T>();
  return () => {
    const cluster = demoContext();
    if (!made.has(cluster)) made.set(cluster, fn());
    return made.get(cluster)!;
  };
}

const podSpecs = perCluster(() => POD_SPECS.map((p): DemoPodSpec => {
  if (p.ready || p.phase === "Succeeded" || troubled(p.namespace)) return p;
  const { waitingReason: _waiting, ...rest } = p;
  return { ...rest, phase: "Running", ready: true, restartCount: 0 };
}));

/**
 * Scale multiplier for demo data - set `VITE_DEMO_SCALE=10` to simulate 10× cluster size.
 * Controls pods, events, and deployments. Default: 1 (no scaling).
 */
const DEMO_SCALE = Math.max(1, Math.floor(Number(import.meta.env.VITE_DEMO_SCALE) || 1));

/** Replicate K8s-shaped items to simulate larger clusters. Each replica gets a unique name suffix and uid. */
function scaleItems<T extends { metadata?: { name?: string; uid?: string } }>(items: T[], scale: number): T[] {
  if (scale <= 1) return items;
  const result = [...items];
  for (let i = 1; i < scale; i++) {
    for (const item of items) {
      result.push({
        ...item,
        metadata: { ...item.metadata, name: `${item.metadata?.name ?? "r"}-s${i}`, uid: uid() },
      });
    }
  }
  return result;
}

// Namespaces

const NAMESPACES = [
  "default",
  "kube-system",
  "kube-public",
  "monitoring",
  "production",
  "staging",
  "dev",
  "ingress-nginx",
  "cert-manager",
  "argocd",
  "kyverno",
];

const DAY = 1440;

/**
 * How long ago each demo namespace was made, in minutes: the cluster's own
 * with the cluster 180 days ago, the rest when their team or add-on moved
 * in. Each is older than everything in it.
 */
const NAMESPACE_MINUTES: Record<string, number> = {
  default: 180 * DAY, "kube-system": 180 * DAY, "kube-public": 180 * DAY,
  production: 120 * DAY, staging: 120 * DAY, dev: 45 * DAY,
  "cert-manager": 150 * DAY, monitoring: 90 * DAY, argocd: 90 * DAY, "ingress-nginx": 70 * DAY, kyverno: 45 * DAY,
};

/** When an add-on's chart made its objects: ten minutes after its namespace. */
const installed = (namespace: string) => NAMESPACE_MINUTES[namespace]! - 10;

function demoNamespaces() {
  return [...NAMESPACES, ...demoCreatedNamespaces()].map((ns) => ({
    metadata: {
      name: ns,
      uid: uid(),
      creationTimestamp: demoNamespaceCreatedAt(ns) ?? ago(NAMESPACE_MINUTES[ns] ?? 0),
      labels: { "kubernetes.io/metadata.name": ns, ...demoProjectLabels(ns) },
    },
    status: { phase: "Active" as const },
  }));
}

// Nodes

/** When the nodes joined: the on-demand ones 60 days ago, the spot one 30 days ago, each before the pods on it. */
const NODE_MINUTES = { "node-1.us-east-1a": 86430, "node-2.us-east-1b": 86430, "node-3.us-east-1c": 43230 } as const;

function demoNodes() {
  return [
    {
      metadata: {
        name: "node-1.us-east-1a",
        uid: uid(),
        creationTimestamp: ago(NODE_MINUTES["node-1.us-east-1a"]),
        labels: {
          "kubernetes.io/hostname": "node-1.us-east-1a",
          "topology.kubernetes.io/region": "us-east-1",
          "topology.kubernetes.io/zone": "us-east-1a",
          "eks.amazonaws.com/nodegroup": "general",
          "eks.amazonaws.com/capacityType": "ON_DEMAND",
          "node.kubernetes.io/instance-type": "m5.xlarge",
          "kubernetes.io/os": "linux",
          "kubernetes.io/arch": "amd64",
        },
      },
      status: {
        conditions: [
          { type: "Ready", status: "True", reason: "KubeletReady" },
          { type: "MemoryPressure", status: "False", reason: "KubeletHasSufficientMemory" },
          { type: "DiskPressure", status: "False", reason: "KubeletHasNoDiskPressure" },
          { type: "PIDPressure", status: "False", reason: "KubeletHasSufficientPID" },
        ],
        capacity: { cpu: "4", memory: "16401920Ki", pods: "110" },
        allocatable: { cpu: "3920m", memory: "15924736Ki", pods: "110" },
        nodeInfo: {
          kubeletVersion: DEMO_KUBERNETES_VERSION,
          osImage: "Ubuntu 24.04.2 LTS",
          containerRuntimeVersion: "containerd://2.0.1",
          kernelVersion: "6.8.0-1021-aws",
          kubeProxyVersion: DEMO_KUBERNETES_VERSION,
          operatingSystem: "linux",
          architecture: "amd64",
        },
        addresses: [
          { type: "InternalIP", address: "10.0.1.10" },
          { type: "Hostname", address: "node-1.us-east-1a" },
        ],
      },
      spec: { providerID: "aws:///us-east-1a/i-0a1b2c3d4e5f60001" },
    },
    {
      metadata: {
        name: "node-2.us-east-1b",
        uid: uid(),
        creationTimestamp: ago(NODE_MINUTES["node-2.us-east-1b"]),
        labels: {
          "kubernetes.io/hostname": "node-2.us-east-1b",
          "topology.kubernetes.io/region": "us-east-1",
          "topology.kubernetes.io/zone": "us-east-1b",
          "eks.amazonaws.com/nodegroup": "general",
          "eks.amazonaws.com/capacityType": "ON_DEMAND",
          "node.kubernetes.io/instance-type": "m5.xlarge",
          "kubernetes.io/os": "linux",
          "kubernetes.io/arch": "amd64",
        },
      },
      status: {
        conditions: [
          { type: "Ready", status: "True", reason: "KubeletReady" },
          { type: "MemoryPressure", status: "False", reason: "KubeletHasSufficientMemory" },
          { type: "DiskPressure", status: "False", reason: "KubeletHasNoDiskPressure" },
          { type: "PIDPressure", status: "False", reason: "KubeletHasSufficientPID" },
        ],
        capacity: { cpu: "4", memory: "16401920Ki", pods: "110" },
        allocatable: { cpu: "3920m", memory: "15924736Ki", pods: "110" },
        nodeInfo: {
          kubeletVersion: DEMO_KUBERNETES_VERSION,
          osImage: "Ubuntu 24.04.2 LTS",
          containerRuntimeVersion: "containerd://2.0.1",
          kernelVersion: "6.8.0-1021-aws",
          kubeProxyVersion: DEMO_KUBERNETES_VERSION,
          operatingSystem: "linux",
          architecture: "amd64",
        },
        addresses: [
          { type: "InternalIP", address: "10.0.2.10" },
          { type: "Hostname", address: "node-2.us-east-1b" },
        ],
      },
      spec: { providerID: "aws:///us-east-1b/i-0a1b2c3d4e5f60002" },
    },
    {
      metadata: {
        name: "node-3.us-east-1c",
        uid: uid(),
        creationTimestamp: ago(NODE_MINUTES["node-3.us-east-1c"]),
        labels: {
          "kubernetes.io/hostname": "node-3.us-east-1c",
          "topology.kubernetes.io/region": "us-east-1",
          "topology.kubernetes.io/zone": "us-east-1c",
          "eks.amazonaws.com/nodegroup": "general",
          "eks.amazonaws.com/capacityType": "SPOT",
          "node.kubernetes.io/instance-type": "m5.2xlarge",
          "kubernetes.io/os": "linux",
          "kubernetes.io/arch": "amd64",
        },
      },
      status: {
        conditions: [
          { type: "Ready", status: "True", reason: "KubeletReady" },
          { type: "MemoryPressure", status: "False", reason: "KubeletHasSufficientMemory" },
          { type: "DiskPressure", status: "False", reason: "KubeletHasNoDiskPressure" },
          { type: "PIDPressure", status: "False", reason: "KubeletHasSufficientPID" },
        ],
        capacity: { cpu: "8", memory: "32803840Ki", pods: "110" },
        allocatable: { cpu: "7900m", memory: "32234496Ki", pods: "110" },
        nodeInfo: {
          kubeletVersion: DEMO_KUBERNETES_VERSION,
          osImage: "Ubuntu 24.04.2 LTS",
          containerRuntimeVersion: "containerd://2.0.1",
          kernelVersion: "6.8.0-1021-aws",
          kubeProxyVersion: DEMO_KUBERNETES_VERSION,
          operatingSystem: "linux",
          architecture: "amd64",
        },
        addresses: [
          { type: "InternalIP", address: "10.0.3.10" },
          { type: "Hostname", address: "node-3.us-east-1c" },
        ],
      },
      spec: { providerID: "aws:///us-east-1c/i-0a1b2c3d4e5f60003" },
    },
  ];
}

// Pods

/** Stable pod IP from the pod name, so the pod list and Endpoints agree. */
function podIP(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 33 + name.charCodeAt(i)) >>> 0;
  return `10.244.${h % 3}.${(h >>> 8) % 253 + 2}`;
}

/** What the kubelet says about a waiting container, as `kubectl describe` shows it. */
function waitingMessage(spec: DemoPodSpec, containerName: string | undefined): string | undefined {
  switch (spec.waitingReason) {
    case "CrashLoopBackOff":
      return `back-off 5m0s restarting failed container=${containerName} pod=${spec.name}_${spec.namespace}`;
    case "ImagePullBackOff":
    case "ErrImagePull":
      return `Back-off pulling image "${spec.image}"`;
    default:
      return undefined;
  }
}

/** The Deployment's ReplicaSet that owns a demo pod, from its name (web-6c9f7d8b5-xq2lm). */
function podReplicaSet(spec: DemoPodSpec): { name: string; hash: string; deployment: DemoDeploymentSpec } | undefined {
  const dep = deploymentSpecs().find((d) => d.namespace === spec.namespace && spec.name.startsWith(`${d.name}-`) && spec.name.split("-").length === d.name.split("-").length + 2);
  if (!dep) return undefined;
  const name = spec.name.slice(0, spec.name.lastIndexOf("-"));
  return { name, hash: name.slice(dep.name.length + 1), deployment: dep };
}

/**
 * The StatefulSet (name-0) or DaemonSet (name-b4s5d) that owns a demo pod
 * no Deployment does.
 */
function podSetOwner(spec: DemoPodSpec): { kind: "StatefulSet" | "DaemonSet"; name: string; claim?: string } | undefined {
  const base = spec.name.slice(0, spec.name.lastIndexOf("-"));
  const sts = /-\d+$/.test(spec.name) ? STATEFULSET_SPECS.find((s) => s.namespace === spec.namespace && s.name === base) : undefined;
  if (sts) return { kind: "StatefulSet", name: base, claim: sts.claim };
  if (DAEMONSET_SPECS.some((d) => d.namespace === spec.namespace && d.name === base)) return { kind: "DaemonSet", name: base };
  return undefined;
}

/**
 * The workload a demo pod belongs to, as the server's podWorkload names it:
 * a ReplicaSet's pods are their Deployment's.
 */
function demoPodOwner(namespace: string, name: string): DemoWorkload | undefined {
  const spec = POD_SPECS.find((p) => p.namespace === namespace && p.name === name);
  if (!spec) return undefined;
  const rs = podReplicaSet(spec);
  if (rs) return { apiVersion: "apps/v1", kind: "Deployment", name: rs.deployment.name };
  const set = podSetOwner(spec);
  if (set) return { apiVersion: "apps/v1", kind: set.kind, name: set.name };
  const job = DEMO_JOB_SPECS.find((j) => j.namespace === namespace && name.startsWith(`${j.name}-`));
  return job && { apiVersion: "batch/v1", kind: "Job", name: job.name };
}

/** What an injected sidecar or an init container asks for: a little, with limits. */
const SIDECAR_RESOURCES = { requests: { cpu: "50m", memory: "64Mi" }, limits: { cpu: "500m", memory: "256Mi" } };
/** What a sidecar uses of its pod's usage. */
const SIDECAR_USAGE = { cpuCores: 0.003, memoryBytes: 18 * 1024 * 1024 };

/** Build a demo pod resource from a spec. */
function buildPod(spec: DemoPodSpec) {
  const owner = podReplicaSet(spec);
  const setOwner = owner ? undefined : podSetOwner(spec);
  const jobOwner = owner || setOwner ? undefined : DEMO_JOB_SPECS.find((j) => j.namespace === spec.namespace && spec.name.startsWith(`${j.name}-`));
  const containerName = (spec.image.split("/").pop() ?? "").split(":")[0];
  // What the workload's template gives its pods: the environment it reads and the claim it mounts.
  const envFrom = owner?.deployment.envFrom;
  const claim = setOwner?.claim;
  const ready = spec.ready;
  const state: Record<string, unknown> = {};
  if (spec.phase === "Running" && ready) {
    state.running = { startedAt: ago(spec.ageMinutes) };
  } else if (spec.waitingReason) {
    state.waiting = { reason: spec.waitingReason, message: waitingMessage(spec, containerName) };
  } else if (spec.phase === "Succeeded") {
    state.terminated = { reason: "Completed", exitCode: 0, finishedAt: ago(spec.ageMinutes - 5) };
  } else if (spec.phase === "Pending") {
    state.waiting = { reason: spec.waitingReason || "ContainerCreating" };
  }
  // Sidecars run and are ready; native ones are init containers that keep running, after the others.
  const regularSidecars = (spec.sidecars ?? []).filter((c) => !c.native);
  const nativeSidecars = (spec.sidecars ?? []).filter((c) => c.native);
  const initSpecs = [
    ...(spec.initContainers ?? []).map((c) => ({ name: c.name, image: c.image, resources: SIDECAR_RESOURCES })),
    ...nativeSidecars.map((c) => ({ name: c.name, image: c.image, restartPolicy: "Always", resources: SIDECAR_RESOURCES })),
  ];
  const running = (c: DemoContainer) => ({ name: c.name, ready: true, restartCount: 0, image: c.image, started: true, state: { running: { startedAt: ago(spec.ageMinutes) } } });

  return {
    metadata: {
      name: spec.name,
      namespace: spec.namespace,
      uid: uid(),
      creationTimestamp: ago(spec.ageMinutes),
      labels: owner ? { ...spec.labels, "pod-template-hash": owner.hash } : (spec.labels ?? {}),
      ...(owner && { ownerReferences: [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: owner.name, uid: uid(), controller: true }] }),
      ...(setOwner && { ownerReferences: [{ apiVersion: "apps/v1", kind: setOwner.kind, name: setOwner.name, uid: uid(), controller: true }] }),
      ...(jobOwner && { ownerReferences: [{ apiVersion: "batch/v1", kind: "Job", name: jobOwner.name, uid: uid(), controller: true }] }),
    },
    spec: {
      // Both Pending demo pods are scheduled (ImagePullBackOff, ContainerCreating).
      nodeName: spec.node,
      containers: [
        {
          name: containerName,
          image: spec.image,
          ports: spec.ports,
          resources: {
            requests: demoQuantity(demoPodResources(spec.name).request),
            limits: demoQuantity(demoPodResources(spec.name).limit),
          },
          ...(spec.privileged && { securityContext: { privileged: true } }),
          ...(envFrom && {
            envFrom: [
              ...(envFrom.configMap ? [{ configMapRef: { name: envFrom.configMap } }] : []),
              ...(envFrom.secret ? [{ secretRef: { name: envFrom.secret } }] : []),
            ],
          }),
          ...(claim && { volumeMounts: [{ name: "data", mountPath: "/data" }] }),
        },
        ...regularSidecars.map((c) => ({ name: c.name, image: c.image, resources: SIDECAR_RESOURCES })),
      ],
      ...(initSpecs.length > 0 && { initContainers: initSpecs }),
      ...(claim && { volumes: [{ name: "data", persistentVolumeClaim: { claimName: claim } }] }),
      restartPolicy: spec.phase === "Succeeded" ? "Never" : "Always",
      serviceAccountName: "default",
    },
    status: {
      phase: spec.phase,
      conditions: [
        { type: "Ready", status: ready ? "True" : "False", lastTransitionTime: ago(spec.ageMinutes) },
        { type: "PodScheduled", status: "True", lastTransitionTime: ago(spec.ageMinutes) },
      ],
      containerStatuses: [
        {
          name: containerName,
          ready,
          restartCount: spec.restartCount,
          image: spec.image,
          state,
          // A crash-looping container ran and exited, so its last run has logs.
          ...(spec.waitingReason === "CrashLoopBackOff" && { lastState: { terminated: { reason: "Error", exitCode: 1, finishedAt: ago(2) } } }),
        },
        ...regularSidecars.map((c) => running(c)),
      ],
      ...(initSpecs.length > 0 && {
        initContainerStatuses: [
          ...(spec.initContainers ?? []).map((c) => ({
            name: c.name, ready: false, restartCount: 0, image: c.image,
            state: { terminated: { reason: "Completed", exitCode: 0, startedAt: ago(spec.ageMinutes), finishedAt: ago(spec.ageMinutes) } },
          })),
          ...nativeSidecars.map((c) => running(c)),
        ],
      }),
      podIP: podIP(spec.name),
      hostIP: spec.node.includes("node-1") ? "10.0.1.10" : spec.node.includes("node-2") ? "10.0.2.10" : "10.0.3.10",
      // Requests below limits, as every demo container has.
      qosClass: "Burstable",
      startTime: ago(spec.ageMinutes),
    },
  };
}

function demoPods(namespace?: string) {
  const specs = namespace ? podSpecs().filter((s) => s.namespace === namespace) : podSpecs();
  return scaleItems(specs.map(buildPod), DEMO_SCALE);
}

// Deployments

interface DemoDeploymentSpec {
  name: string;
  namespace: string;
  replicas: number;
  readyReplicas: number;
  ageMinutes: number;
  labels: Record<string, string>;
  /** Labels and annotations on the Deployment only (Helm, Argo CD), not on its pods. */
  meta?: { labels?: Record<string, string>; annotations?: Record<string, string> };
  /** A ConfigMap and Secret its containers read their environment from. */
  envFrom?: { configMap?: string; secret?: string };
}

/** What Helm puts on the objects of a release. */
const helmMeta = (release: string, chart: string, version: string) => ({
  labels: { "app.kubernetes.io/managed-by": "Helm", "app.kubernetes.io/instance": release, "app.kubernetes.io/version": version, "helm.sh/chart": chart },
  annotations: { "meta.helm.sh/release-name": release },
});
/** The label Argo CD tracks its applications' objects by (application.instanceLabelKey in argocd-cm). */
const argoMeta = (app: string) => ({ labels: { "argocd.argoproj.io/instance": app } });

// Argo CD's made when the shop's apps first synced (gitops.ts); the others when someone deployed them.
const DEPLOYMENT_SPECS: DemoDeploymentSpec[] = [
  { name: "api-gateway", namespace: "production", replicas: 3, readyReplicas: 3, ageMinutes: ARGO_FIRST_SYNC_MINUTES, labels: { app: "api-gateway" }, meta: argoMeta("api-gateway"), envFrom: { configMap: "api-gateway-config", secret: "api-gateway-db-creds" } },
  { name: "user-service", namespace: "production", replicas: 2, readyReplicas: 2, ageMinutes: ARGO_FIRST_SYNC_MINUTES, labels: { app: "user-service" }, meta: argoMeta("user-service") },
  { name: "order-processor", namespace: "production", replicas: 1, readyReplicas: 1, ageMinutes: ARGO_FIRST_SYNC_MINUTES, labels: { app: "order-processor" }, meta: argoMeta("order-processor") },
  { name: "payment-service", namespace: "production", replicas: 1, readyReplicas: 1, ageMinutes: ARGO_FIRST_SYNC_MINUTES, labels: { app: "payment-service" }, meta: argoMeta("payment-service") },
  { name: "notification-svc", namespace: "production", replicas: 1, readyReplicas: 0, ageMinutes: ARGO_FIRST_SYNC_MINUTES, labels: { app: "notification-svc" }, meta: argoMeta("notification-svc") },
  { name: "api-gateway-canary", namespace: "staging", replicas: 1, readyReplicas: 1, ageMinutes: 360, labels: { app: "api-gateway" } },
  { name: "frontend-preview", namespace: "staging", replicas: 1, readyReplicas: 1, ageMinutes: 120, labels: { app: "frontend" } },
  { name: "coredns", namespace: "kube-system", replicas: 2, readyReplicas: 2, ageMinutes: installed("kube-system"), labels: { "k8s-app": "kube-dns" } },
  { name: "metrics-server", namespace: "kube-system", replicas: 1, readyReplicas: 1, ageMinutes: 90 * DAY - 10, labels: { "k8s-app": "metrics-server" }, meta: helmMeta("metrics-server", "metrics-server-3.12.2", "0.7.2") },
  // The prometheus release's (kube-prometheus-stack, whose Grafana is a subchart): Helm marks what it makes.
  { name: "grafana", namespace: "monitoring", replicas: 1, readyReplicas: 1, ageMinutes: 14400, labels: { app: "grafana" }, meta: helmMeta("prometheus", "kube-prometheus-stack-67.8.0", "v3.2.1") },
  { name: "ingress-nginx-controller", namespace: "ingress-nginx", replicas: 1, readyReplicas: 1, ageMinutes: installed("ingress-nginx"), labels: { "app.kubernetes.io/name": "ingress-nginx" }, meta: helmMeta("ingress-nginx", "ingress-nginx-4.12.0", "1.12.0") },
  // dev namespace
  { name: "catalog-service", namespace: "dev", replicas: 1, readyReplicas: 1, ageMinutes: 180, labels: { app: "catalog-service" } },
  { name: "recommendation-engine", namespace: "dev", replicas: 1, readyReplicas: 1, ageMinutes: 360, labels: { app: "recommendation-engine" } },
  { name: "search-indexer", namespace: "dev", replicas: 1, readyReplicas: 0, ageMinutes: 5, labels: { app: "search-indexer" } },
  // cert-manager
  { name: "cert-manager", namespace: "cert-manager", replicas: 1, readyReplicas: 1, ageMinutes: installed("cert-manager"), labels: { app: "cert-manager" }, meta: helmMeta("cert-manager", "cert-manager-v1.16.3", "v1.16.3") },
  { name: "cert-manager-webhook", namespace: "cert-manager", replicas: 1, readyReplicas: 1, ageMinutes: installed("cert-manager"), labels: { app: "cert-manager" }, meta: helmMeta("cert-manager", "cert-manager-v1.16.3", "v1.16.3") },
  { name: "cert-manager-cainjector", namespace: "cert-manager", replicas: 1, readyReplicas: 1, ageMinutes: installed("cert-manager"), labels: { app: "cert-manager" }, meta: helmMeta("cert-manager", "cert-manager-v1.16.3", "v1.16.3") },
  // argocd
  { name: "argocd-server", namespace: "argocd", replicas: 1, readyReplicas: 1, ageMinutes: installed("argocd"), labels: { "app.kubernetes.io/name": "argocd-server" }, meta: helmMeta("argocd", "argo-cd-7.8.4", "v2.14.2") },
  { name: "argocd-repo-server", namespace: "argocd", replicas: 1, readyReplicas: 1, ageMinutes: installed("argocd"), labels: { "app.kubernetes.io/name": "argocd-repo-server" }, meta: helmMeta("argocd", "argo-cd-7.8.4", "v2.14.2") },
  // kyverno
  { name: "kyverno-admission-controller", namespace: "kyverno", replicas: 1, readyReplicas: 1, ageMinutes: installed("kyverno"), labels: { "app.kubernetes.io/name": "kyverno", "app.kubernetes.io/component": "admission-controller" }, meta: helmMeta("kyverno", "kyverno-3.3.4", "v1.13.2") },
  { name: "kyverno-background-controller", namespace: "kyverno", replicas: 1, readyReplicas: 1, ageMinutes: installed("kyverno"), labels: { "app.kubernetes.io/name": "kyverno", "app.kubernetes.io/component": "background-controller" }, meta: helmMeta("kyverno", "kyverno-3.3.4", "v1.13.2") },
  // production extras
  { name: "inventory-service", namespace: "production", replicas: 1, readyReplicas: 1, ageMinutes: 20160, labels: { app: "inventory-service" } },
  { name: "email-worker", namespace: "production", replicas: 1, readyReplicas: 1, ageMinutes: 40320, labels: { app: "email-worker" } },
  { name: "search-api", namespace: "production", replicas: 1, readyReplicas: 1, ageMinutes: 10080, labels: { app: "search-api" } },
];

const deploymentSpecs = perCluster(() => DEPLOYMENT_SPECS.map((d) => (troubled(d.namespace) ? d : { ...d, readyReplicas: d.replicas })));

/**
 * ReplicaSet name for a demo Deployment: the pod-template hash comes from the
 * Deployment's pods in POD_SPECS (api-gateway-7b9f4c6d8-xq2lm -> api-gateway-7b9f4c6d8).
 */
function replicaSetName(dep: DemoDeploymentSpec): string {
  const depth = dep.name.split("-").length + 2;
  const pod = podSpecs().find((p) => p.namespace === dep.namespace && p.name.startsWith(`${dep.name}-`) && p.name.split("-").length === depth);
  return pod ? pod.name.slice(0, pod.name.lastIndexOf("-")) : `${dep.name}-6c9f7d8b5`;
}

/** The image a demo Deployment runs: its pods' image. */
function deploymentImage(dep: DemoDeploymentSpec): string {
  return podSpecs().find((p) => p.namespace === dep.namespace && p.name.startsWith(`${dep.name}-`))?.image ?? `company/${dep.name}:1.4.2`;
}

/**
 * The image one release earlier, for older revisions: "app:1.4.2" ->
 * "app:1.4.1", "app:2.4.0" -> "app:2.3.0", "app:3.0.0-beta.2" ->
 * "app:3.0.0-beta.1".
 */
function earlierImage(image: string): string {
  const at = image.lastIndexOf(":");
  if (at < 0 || image.slice(at).includes("/")) return `${image}:previous`;
  const repo = image.slice(0, at);
  const tag = image.slice(at + 1);
  const trailing = /^(.*?)(\d+)$/.exec(tag);
  if (trailing && Number(trailing[2]) > 0) return `${repo}:${trailing[1]}${Number(trailing[2]) - 1}`;
  const core = /^(v?)(\d+)\.(\d+)/.exec(tag);
  if (core && Number(core[3]) > 0) return `${repo}:${core[1]}${core[2]}.${Number(core[3]) - 1}.0`;
  if (core && Number(core[2]) > 0) return `${repo}:${core[1]}${Number(core[2]) - 1}.0.0`;
  return `${repo}:previous`;
}

/** Revisions each demo Deployment has; the newest is the current one. */
const DEMO_REVISIONS = 3;

/**
 * The rollouts the demo's recorded changes made (demoChanges), by
 * namespace/name, newest first: when, and the image before ("same" when it
 * kept its image, as an environment change or a restart does); and how many
 * revisions the Deployment has when not DEMO_REVISIONS.
 */
const RECORDED_ROLLOUTS: Record<string, { rollouts: { minutes: number; before?: string }[]; revisions?: number }> = {
  "production/api-gateway": { rollouts: [{ minutes: 30 }] },
  // Argo CD's SMTP_HOST change, and the restart from KubeGlass before it.
  "production/notification-svc": { rollouts: [{ minutes: 52, before: "same" }, { minutes: 180, before: "same" }] },
  "monitoring/grafana": { rollouts: [{ minutes: 190, before: "grafana/grafana:12.3.0" }] },
  "dev/recommendation-engine": { rollouts: [{ minutes: 240, before: "same" }], revisions: 2 },
};

/** When a Deployment's current ReplicaSet was made: at its recorded rollout, or when its oldest pod was. */
function currentRolloutMinutes(d: DemoDeploymentSpec): number {
  const recorded = RECORDED_ROLLOUTS[`${d.namespace}/${d.name}`]?.rollouts[0];
  if (recorded) return recorded.minutes;
  const prefix = `${replicaSetName(d)}-`;
  const pods = podSpecs().filter((p) => p.namespace === d.namespace && p.name.startsWith(prefix));
  return pods.length > 0 ? Math.min(d.ageMinutes, Math.max(...pods.map((p) => p.ageMinutes))) : d.ageMinutes;
}

interface DemoRevision {
  revision: number;
  /** When it rolled out; the first one with the Deployment. */
  minutes: number;
  image: string;
  replicaSet: string;
  /** The recorded change behind it, when KubeGlass saw it happen. */
  recorded: boolean;
}

/**
 * A demo Deployment's revisions, newest first. The Revisions card
 * (demoReplicaSets) and the change history (demoChanges) both read them,
 * so they agree on when each rolled out and what it ran.
 */
function demoRevisions(d: DemoDeploymentSpec): DemoRevision[] {
  const rollouts = RECORDED_ROLLOUTS[`${d.namespace}/${d.name}`];
  const current = currentRolloutMinutes(d);
  // One that has run its first template all along has one revision.
  const n = current >= d.ageMinutes ? 1 : rollouts?.revisions ?? DEMO_REVISIONS;
  const out: DemoRevision[] = [];
  for (let i = 0; i < n; i++) {
    const revision = n - i;
    const recorded = revision > 1 ? rollouts?.rollouts[i] : undefined;
    // Between the current rollout and the Deployment's creation, unless recorded.
    const minutes = revision === 1 ? d.ageMinutes : recorded?.minutes ?? Math.round(current + ((d.ageMinutes - current) * i) / (n - 1));
    const newer = out[i - 1]?.image;
    const before = rollouts?.rollouts[i - 1]?.before;
    const image = !newer ? deploymentImage(d) : before ? (before === "same" ? newer : before) : earlierImage(newer);
    const replicaSet = i === 0 ? replicaSetName(d) : `${d.name}-${["5d8c7b9a1", "4c7b6a8f0", "3b6a597e9"][i - 1] ?? `${i}a`}`;
    out.push({ revision, minutes, image, replicaSet, recorded: !!recorded });
  }
  return out;
}

/**
 * How long ago a demo Deployment's Available condition turned: when it was
 * made, or, short of replicas, when the newest pod of its current
 * ReplicaSet started and didn't become ready. A server dates the
 * Deployment's state by it (deploymentAt in internal/status).
 */
function availableSinceMinutes(spec: DemoDeploymentSpec): number {
  if (spec.readyReplicas === spec.replicas) return spec.ageMinutes;
  const prefix = `${replicaSetName(spec)}-`;
  const pods = podSpecs().filter((p) => p.namespace === spec.namespace && p.name.startsWith(prefix));
  return pods.length > 0 ? Math.min(...pods.map((p) => p.ageMinutes)) : currentRolloutMinutes(spec);
}

/** Build a demo deployment resource from a spec. */
function buildDeployment(spec: DemoDeploymentSpec) {
  const healthy = spec.readyReplicas === spec.replicas;
  const available = ago(availableSinceMinutes(spec));
  const rolledOut = ago(currentRolloutMinutes(spec));
  return {
    metadata: {
      name: spec.name,
      namespace: spec.namespace,
      uid: uid(),
      creationTimestamp: ago(spec.ageMinutes),
      labels: { ...spec.labels, ...spec.meta?.labels },
      annotations: { "deployment.kubernetes.io/revision": String(demoRevisions(spec)[0]?.revision ?? 1), ...spec.meta?.annotations },
    },
    spec: {
      replicas: spec.replicas,
      selector: { matchLabels: spec.labels },
      strategy: { type: "RollingUpdate" as const, rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } },
      template: {
        metadata: { labels: spec.labels },
        spec: {
          containers: [{
            name: spec.name,
            image: deploymentImage(spec),
            ...(spec.envFrom && {
              envFrom: [
                ...(spec.envFrom.configMap ? [{ configMapRef: { name: spec.envFrom.configMap } }] : []),
                ...(spec.envFrom.secret ? [{ secretRef: { name: spec.envFrom.secret } }] : []),
              ],
            }),
          }],
        },
      },
    },
    status: {
      replicas: spec.replicas,
      readyReplicas: spec.readyReplicas,
      updatedReplicas: spec.replicas,
      availableReplicas: spec.readyReplicas,
      conditions: [
        { type: "Available", status: healthy ? "True" : "False", reason: healthy ? "MinimumReplicasAvailable" : "MinimumReplicasUnavailable", message: healthy ? "Deployment has minimum availability." : "Deployment does not have minimum availability.", lastUpdateTime: available, lastTransitionTime: available },
        { type: "Progressing", status: "True", reason: "NewReplicaSetAvailable", message: `ReplicaSet "${replicaSetName(spec)}" has successfully progressed.`, lastUpdateTime: rolledOut, lastTransitionTime: ago(spec.ageMinutes) },
      ],
    },
  };
}

function demoDeployments(namespace?: string) {
  const specs = namespace ? deploymentSpecs().filter((s) => s.namespace === namespace) : deploymentSpecs();
  return scaleItems(specs.map(buildDeployment), DEMO_SCALE);
}

// Services

interface DemoServiceSpec {
  name: string;
  namespace: string;
  type: "ClusterIP" | "NodePort" | "LoadBalancer";
  port: number;
  targetPort: number;
  nodePort?: number;
  labels: Record<string, string>;
  selector: Record<string, string>;
}

const SERVICE_SPECS: DemoServiceSpec[] = [
  { name: "api-gateway", namespace: "production", type: "LoadBalancer", port: 80, targetPort: 8080, labels: { app: "api-gateway" }, selector: { app: "api-gateway" } },
  { name: "user-service", namespace: "production", type: "ClusterIP", port: 3000, targetPort: 3000, labels: { app: "user-service" }, selector: { app: "user-service" } },
  { name: "order-processor", namespace: "production", type: "ClusterIP", port: 8081, targetPort: 8081, labels: { app: "order-processor" }, selector: { app: "order-processor" } },
  { name: "payment-service", namespace: "production", type: "ClusterIP", port: 9090, targetPort: 9090, labels: { app: "payment-service" }, selector: { app: "payment-service" } },
  { name: "notification-svc", namespace: "production", type: "ClusterIP", port: 8082, targetPort: 8082, labels: { app: "notification-svc" }, selector: { app: "notification-svc" } },
  { name: "postgres", namespace: "production", type: "ClusterIP", port: 5432, targetPort: 5432, labels: { app: "postgres" }, selector: { app: "postgres" } },
  { name: "redis", namespace: "production", type: "ClusterIP", port: 6379, targetPort: 6379, labels: { app: "redis" }, selector: { app: "redis" } },
  { name: "kube-dns", namespace: "kube-system", type: "ClusterIP", port: 53, targetPort: 53, labels: { "k8s-app": "kube-dns" }, selector: { "k8s-app": "kube-dns" } },
  { name: "prometheus", namespace: "monitoring", type: "ClusterIP", port: 9090, targetPort: 9090, labels: { app: "prometheus" }, selector: { app: "prometheus" } },
  { name: "grafana", namespace: "monitoring", type: "NodePort", port: 3000, targetPort: 3000, nodePort: 30300, labels: { app: "grafana" }, selector: { app: "grafana" } },
  { name: "alertmanager", namespace: "monitoring", type: "ClusterIP", port: 9093, targetPort: 9093, labels: { app: "alertmanager" }, selector: { app: "alertmanager" } },
  { name: "ingress-nginx-controller", namespace: "ingress-nginx", type: "LoadBalancer", port: 443, targetPort: 443, labels: { "app.kubernetes.io/name": "ingress-nginx" }, selector: { "app.kubernetes.io/name": "ingress-nginx" } },
  // staging
  { name: "api-gateway-canary", namespace: "staging", type: "ClusterIP", port: 8080, targetPort: 8080, labels: { app: "api-gateway" }, selector: { app: "api-gateway" } },
  { name: "frontend-preview", namespace: "staging", type: "ClusterIP", port: 3000, targetPort: 3000, labels: { app: "frontend" }, selector: { app: "frontend" } },
  // dev
  { name: "catalog-service", namespace: "dev", type: "ClusterIP", port: 8080, targetPort: 8080, labels: { app: "catalog-service" }, selector: { app: "catalog-service" } },
  { name: "recommendation-engine", namespace: "dev", type: "ClusterIP", port: 8085, targetPort: 8085, labels: { app: "recommendation-engine" }, selector: { app: "recommendation-engine" } },
  // cert-manager
  { name: "cert-manager", namespace: "cert-manager", type: "ClusterIP", port: 9402, targetPort: 9402, labels: { app: "cert-manager" }, selector: { app: "cert-manager" } },
  { name: "cert-manager-webhook", namespace: "cert-manager", type: "ClusterIP", port: 443, targetPort: 10250, labels: { app: "cert-manager" }, selector: { "app.kubernetes.io/component": "webhook" } },
  // argocd
  { name: "argocd-server", namespace: "argocd", type: "ClusterIP", port: 443, targetPort: 8443, labels: { "app.kubernetes.io/name": "argocd-server" }, selector: { "app.kubernetes.io/name": "argocd-server" } },
  { name: "argocd-repo-server", namespace: "argocd", type: "ClusterIP", port: 8081, targetPort: 8081, labels: { "app.kubernetes.io/name": "argocd-repo-server" }, selector: { "app.kubernetes.io/name": "argocd-repo-server" } },
  // production extras
  { name: "inventory-service", namespace: "production", type: "ClusterIP", port: 8083, targetPort: 8083, labels: { app: "inventory-service" }, selector: { app: "inventory-service" } },
  { name: "search-api", namespace: "production", type: "ClusterIP", port: 8084, targetPort: 8084, labels: { app: "search-api" }, selector: { app: "search-api" } },
];

let _clusterIPCounter = 10;
function buildService(spec: DemoServiceSpec) {
  _clusterIPCounter += 1;
  return {
    metadata: {
      name: spec.name,
      namespace: spec.namespace,
      uid: uid(),
      creationTimestamp: ago(43200),
      labels: spec.labels,
    },
    spec: {
      type: spec.type,
      clusterIP: `10.96.${Math.floor(_clusterIPCounter / 256)}.${_clusterIPCounter % 256}`,
      ports: [
        {
          name: "http",
          port: spec.port,
          targetPort: spec.targetPort,
          protocol: "TCP" as const,
          ...(spec.nodePort ? { nodePort: spec.nodePort } : {}),
        },
      ],
      selector: spec.selector,
    },
    status: spec.type === "LoadBalancer"
      ? { loadBalancer: { ingress: [{ hostname: `${spec.name}.us-east-1.elb.amazonaws.com` }] } }
      : {},
  };
}

function demoServices(namespace?: string) {
  const specs = namespace ? SERVICE_SPECS.filter((s) => s.namespace === namespace) : SERVICE_SPECS;
  return specs.map(buildService);
}

// Events

const eventSpecs = perCluster(() => EVENT_SPECS.filter((e) => e.type === "Normal" || troubled(e.objNamespace)));

/** An event shaped like GET /api/v1/events (api.DedupedEvent). */
function buildEvent(spec: DemoEventSpec) {
  return {
    deduplicationKey: eventKey(spec),
    type: spec.type,
    severity: spec.type === "Normal" ? "normal" : /BackOff|OOM|Failed|Unhealthy|Evict/.test(spec.reason) ? "error" : "warning",
    reason: spec.reason,
    message: spec.message,
    namespace: eventNamespace(spec),
    involvedObject: {
      apiVersion: EVENT_API_VERSIONS[spec.objKind],
      kind: spec.objKind,
      name: spec.objName,
      namespace: spec.objNamespace || undefined,
      uid: uid(),
    },
    firstSeen: ago(spec.firstMinutes),
    lastSeen: ago(spec.lastMinutes ?? spec.firstMinutes),
    count: spec.count,
    source: spec.source,
  };
}

/** Kinds whose events include those of what they own, and the kinds they own. */
const OWNED_KINDS: Record<string, string[]> = {
  Deployment: ["ReplicaSet", "Pod"], ReplicaSet: ["Pod"], StatefulSet: ["Pod"], DaemonSet: ["Pod"], Job: ["Pod"], CronJob: ["Job", "Pod"],
};

/**
 * Demo events, newest first, filtered like the API's query parameters. With
 * includeOwned, what an object owns is guessed from names (web-7b9f4c6d8-xq2lm
 * belongs to web), as the demo has no owner references to follow.
 */
function demoEvents(namespace?: string, filters?: { involvedName?: string; involvedKind?: string; includeOwned?: boolean }) {
  const owned = filters?.includeOwned && filters.involvedKind ? OWNED_KINDS[filters.involvedKind] ?? [] : [];
  const about = (s: DemoEventSpec) =>
    ((!filters?.involvedName || s.objName === filters.involvedName) && (!filters?.involvedKind || s.objKind === filters.involvedKind)) ||
    (owned.includes(s.objKind) && !!filters?.involvedName && s.objName.startsWith(`${filters.involvedName}-`));
  const specs = eventSpecs().filter((s) => (!namespace || eventNamespace(s) === namespace) && about(s));
  return specs.map(buildEvent).sort((x, y) => y.lastSeen.localeCompare(x.lastSeen));
}

// Leases

/**
 * The control plane's leader-election Leases. Their holders renew them
 * every 2 seconds, so each read has one renewed moments ago (getDemoResponse
 * doesn't keep them); a kept one would look expired 15 seconds on.
 */
function demoLeases(namespace?: string) {
  if (namespace && namespace !== "kube-system") return [];
  const renewed = new Date(Date.now() - 1500).toISOString();
  const lease = (name: string, holder: string, transitions: number, acquired: number) => ({
    metadata: { name, namespace: "kube-system", uid: `demo-lease-${name}`, creationTimestamp: ago(installed("kube-system")) },
    spec: { holderIdentity: holder, leaseDurationSeconds: 15, acquireTime: ago(acquired), renewTime: renewed, leaseTransitions: transitions },
  });
  return [
    lease("kube-controller-manager", "node-1.us-east-1a_9e3b7a1c-4d2f-4c8b-a6e0-7f1d3b5c9a2e", 2, 86400),
    // Its leader changed when its LeaderElection event says.
    lease("kube-scheduler", SCHEDULER_LEADER, 2, SCHEDULER_ELECTED_MINUTES),
  ];
}

// ConfigMaps

function demoConfigMaps(namespace?: string) {
  const all = [
    { name: "api-gateway-config", namespace: "production", data: { "config.yaml": "server:\n  port: 8080\n  timeout: 30s", "routes.yaml": "routes:\n  - path: /api/users\n    service: user-service", REDIS_URL: "redis://redis-svc:6379", LOG_LEVEL: "debug", RATE_LIMIT: "200" } },
    { name: "user-service-config", namespace: "production", data: { "application.properties": "spring.datasource.url=jdbc:postgresql://postgres:5432/users\nspring.redis.host=redis" } },
    { name: "coredns", namespace: "kube-system", data: { Corefile: ".:53 {\n    errors\n    health\n    kubernetes cluster.local in-addr.arpa ip6.arpa {\n      pods insecure\n      fallthrough in-addr.arpa ip6.arpa\n    }\n    forward . /etc/resolv.conf\n    cache 30\n    loop\n    reload\n    loadbalance\n}" } },
    { name: "prometheus-config", namespace: "monitoring", data: { "prometheus.yml": "global:\n  scrape_interval: 15s\nscrape_configs:\n  - job_name: 'kubernetes-pods'\n    kubernetes_sd_configs:\n      - role: pod" } },
    { name: "grafana-dashboards", namespace: "monitoring", data: { "k8s-cluster.json": "{}", "k8s-pods.json": "{}" } },
    { name: "staging-env", namespace: "staging", data: { API_URL: "https://api.staging.example.com", LOG_LEVEL: "debug", FEATURE_FLAGS: "canary-v2,new-checkout" } },
    // dev
    { name: "catalog-service-config", namespace: "dev", data: { "config.yaml": "server:\n  port: 8080\n  log_level: debug\n  hot_reload: true", "features.yaml": "features:\n  new_search: true\n  recommendations: experimental" } },
    { name: "dev-env", namespace: "dev", data: { API_URL: "https://api.dev.example.com", LOG_LEVEL: "trace", FEATURE_FLAGS: "all", DEBUG_MODE: "true" } },
    // argocd
    { name: "argocd-cm", namespace: "argocd", data: { "url": "https://argocd.example.com", "application.instanceLabelKey": "argocd.argoproj.io/instance", "admin.enabled": "true", "statusbadge.enabled": "true" } },
    { name: "argocd-rbac-cm", namespace: "argocd", data: { "policy.default": "role:readonly", "policy.csv": "p, role:admin, applications, *, */*, allow\np, role:admin, clusters, get, *, allow" } },
    { name: "argocd-ssh-known-hosts-cm", namespace: "argocd", data: { "ssh_known_hosts": "github.com ecdsa-sha2-nistp256 AAAA...\ngitlab.com ecdsa-sha2-nistp256 AAAA..." } },
  ];
  const filtered = namespace ? all.filter((c) => c.namespace === namespace) : all;
  return filtered.map((c) => ({
    metadata: {
      name: c.name,
      namespace: c.namespace,
      uid: uid(),
      creationTimestamp: ago(20160),
      labels: {},
    },
    data: c.data,
  }));
}

// Secrets

function demoSecrets(namespace?: string) {
  const all = [
    { name: "postgres-credentials", namespace: "production", type: "Opaque", keys: ["username", "password"] },
    { name: "redis-password", namespace: "production", type: "Opaque", keys: ["password"] },
    { name: "api-gateway-tls", namespace: "production", type: "kubernetes.io/tls", keys: ["tls.crt", "tls.key"] },
    { name: "api-gateway-db-creds", namespace: "production", type: "Opaque", keys: ["DATABASE_URL", "password"] },
    { name: "docker-registry", namespace: "production", type: "kubernetes.io/dockerconfigjson", keys: [".dockerconfigjson"] },
    { name: "default-token-abc12", namespace: "default", type: "kubernetes.io/service-account-token", keys: ["token", "ca.crt", "namespace"] },
    { name: "grafana-admin", namespace: "monitoring", type: "Opaque", keys: ["admin-user", "admin-password"] },
    { name: "staging-secrets", namespace: "staging", type: "Opaque", keys: ["DB_PASSWORD", "API_KEY", "JWT_SECRET"] },
    { name: "staging-ingress-tls", namespace: "staging", type: "kubernetes.io/tls", keys: ["tls.crt", "tls.key"] },
    { name: "old-staging-cert", namespace: "staging", type: "kubernetes.io/tls", keys: ["tls.crt", "tls.key"] },
    { name: "legacy-partner-tls", namespace: "default", type: "kubernetes.io/tls", keys: ["tls.crt", "tls.key"] },
    // dev
    { name: "dev-db-credentials", namespace: "dev", type: "Opaque", keys: ["username", "password", "connection-string"] },
    { name: "dev-api-keys", namespace: "dev", type: "Opaque", keys: ["OPENAI_API_KEY", "STRIPE_TEST_KEY"] },
    // cert-manager
    { name: "cert-manager-ca-key-pair", namespace: "cert-manager", type: "kubernetes.io/tls", keys: ["tls.crt", "tls.key", "ca.crt"] },
    { name: "letsencrypt-prod-account-key", namespace: "cert-manager", type: "Opaque", keys: ["tls.key"] },
    { name: "cert-manager-webhook-ca", namespace: "cert-manager", type: "Opaque", keys: ["ca.crt", "tls.crt", "tls.key"] },
    // argocd
    { name: "argocd-secret", namespace: "argocd", type: "Opaque", keys: ["admin.password", "admin.passwordMtime", "server.secretkey"] },
    { name: "argocd-github-repo-creds", namespace: "argocd", type: "Opaque", keys: ["url", "password", "username"] },
    { name: "argocd-redis-password", namespace: "argocd", type: "Opaque", keys: ["auth"] },
  ];
  const filtered = namespace ? all.filter((s) => s.namespace === namespace) : all;
  return filtered.map((s) => ({
    metadata: {
      name: s.name,
      namespace: s.namespace,
      uid: uid(),
      creationTimestamp: ago(30240),
      labels: {},
    },
    type: s.type,
    dataKeys: s.keys,
    data: Object.fromEntries(s.keys.map((k) => [k, "REDACTED"])),
  }));
}

// Ingresses

function demoIngresses(namespace?: string) {
  const all = [
    {
      name: "api-gateway-ingress",
      namespace: "production",
      host: "api.example.com",
      paths: [{ path: "/", backend: { service: "api-gateway", port: 80 } }],
      tls: true,
      secretName: "api-gateway-tls",
    },
    {
      name: "notifications-ingress",
      namespace: "production",
      host: "notify.example.com",
      paths: [{ path: "/", backend: { service: "notification-svc", port: 8082 } }],
      tls: false,
    },
    {
      name: "grafana-ingress",
      namespace: "monitoring",
      host: "grafana.internal.example.com",
      paths: [{ path: "/", backend: { service: "grafana", port: 3000 } }],
      tls: false,
    },
    {
      name: "staging-ingress",
      namespace: "staging",
      host: "staging.example.com",
      paths: [
        { path: "/api", backend: { service: "api-gateway-canary", port: 8080 } },
        { path: "/", backend: { service: "frontend-preview", port: 3000 } },
      ],
      tls: true,
    },
  ];
  const filtered = namespace ? all.filter((i) => i.namespace === namespace) : all;
  return filtered.map((i) => ({
    metadata: {
      name: i.name,
      namespace: i.namespace,
      uid: uid(),
      creationTimestamp: ago(20160),
      labels: {},
      annotations: {
        "kubernetes.io/ingress.class": "nginx",
        ...(i.tls ? { "cert-manager.io/cluster-issuer": "letsencrypt-prod" } : {}),
      },
    },
    spec: {
      ingressClassName: "nginx",
      rules: [
        {
          host: i.host,
          http: {
            paths: i.paths.map((p) => ({
              path: p.path,
              pathType: "Prefix",
              backend: {
                service: { name: p.backend.service, port: { number: p.backend.port } },
              },
            })),
          },
        },
      ],
      ...(i.tls
        ? { tls: [{ hosts: [i.host], secretName: i.secretName ?? `${i.name}-tls` }] }
        : {}),
    },
    status: {
      loadBalancer: {
        ingress: [{ hostname: "a1234.us-east-1.elb.amazonaws.com" }],
      },
    },
  }));
}

// Endpoints

function demoEndpoints(namespace?: string) {
  const svcs = demoServices(namespace);
  return svcs.map((svc) => {
    const selected = podSpecs().filter((p) => p.namespace === svc.metadata.namespace && p.phase === "Running" &&
      Object.entries(svc.spec.selector).every(([k, v]) => p.labels?.[k] === v));
    const toAddr = (p: DemoPodSpec) => ({ ip: podIP(p.name), nodeName: p.node, targetRef: { kind: "Pod", name: p.name, namespace: p.namespace } });
    const ready = selected.filter((p) => p.ready).map(toAddr);
    const notReady = selected.filter((p) => !p.ready).map(toAddr);
    return {
    metadata: {
      name: svc.metadata.name,
      namespace: svc.metadata.namespace,
      uid: uid(),
      creationTimestamp: svc.metadata.creationTimestamp,
    },
    subsets: ready.length || notReady.length ? [
      {
        ...(ready.length ? { addresses: ready } : {}),
        ...(notReady.length ? { notReadyAddresses: notReady } : {}),
        ports: svc.spec.ports?.map((p) => ({ name: p.name, port: p.targetPort, protocol: p.protocol })),
      },
    ] : [],
    };
  });
}

const GI = 1024 * 1024 * 1024;

/**
 * kubelet_volume_stats_used_bytes for a demo claim, or undefined for any
 * other query. prometheus-data is 87% full, as the demo's
 * KubePersistentVolumeFillingUp alert says.
 */
function demoVolumeUsed(query: string) {
  const m = /^kubelet_volume_stats_used_bytes\{namespace="([^"]+)",persistentvolumeclaim="([^"]+)"\}$/.exec(query);
  if (!m) return undefined;
  const used: Record<string, number> = { "production/postgres-data": 21.4 * GI, "production/redis-data": 1.2 * GI, "monitoring/prometheus-data": 87 * GI, "monitoring/grafana-storage": 0.8 * GI };
  const value = used[`${m[1]}/${m[2]}`];
  return {
    resultType: "vector" as const,
    instant: value === undefined ? [] : [{ labels: { namespace: m[1]!, persistentvolumeclaim: m[2]! }, value: Math.round(value), time: new Date().toISOString() }],
    stats: { executionTimeMs: 4, source: "prometheus" },
  };
}

/** A stable suffix for a generated name, as the controllers add one ("-x7k2p"). */
function nameSuffix(name: string): string {
  let h = 7;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return h.toString(36).slice(-5).padStart(5, "x");
}

/**
 * The EndpointSlices the endpointslice controller keeps for the demo
 * Services: one per Service with a selector, holding the running pods it
 * selects, as demoEndpoints does for the older Endpoints. The Services
 * list counts endpoints from these.
 */
function demoEndpointSlices(namespace?: string) {
  return demoServices(namespace).filter((svc) => Object.keys(svc.spec.selector ?? {}).length > 0).map((svc) => {
    const selected = podSpecs().filter((p) => p.namespace === svc.metadata.namespace && p.phase === "Running" &&
      Object.entries(svc.spec.selector).every(([k, v]) => p.labels?.[k] === v));
    return {
      metadata: {
        name: `${svc.metadata.name}-${nameSuffix(svc.metadata.name)}`,
        namespace: svc.metadata.namespace,
        uid: uid(),
        creationTimestamp: svc.metadata.creationTimestamp,
        labels: { "kubernetes.io/service-name": svc.metadata.name, "endpointslice.kubernetes.io/managed-by": "endpointslice-controller.k8s.io" },
        ownerReferences: [{ apiVersion: "v1", kind: "Service", name: svc.metadata.name, uid: svc.metadata.uid, controller: true }],
      },
      addressType: "IPv4",
      endpoints: selected.map((p) => ({
        addresses: [podIP(p.name)],
        conditions: { ready: p.ready, serving: p.ready, terminating: false },
        nodeName: p.node,
        targetRef: { kind: "Pod", name: p.name, namespace: p.namespace },
      })),
      ports: svc.spec.ports?.map((p) => ({ name: p.name, port: p.targetPort, protocol: p.protocol })) ?? [],
    };
  });
}

// PVCs, PVs, StorageClasses

function demoPVCs(namespace?: string) {
  const all = [
    { name: "postgres-data", namespace: "production", storageClass: "gp3", size: "50Gi", status: "Bound", volumeName: "pv-postgres-data" },
    { name: "redis-data", namespace: "production", storageClass: "gp3", size: "10Gi", status: "Bound", volumeName: "pv-redis-data" },
    { name: "prometheus-data", namespace: "monitoring", storageClass: "gp3", size: "100Gi", status: "Bound", volumeName: "pv-prometheus-data" },
    { name: "grafana-storage", namespace: "monitoring", storageClass: "gp3", size: "5Gi", status: "Bound", volumeName: "pv-grafana-storage" },
  ];
  const filtered = namespace ? all.filter((p) => p.namespace === namespace) : all;
  return filtered.map((p) => ({
    metadata: {
      name: p.name,
      namespace: p.namespace,
      uid: uid(),
      creationTimestamp: ago(43200),
      labels: {},
    },
    spec: {
      accessModes: ["ReadWriteOnce"],
      resources: { requests: { storage: p.size } },
      storageClassName: p.storageClass,
      volumeName: p.volumeName,
    },
    status: { phase: p.status, accessModes: ["ReadWriteOnce"], capacity: { storage: p.size } },
  }));
}

function demoPVs() {
  return [
    { name: "pv-postgres-data", capacity: "50Gi", accessModes: ["ReadWriteOnce"], reclaimPolicy: "Retain", storageClassName: "gp3", status: "Bound", claimRef: "production/postgres-data" },
    { name: "pv-redis-data", capacity: "10Gi", accessModes: ["ReadWriteOnce"], reclaimPolicy: "Delete", storageClassName: "gp3", status: "Bound", claimRef: "production/redis-data" },
    { name: "pv-prometheus-data", capacity: "100Gi", accessModes: ["ReadWriteOnce"], reclaimPolicy: "Retain", storageClassName: "gp3", status: "Bound", claimRef: "monitoring/prometheus-data" },
    { name: "pv-grafana-storage", capacity: "5Gi", accessModes: ["ReadWriteOnce"], reclaimPolicy: "Delete", storageClassName: "gp3", status: "Bound", claimRef: "monitoring/grafana-storage" },
    { name: "pv-available-01", capacity: "20Gi", accessModes: ["ReadWriteOnce"], reclaimPolicy: "Delete", storageClassName: "gp3", status: "Available", claimRef: undefined },
  ].map((pv) => ({
    metadata: {
      name: pv.name,
      uid: uid(),
      creationTimestamp: ago(43200),
      labels: {},
    },
    spec: {
      capacity: { storage: pv.capacity },
      accessModes: pv.accessModes,
      persistentVolumeReclaimPolicy: pv.reclaimPolicy,
      storageClassName: pv.storageClassName,
      claimRef: pv.claimRef
        ? { namespace: pv.claimRef.split("/")[0], name: pv.claimRef.split("/")[1] }
        : undefined,
    },
    status: { phase: pv.status },
  }));
}

function demoStorageClasses() {
  return [
    { name: "gp3", provisioner: "ebs.csi.aws.com", reclaimPolicy: "Delete", volumeBindingMode: "WaitForFirstConsumer", allowVolumeExpansion: true },
    { name: "gp2", provisioner: "kubernetes.io/aws-ebs", reclaimPolicy: "Delete", volumeBindingMode: "WaitForFirstConsumer", allowVolumeExpansion: true },
    { name: "io2", provisioner: "ebs.csi.aws.com", reclaimPolicy: "Retain", volumeBindingMode: "Immediate", allowVolumeExpansion: false },
  ].map((sc) => ({
    metadata: {
      name: sc.name,
      uid: uid(),
      creationTimestamp: ago(86400),
      labels: {},
      annotations: sc.name === "gp3" ? { "storageclass.kubernetes.io/is-default-class": "true" } : {},
    },
    provisioner: sc.provisioner,
    reclaimPolicy: sc.reclaimPolicy,
    volumeBindingMode: sc.volumeBindingMode,
    allowVolumeExpansion: sc.allowVolumeExpansion,
  }));
}

/** ingress-nginx's class, the default, as its chart installs it. */
function demoIngressClasses() {
  return [{
    metadata: { name: "nginx", uid: uid(), creationTimestamp: ago(installed("ingress-nginx")), labels: { "app.kubernetes.io/name": "ingress-nginx", "app.kubernetes.io/managed-by": "Helm" }, annotations: { "ingressclass.kubernetes.io/is-default-class": "true", "meta.helm.sh/release-name": "ingress-nginx" } },
    spec: { controller: "k8s.io/ingress-nginx" },
  }];
}

function demoServiceAccounts(namespace?: string) {
  const all = [
    { name: "default", namespace: "default" },
    { name: "default", namespace: "production" },
    { name: "default", namespace: "staging" },
    { name: "default", namespace: "kube-system" },
    { name: "ci-bot", namespace: "production" },
    { name: "kubeglass", namespace: "default" },
    { name: "prometheus", namespace: "monitoring" },
    { name: "grafana", namespace: "monitoring" },
    { name: "coredns", namespace: "kube-system" },
    { name: "ingress-nginx", namespace: "ingress-nginx" },
  ];
  const filtered = namespace ? all.filter((sa) => sa.namespace === namespace) : all;
  // A namespace's default one is made with it, an add-on's with its chart, and the rest later.
  const made = (sa: { name: string; namespace: string }) =>
    sa.name === "default" ? NAMESPACE_MINUTES[sa.namespace] : ["ci-bot", "kubeglass"].includes(sa.name) ? 86400 : installed(sa.namespace);
  return filtered.map((sa) => ({
    metadata: {
      name: sa.name,
      namespace: sa.namespace,
      uid: uid(),
      creationTimestamp: ago(made(sa) ?? 86400),
    },
    secrets: [{ name: `${sa.name}-token-${uid().substring(0, 5)}` }],
  }));
}

// StatefulSets

const STATEFULSET_SPECS: { name: string; namespace: string; replicas: number; readyReplicas: number; ageMinutes: number; labels: Record<string, string>; meta?: DemoDeploymentSpec["meta"]; claim?: string }[] = [
  { name: "postgres-primary", namespace: "production", replicas: 1, readyReplicas: 1, ageMinutes: 43200, labels: { app: "postgres", role: "primary" }, claim: "postgres-data" },
  { name: "redis-master", namespace: "production", replicas: 1, readyReplicas: 1, ageMinutes: 43200, labels: { app: "redis", role: "master" }, claim: "redis-data" },
  { name: "prometheus-server", namespace: "monitoring", replicas: 1, readyReplicas: 1, ageMinutes: 20160, labels: { app: "prometheus", component: "server" }, claim: "prometheus-data", meta: helmMeta("prometheus", "kube-prometheus-stack-67.8.0", "v3.2.1") },
  { name: "alertmanager", namespace: "monitoring", replicas: 1, readyReplicas: 1, ageMinutes: 20160, labels: { app: "alertmanager" }, meta: helmMeta("prometheus", "kube-prometheus-stack-67.8.0", "v3.2.1") },
  { name: "argocd-application-controller", namespace: "argocd", replicas: 1, readyReplicas: 1, ageMinutes: installed("argocd"), labels: { "app.kubernetes.io/name": "argocd-application-controller" }, meta: helmMeta("argocd", "argo-cd-7.8.4", "v2.14.2") },
  { name: "argocd-redis", namespace: "argocd", replicas: 1, readyReplicas: 1, ageMinutes: installed("argocd"), labels: { "app.kubernetes.io/name": "argocd-redis" }, meta: helmMeta("argocd", "argo-cd-7.8.4", "v2.14.2") },
];

/** A demo pod template: the labels and the image of the workload's pods in POD_SPECS, and the claim it mounts. */
function demoTemplate(name: string, namespace: string, labels: Record<string, string>, claim?: string) {
  const image = podSpecs().find((p) => p.namespace === namespace && p.name.startsWith(`${name}-`))?.image ?? `company/${name}:1.0.0`;
  return {
    metadata: { labels },
    spec: {
      containers: [{ name, image, ...(claim && { volumeMounts: [{ name: "data", mountPath: "/data" }] }) }],
      ...(claim && { volumes: [{ name: "data", persistentVolumeClaim: { claimName: claim } }] }),
    },
  };
}

function demoStatefulSets(namespace?: string) {
  const filtered = namespace ? STATEFULSET_SPECS.filter((s) => s.namespace === namespace) : STATEFULSET_SPECS;
  return filtered.map((s) => ({
    metadata: { name: s.name, namespace: s.namespace, uid: uid(), creationTimestamp: ago(s.ageMinutes), labels: { ...s.labels, ...s.meta?.labels }, ...(s.meta?.annotations && { annotations: s.meta.annotations }) },
    spec: { replicas: s.replicas, selector: { matchLabels: s.labels }, serviceName: s.name, updateStrategy: { type: "RollingUpdate" }, template: demoTemplate(s.name, s.namespace, s.labels, s.claim) },
    status: { replicas: s.replicas, readyReplicas: s.readyReplicas, currentReplicas: s.replicas, updatedReplicas: s.replicas },
  }));
}

// DaemonSets

const DAEMONSET_SPECS: { name: string; namespace: string; desired: number; ready: number; ageMinutes: number; labels: Record<string, string> }[] = [
  { name: "kube-proxy", namespace: "kube-system", desired: 3, ready: 3, ageMinutes: installed("kube-system"), labels: { "k8s-app": "kube-proxy" } },
  { name: "node-exporter", namespace: "monitoring", desired: 3, ready: 3, ageMinutes: 20160, labels: { app: "node-exporter" } },
  { name: "fluent-bit", namespace: "kube-system", desired: 3, ready: 3, ageMinutes: 43200, labels: { app: "fluent-bit" } },
];

function demoDaemonSets(namespace?: string) {
  const filtered = namespace ? DAEMONSET_SPECS.filter((d) => d.namespace === namespace) : DAEMONSET_SPECS;
  return filtered.map((d) => ({
    metadata: { name: d.name, namespace: d.namespace, uid: uid(), creationTimestamp: ago(d.ageMinutes), labels: d.labels },
    spec: { selector: { matchLabels: d.labels }, updateStrategy: { type: "RollingUpdate" }, template: demoTemplate(d.name, d.namespace, d.labels) },
    status: { desiredNumberScheduled: d.desired, currentNumberScheduled: d.desired, numberReady: d.ready, numberAvailable: d.ready, updatedNumberScheduled: d.desired },
  }));
}

// Jobs

/** The demo CronJobs' uids, which their Jobs' owner references name. */
const DEMO_CRONJOB_UIDS: Record<string, string> = {
  "daily-backup": "c0000001-abcd-4def-8abc-000000000001",
  "hourly-health-check": "c0000002-abcd-4def-8abc-000000000002",
  "weekly-report": "c0000003-abcd-4def-8abc-000000000003",
};

/** A CronJob's latest Job: named and made when its schedule last fired. */
function cronJobRun(name: DemoCronJobName) {
  return { name: demoCronJobName(name, DEMO_EPOCH), namespace: DEMO_CRONJOBS[name].namespace, ageMinutes: (DEMO_EPOCH - demoCronLastRun(name, DEMO_EPOCH)) / 60_000, cronJob: name };
}

/**
 * The demo Jobs and how long a finished one ran: the migration made by
 * generateName, and the CronJobs' latest runs. A Job's pods are among the
 * demo pods (its name-xxxxx).
 */
interface DemoJobSpec {
  name: string; namespace: string; completions: number; succeeded: number; active: number; failed: number;
  ageMinutes: number; runMinutes?: number; labels: Record<string, string>; cronJob?: DemoCronJobName;
}

const DEMO_JOB_SPECS: DemoJobSpec[] = [
  { name: "db-migration-fz7kq", namespace: "production", completions: 1, succeeded: 1, ageMinutes: 36, runMinutes: 5, labels: { app: "db-migration" }, active: 0, failed: 0 },
  { ...cronJobRun("daily-backup"), completions: 1, succeeded: 1, runMinutes: DEMO_CRONJOBS["daily-backup"].runMinutes, labels: { app: "backup" }, active: 0, failed: 0 },
  { ...cronJobRun("weekly-report"), completions: 1, succeeded: 0, labels: { app: "report-generator" }, active: 1, failed: 0 },
];

function demoJobs(namespace?: string) {
  const all = DEMO_JOB_SPECS;
  const filtered = namespace ? all.filter((j) => j.namespace === namespace) : all;
  return filtered.map((j) => ({
    metadata: {
      name: j.name, namespace: j.namespace, uid: uid(), creationTimestamp: ago(j.ageMinutes), labels: j.labels,
      ownerReferences: j.cronJob ? [{ apiVersion: "batch/v1", kind: "CronJob", name: j.cronJob, uid: DEMO_CRONJOB_UIDS[j.cronJob]!, controller: true, blockOwnerDeletion: true }] : undefined,
    },
    spec: { completions: j.completions, parallelism: 1, backoffLimit: 6, template: { spec: { restartPolicy: "Never" } } },
    status: {
      conditions: j.succeeded > 0 ? [{ type: "Complete", status: "True", lastTransitionTime: ago(j.ageMinutes - (j.runMinutes ?? 0)) }] : [],
      succeeded: j.succeeded,
      active: j.active,
      ready: j.active,
      failed: j.failed,
      startTime: ago(j.ageMinutes),
      completionTime: j.succeeded > 0 ? ago(j.ageMinutes - (j.runMinutes ?? 0)) : undefined,
    },
  }));
}

// CronJobs

function demoCronJobs(namespace?: string) {
  const all: { name: DemoCronJobName; ageMinutes: number; labels: Record<string, string>; ttlSecondsAfterFinished?: number }[] = [
    { name: "daily-backup", ageMinutes: 43200, labels: { app: "backup" } },
    // Its Jobs are removed a minute after they end, so none is left between runs.
    { name: "hourly-health-check", ageMinutes: 20160, labels: { app: "health-check" }, ttlSecondsAfterFinished: 60 },
    { name: "weekly-report", ageMinutes: 40320, labels: { app: "report-generator" } },
  ];
  const at = (ms: number) => new Date(ms).toISOString();
  const filtered = namespace ? all.filter((c) => DEMO_CRONJOBS[c.name].namespace === namespace) : all;
  return filtered.map((c) => ({
    metadata: { name: c.name, namespace: DEMO_CRONJOBS[c.name].namespace, uid: DEMO_CRONJOB_UIDS[c.name] ?? uid(), creationTimestamp: ago(c.ageMinutes), labels: c.labels },
    spec: {
      schedule: DEMO_CRONJOBS[c.name].schedule, suspend: false, concurrencyPolicy: "Forbid", successfulJobsHistoryLimit: 3, failedJobsHistoryLimit: 1,
      ...(c.ttlSecondsAfterFinished !== undefined && { jobTemplate: { spec: { ttlSecondsAfterFinished: c.ttlSecondsAfterFinished } } }),
    },
    status: (() => {
      // The Job it runs now, and the last run that succeeded: the one before it while one runs.
      const running = DEMO_JOB_SPECS.filter((j) => j.cronJob === c.name && j.active > 0);
      const last = demoCronLastRun(c.name, DEMO_EPOCH);
      const succeeded = running.length > 0 ? demoCronPreviousRun(c.name, DEMO_EPOCH) : last;
      return {
        lastScheduleTime: at(last),
        lastSuccessfulTime: at(succeeded + DEMO_CRONJOBS[c.name].runMinutes * 60_000),
        ...(running.length > 0 && { active: running.map((j) => ({ apiVersion: "batch/v1", kind: "Job", name: j.name, namespace: j.namespace })) }),
      };
    })(),
  }));
}

// ReplicaSets

function demoReplicaSets(namespace?: string) {
  const specs = namespace ? deploymentSpecs().filter((d) => d.namespace === namespace) : deploymentSpecs();
  return specs.flatMap((d) => demoRevisions(d).map((r, i) => {
    const isCurrent = i === 0;
    const replicas = isCurrent ? d.replicas : 0;
    return {
      metadata: {
        name: r.replicaSet,
        namespace: d.namespace,
        uid: uid(),
        creationTimestamp: ago(r.minutes),
        labels: d.labels,
        annotations: {
          "deployment.kubernetes.io/revision": String(r.revision),
          ...(isCurrent ? {} : { "kubernetes.io/change-cause": demoChangeCause(r) }),
        },
        ownerReferences: [{ apiVersion: "apps/v1", kind: "Deployment", name: d.name, uid: uid(), controller: true }],
      },
      spec: {
        replicas,
        selector: { matchLabels: d.labels },
        template: { metadata: { labels: d.labels }, spec: { containers: [{ name: d.name, image: r.image }] } },
      },
      status: { replicas, readyReplicas: isCurrent ? d.readyReplicas : 0, availableReplicas: isCurrent ? d.readyReplicas : 0 },
    };
  }));
}

/** What an older demo ReplicaSet's kubernetes.io/change-cause says. */
function demoChangeCause(r: DemoRevision): string {
  return `Roll out ${r.image.split(":").pop()}`;
}

// Cluster metrics

/**
 * GET /api/v1/metrics/cluster (api.ClusterMetricsSummary): usage as a
 * percentage of allocatable, weighted across the demo nodes.
 */
function demoClusterMetrics() {
  let cpuUsed = 0, cpuAlloc = 0, memUsed = 0, memAlloc = 0;
  for (const [name, alloc] of Object.entries(DEMO_NODE_ALLOCATABLE)) {
    const usage = DEMO_NODE_USAGE[name]!;
    cpuUsed += (alloc.cpuMillis * usage.cpuPercent) / 100;
    cpuAlloc += alloc.cpuMillis;
    memUsed += (alloc.memoryBytes * usage.memoryPercent) / 100;
    memAlloc += alloc.memoryBytes;
  }
  const now = new Date().toISOString();
  return {
    cpu: { cpuUsagePercent: Math.round((cpuUsed / cpuAlloc) * 1000) / 10, memoryUsagePercent: 0, timestamp: now },
    memory: { cpuUsagePercent: 0, memoryUsagePercent: Math.round((memUsed / memAlloc) * 1000) / 10, timestamp: now },
    source: "metrics-server",
  };
}

/** Per-pod usage for running demo pods, shaped like api.PodMetricsResponse. */
const demoPodMetricsList = (namespace?: string) => demoPodMetrics(namespace);

/** GET /api/v1/nodes/{name}/allocation (api.NodeAllocationSummary). */
function demoNodeAllocation(nodeName: string) {
  const alloc = DEMO_NODE_ALLOCATABLE[nodeName] ?? DEMO_NODE_ALLOCATABLE["node-1.us-east-1a"]!;
  const pods = podSpecs()
    .filter((p) => p.node === nodeName)
    .map((p) => {
      const u = demoPodUsage(p.name, demoPodRuns(p));
      const { request, limit } = demoPodResources(p.name);
      return {
        name: p.name,
        namespace: p.namespace,
        status: p.phase,
        cpuRequestsMillis: request.cpuMillis,
        cpuLimitsMillis: limit.cpuMillis,
        memoryRequestsBytes: request.memoryBytes,
        memoryLimitsBytes: limit.memoryBytes,
        ...(u.cpuMillis > 0 ? { cpuUsageCores: u.cpuMillis / 1000, memoryUsageBytes: u.memoryBytes } : {}),
        containerCount: 1,
      };
    });
  const sum = (k: "cpuRequestsMillis" | "cpuLimitsMillis" | "memoryRequestsBytes" | "memoryLimitsBytes") =>
    pods.reduce((acc, p) => acc + p[k], 0);
  const cpuReq = sum("cpuRequestsMillis");
  const memReq = sum("memoryRequestsBytes");
  return {
    nodeName,
    allocatableCpuMillis: alloc.cpuMillis,
    allocatableMemoryBytes: alloc.memoryBytes,
    totalCpuRequestsMillis: cpuReq,
    totalMemoryRequestsBytes: memReq,
    totalCpuLimitsMillis: sum("cpuLimitsMillis"),
    totalMemoryLimitsBytes: sum("memoryLimitsBytes"),
    cpuRequestPercent: (cpuReq / alloc.cpuMillis) * 100,
    memoryRequestPercent: (memReq / alloc.memoryBytes) * 100,
    podCount: pods.length,
    pods,
  };
}

function demoAlerts() {
  const alert = (name: string, severity: "critical" | "warning" | "info", namespace: string, pod: string | undefined, message: string, minutes: number) => ({
    name, severity, namespace, ...(pod ? { pod } : {}), message,
    firingSince: ago(minutes),
    labels: { alertname: name, severity, namespace, ...(pod ? { pod } : {}) },
    fingerprint: `${name}-${namespace}-${pod ?? ""}`,
  });
  return [
    alert("KubePodCrashLooping", "critical", "production", "notification-svc-8f7e6d5c4-kl012", "Pod production/notification-svc-8f7e6d5c4-kl012 is restarting 4 times per 10 minutes.", 33),
    alert("KubePodNotReady", "warning", "staging", "ml-pipeline-runner-qr901", "Pod staging/ml-pipeline-runner-qr901 has been in a non-ready state for longer than 15 minutes.", 29),
    alert("KubePersistentVolumeFillingUp", "warning", "monitoring", undefined, "PersistentVolume claimed by prometheus-data in monitoring is 87% full.", 60),
    alert("CPUThrottlingHigh", "info", "production", "api-gateway-7b9f4c6d8-rz8vw", "31% throttling of CPU in namespace production for container api-gateway in pod api-gateway-7b9f4c6d8-rz8vw.", 12),
  ].filter((a) => troubled(a.namespace));
}

// Search

interface KubeLike {
  metadata?: { name?: string; namespace?: string; labels?: Record<string, string> };
}

/** Same shape as POST /api/v1/search. */
function demoSearch(query: string): SearchResponseItem[] {
  const lower = (query || "").toLowerCase();
  if (!lower) return [];

  const items: { kind: string; name: string; namespace?: string; status?: string; score: number }[] = [];

  // Search through pods
  for (const spec of podSpecs()) {
    const state = (spec.waitingReason || spec.phase || "").toLowerCase();
    // As on the server, the state matches too: "crash" finds crash-looping pods.
    if (spec.name.toLowerCase().includes(lower) || spec.namespace.toLowerCase().includes(lower) || spec.image.toLowerCase().includes(lower) || state.includes(lower)) {
      items.push({ kind: "Pod", name: spec.name, namespace: spec.namespace, status: spec.waitingReason || spec.phase, score: spec.name.toLowerCase().includes(lower) ? 1 : 0.7 });
    }
  }

  // Search through deployments
  for (const spec of deploymentSpecs()) {
    if (spec.name.toLowerCase().includes(lower) || spec.namespace.toLowerCase().includes(lower)) {
      items.push({ kind: "Deployment", name: spec.name, namespace: spec.namespace, status: spec.readyReplicas === spec.replicas ? "Available" : "Progressing", score: spec.name.toLowerCase().includes(lower) ? 1 : 0.6 });
    }
  }

  // Search through services
  for (const spec of SERVICE_SPECS) {
    if (spec.name.toLowerCase().includes(lower) || spec.namespace.toLowerCase().includes(lower)) {
      items.push({ kind: "Service", name: spec.name, namespace: spec.namespace, score: 0.8 });
    }
  }

  // Search through namespaces
  for (const ns of NAMESPACES) {
    if (ns.toLowerCase().includes(lower)) {
      items.push({ kind: "Namespace", name: ns, score: 0.9 });
    }
  }

  // As on the server: an IP address, a node, an image or key=value label
  // finds what has it; an exact address ranks just below an exact name.
  const listed = new Set(items.map((i) => `${i.kind}/${i.namespace ?? ""}/${i.name}`));
  for (const [resource, kind] of [["pods", "Pod"], ["services", "Service"], ["nodes", "Node"], ["deployments", "Deployment"], ["ingresses", "Ingress"]] as const) {
    const list = ((EXACT_ROUTES.get(`/api/v1/${resource}`)?.() as { data?: KubeLike[] } | undefined)?.data ?? []);
    for (const obj of list) {
      const { name = "", namespace } = obj.metadata ?? {};
      const at = `${kind}/${namespace ?? ""}/${name}`;
      if (listed.has(at)) continue;
      const labels = Object.entries(obj.metadata?.labels ?? {}).map(([k, v]) => `${k}=${v}`.toLowerCase());
      const terms = objectSearchTerms(obj, kind).map((x) => x.toLowerCase());
      const exact = terms.includes(lower) ? 0.95 : labels.includes(lower) ? 0.6 : 0;
      if (exact === 0 && !terms.some((x) => x.includes(lower))) continue;
      listed.add(at);
      items.push({ kind, name, namespace, score: exact || 0.2 });
    }
  }

  // The server sends each object's summary; the palette shows its tone.
  const summaries = new Map<string, Summary>();
  for (const [resource, kind] of [["pods", "Pod"], ["deployments", "Deployment"]] as const) {
    const list = (EXACT_ROUTES.get(`/api/v1/${resource}`)?.() as { data?: unknown[] } | undefined)?.data ?? [];
    const { data, summaries: byUid } = objectsResponse(resource, list as Parameters<typeof objectsResponse>[1]);
    for (const obj of data) {
      const sum = byUid[obj.metadata.uid];
      if (sum) summaries.set(`${kind}/${obj.metadata.namespace ?? ""}/${obj.metadata.name}`, sum);
    }
  }

  // Sort by score desc, take top 20
  items.sort((a, b) => b.score - a.score);
  return items.slice(0, 20).map(({ score, ...resource }) => {
    const summary = summaries.get(`${resource.kind}/${resource.namespace ?? ""}/${resource.name}`);
    return { type: "resource", score, resource: summary ? { ...resource, summary } : resource };
  });
}

/** POST /api/v1/cross-cluster/search (api.CrossClusterSearchResponse): each demo cluster's own objects. */
function demoCrossClusterSearch(body: { query?: string; contexts?: string[] } | undefined) {
  const contexts = body?.contexts?.length ? body.contexts : [DEMO_PRIMARY, "shopkube-staging-us-east-1", "shopkube-prod-eu-west-1", ...Object.keys(DEMO_DOWN)];
  const clusterStatus: Record<string, string> = {};
  const results = contexts.flatMap((cluster) => {
    const down = DEMO_DOWN[cluster];
    clusterStatus[cluster] = down ? `error: ${down}` : "ok";
    return down ? [] : asDemoContext(cluster, () => demoSearch(body?.query ?? "")).map((r) => ({ ...r, cluster }));
  });
  return { results, clusterStatus, totalResults: results.length };
}

// Route matcher

function extractNamespace(path: string): string | undefined {
  const match = path.match(/\/api\/v1\/namespaces\/([^/]+)/);
  return match ? match[1] : undefined;
}

/** Dashboard counts, worked out from the same specs the pod and Deployment lists use. */
function demoDashboardSummary() {
  const count = (n: number) => n * DEMO_SCALE;
  const pods = (phase: DemoPodSpec["phase"]) => count(podSpecs().filter((p) => p.phase === phase).length);
  const available = count(deploymentSpecs().filter((d) => d.readyReplicas >= d.replicas).length);
  const problems: Record<string, number> = {};
  for (const pod of demoPods()) {
    const { problem } = podStatus(pod as PodLike);
    if (problem) problems[problem] = (problems[problem] ?? 0) + 1;
  }
  return {
    nodes: { total: 3, ready: 3 },
    pods: {
      total: count(podSpecs().length),
      running: pods("Running"),
      pending: pods("Pending"),
      failed: pods("Failed"),
      succeeded: pods("Succeeded"),
      crashLooping: problems.CrashLoop ?? 0,
      needAttention: Object.values(problems).reduce((a, b) => a + b, 0),
      problems,
    },
    deployments: { total: count(deploymentSpecs().length), available, degraded: count(deploymentSpecs().length) - available },
    events: { total: count(eventSpecs().length), warnings: count(eventSpecs().filter((e) => e.type === "Warning").length) },
  };
}

/** RFC 3339 in UTC without fractional seconds, as the Helm handler sends `updated`. */
function helmTime(minutesAgo: number): string {
  const d = new Date(Date.now() - minutesAgo * 60_000);
  return `${d.toISOString().slice(0, 19)}Z`; // 2026-10-01T12:34:56Z
}

function helmRelease(name: string, namespace: string, chart: string, appVersion: string, revision: number, minutesAgo: number) {
  return { name, namespace, revision: String(revision), updated: helmTime(minutesAgo), status: "deployed", chart, app_version: appVersion };
}

/** User-supplied values (helm get values) for the demo releases; an older revision had one more replica. */
function demoHelmValues(name: string, older = false): Record<string, unknown> {
  const now = demoHelmValuesNow(name);
  if (!older) return now;
  const copy = structuredClone(now);
  const controller = copy.controller as { replicaCount?: number } | undefined;
  if (controller) controller.replicaCount = (controller.replicaCount ?? 1) + 1;
  else copy.replicaCount = 2;
  return copy;
}

function demoHelmValuesNow(name: string): Record<string, unknown> {
  const values: Record<string, Record<string, unknown>> = {
    "ingress-nginx": { controller: { replicaCount: 1, service: { type: "LoadBalancer" }, metrics: { enabled: true } } },
    prometheus: { prometheus: { prometheusSpec: { retention: "15d", storageSpec: { volumeClaimTemplate: { spec: { storageClassName: "gp3", resources: { requests: { storage: "100Gi" } } } } } } }, grafana: { persistence: { enabled: true, size: "5Gi" } } },
    "cert-manager": { installCRDs: true, prometheus: { enabled: true } },
    argocd: { server: { ingress: { enabled: false } }, configs: { params: { "server.insecure": false } } },
    kyverno: { admissionController: { replicas: 1 }, backgroundController: { enabled: true } },
    "metrics-server": { args: ["--kubelet-preferred-address-types=InternalIP"] },
  };
  return values[name] ?? {};
}

/** What a demo release's chart printed after install (helm get notes). */
function demoHelmNotes(name: string, namespace: string): string {
  const notes: Record<string, string> = {
    "ingress-nginx": `The ingress-nginx controller has been installed.
It may take a few minutes for the load balancer IP to be available.
You can watch the status by running 'kubectl get service --namespace ${namespace} ingress-nginx-controller --output wide --watch'`,
    "cert-manager": `cert-manager v1.16.3 has been deployed successfully!

In order to begin issuing certificates, you will need to set up a ClusterIssuer
or Issuer resource (for example, by creating a 'letsencrypt-staging' issuer).`,
    prometheus: `kube-prometheus-stack has been installed. Check its status by running:
  kubectl --namespace ${namespace} get pods -l "release=${name}"`,
  };
  return notes[name] ?? "";
}

/** The replicas values ask for, as the demo charts read them. */
function demoReplicas(values: Record<string, unknown>): number {
  const controller = values.controller as { replicaCount?: unknown } | undefined;
  const n = controller?.replicaCount ?? values.replicaCount;
  return typeof n === "number" ? n : 1;
}

/** Values as YAML from a request, {} when empty or unreadable. */
function demoParseValues(text: string | undefined): Record<string, unknown> {
  try {
    const v = load(text ?? "");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Values merged as Helm merges user-supplied values onto a chart's defaults. */
function demoMergeValues(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = base[k];
    out[k] = v && typeof v === "object" && !Array.isArray(v) && b && typeof b === "object" && !Array.isArray(b)
      ? demoMergeValues(b as Record<string, unknown>, v as Record<string, unknown>)
      : v;
  }
  return out;
}

/** GET /api/v1/helm/charts/*, POST /api/v1/helm/releases, POST /api/v1/helm/repos/update and GET /api/v1/helm/operations/{id}. */
function demoHelmChartRoute<T>(path: string, method: string, q: URLSearchParams, options?: DemoRequestOptions): T | undefined {
  const chart = q.get("chart") ?? "";
  const repoURL = q.get("repoURL") ?? "";
  const version = q.get("version") ?? "";
  if (path === "/api/v1/helm/charts/versions") {
    const versions = demoChartVersions(repoURL, chart);
    if (!versions) throw new ApiError(404, "Not Found", { error: "not_found", message: `the repository has no chart "${chart}"` });
    return envelope(versions) as T;
  }
  if (path === "/api/v1/helm/charts/values") return envelope(demoChartValues(chart, version)) as T;
  if (path === "/api/v1/helm/charts/readme") return envelope(demoChartReadme(chart, version)) as T;
  if (path === "/api/v1/helm/charts/latest") return envelope(demoChartLatest(q.getAll("chart"))) as T;
  if (path === "/api/v1/helm/repos/update" && method === "POST") {
    const updated = `${new Date().toISOString().slice(0, 19)  }Z`;
    return envelope(["bitnami", "ingress-nginx", "jetstack", "prometheus-community", "grafana"].map((name) => ({ name, updated }))) as T;
  }
  const opMatch = /^\/api\/v1\/helm\/operations\/([^/]+)$/.exec(path);
  if (opMatch) return envelope(demoHelmOperation(decodeURIComponent(opMatch[1]!))) as T;
  if (path === "/api/v1/helm/releases" && method === "POST") {
    const body = (options?.body ?? {}) as { releaseName?: string; namespace?: string; chartName?: string; version?: string; values?: string; dryRun?: boolean; operationId?: string };
    const name = body.releaseName ?? "";
    const namespace = body.namespace ?? "default";
    const release = { name, namespace, revision: "1", updated: helmTime(0), status: body.dryRun ? "pending-install" : "deployed", chart: `${body.chartName}-${body.version}`, app_version: "" };
    // The server answers 202 with the operation; the demo's is done at once.
    if (!body.dryRun) return envelope({ ...demoHelmOperation(body.operationId ?? "demo-install"), action: "install", namespace, name, result: { status: "installed", name, namespace, release } }) as T;
    const config = demoParseValues(body.values);
    return envelope({
      status: "installed", name, namespace, release, config,
      ...demoRenderedChart(name, namespace, body.chartName ?? "", body.version ?? "", demoReplicas(config)),
      check: { checked: 3, problems: [] },
      notes: `${body.chartName} is installed. Reach it with:\n  kubectl --namespace ${namespace} port-forward svc/${name} 8080:80`,
    }) as T;
  }
  return undefined;
}

/** The objects a demo release made (helm get manifest), trimmed to its workload. */
function demoHelmManifest(name: string, namespace: string, chart: string, replicas = 1): string {
  return `---
# Source: ${chart}/templates/serviceaccount.yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ${name}
  namespace: ${namespace}
---
# Source: ${chart}/templates/deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
  namespace: ${namespace}
  labels:
    app.kubernetes.io/instance: ${name}
    app.kubernetes.io/managed-by: Helm
spec:
  replicas: ${replicas}
  selector:
    matchLabels:
      app.kubernetes.io/instance: ${name}
`;
}

/** A demo change, minutes ago, as demoChanges builds them. */
type DemoChange = Omit<ChangeEntry, "id" | "time"> & { minutes: number };

/** How far back the server reads the cluster's own records (the store's 30-day retention). */
const DEMO_HISTORY_MINUTES = 30 * 1440;

/** Who a demo Deployment's tools write as: Helm, Argo CD, or kubectl. */
function demoManager(d: DemoDeploymentSpec, kubectl: string): string {
  if (d.meta?.annotations?.["meta.helm.sh/release-name"]) return "helm";
  return d.meta?.labels?.["argocd.argoproj.io/instance"] ? "argocd-controller" : kubectl;
}

/**
 * What the server reads from the demo cluster's own records
 * (internal/changes/history.go): each Deployment's creation and the
 * revisions its ReplicaSets keep, apart from those KubeGlass saw happen,
 * and the last revision of each Helm release.
 */
function demoSeededChanges(): DemoChange[] {
  const pod = "spec.template.spec.containers";
  const out: DemoChange[] = [];
  for (const d of deploymentSpecs()) {
    const base = { group: "apps", resource: "deployments", kind: "Deployment", namespace: d.namespace, name: d.name } as const;
    if (d.ageMinutes < DEMO_HISTORY_MINUTES) {
      out.push({ ...base, action: "created", minutes: d.ageMinutes, manager: demoManager(d, "kubectl-client-side-apply"), source: "metadata" });
    }
    const revisions = demoRevisions(d);
    revisions.slice(0, -1).forEach((r, i) => {
      const before = revisions[i + 1]!;
      if (r.recorded || r.minutes >= DEMO_HISTORY_MINUTES || r.image === before.image) return;
      const newest = i === 0;
      out.push({
        ...base, action: "updated", minutes: r.minutes, source: "replicasets", revision: r.revision,
        fields: [{ path: `${pod}[${d.name}].image`, old: before.image, new: r.image }],
        ...(newest ? { manager: demoManager(d, "kubectl-set"), revertible: true } : { cause: demoChangeCause(r), noRevert: "superseded" }),
      });
    });
  }
  const releases = (EXACT_ROUTES.get("/api/v1/helm/releases")?.() as { data?: ReturnType<typeof helmRelease>[] } | undefined)?.data ?? [];
  for (const rel of releases) {
    const minutes = (Date.now() - new Date(rel.updated).getTime()) / 60_000;
    if (Number(rel.revision) < 2 || minutes >= DEMO_HISTORY_MINUTES) continue;
    // The revision before asked for one more replica (demoHelmValues).
    // Like the server, the change names the value, never what it was.
    const controller = demoHelmValues(rel.name).controller !== undefined;
    out.push({
      action: "updated", group: "helm.sh", resource: "helmreleases", kind: "HelmRelease", namespace: rel.namespace, name: rel.name,
      minutes: Math.round(minutes), manager: "helm", source: "helm", revision: Number(rel.revision), noRevert: "helm",
      fields: [{ path: controller ? "values.controller.replicaCount" : "values.replicaCount" }],
    });
  }
  return out;
}

/** GET /api/v1/changes (api.ChangesResponse): what changed in the demo cluster lately. */
function demoChanges(q: URLSearchParams) {
  const pod = "spec.template.spec.containers";
  // What KubeGlass recorded while it ran; the rollouts among them are
  // RECORDED_ROLLOUTS, and carry the revision they made.
  const recorded: DemoChange[] = [
    { action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "production", name: "api-gateway", manager: "kubectl-set", minutes: 30, revision: 3, fields: [{ path: `${pod}[api-gateway].image`, old: "company/api-gateway:2.4.0", new: "company/api-gateway:2.4.1" }] },
    { action: "updated", resource: "configmaps", kind: "ConfigMap", namespace: "production", name: "api-gateway-config", manager: "kubectl-edit", minutes: 34, fields: [{ path: "data.LOG_LEVEL", old: "info", new: "debug" }] },
    { action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "production", name: "notification-svc", manager: "argocd-controller", minutes: 52, revision: 3, fields: [{ path: `${pod}[notification-svc].env[SMTP_HOST].value`, old: "smtp.internal", new: "smtp.mail.svc" }] },
    { action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "production", name: "notification-svc", manager: "kubeglass", minutes: 180, revision: 2, fields: [{ path: "spec.template.metadata.annotations[kubectl.kubernetes.io/restartedAt]", new: ago(180) }] },
    { action: "updated", resource: "secrets", kind: "Secret", namespace: "production", name: "api-gateway-db-creds", manager: "kubectl-client-side-apply", minutes: 40, fields: [{ path: "data.password" }] },
    { action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "production", name: "api-gateway", manager: "kube-controller-manager", minutes: 62, automatic: true, fields: [{ path: "spec.replicas", old: "2", new: "3" }] },
    { action: "deleted", group: "networking.k8s.io", resource: "ingresses", kind: "Ingress", namespace: "staging", name: "frontend", manager: "helm", minutes: 125 },
    { action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "monitoring", name: "grafana", manager: "helm", minutes: 190, revision: 3, fields: [
      { path: "metadata.labels[helm.sh/chart]", old: "grafana-10.1.3", new: "grafana-10.1.4" },
      { path: `${pod}[grafana].image`, old: "grafana/grafana:12.3.0", new: "grafana/grafana:12.4.0" },
    ] },
    // An hour before the backup's last run, which the new schedule started.
    { action: "updated", group: "batch", resource: "cronjobs", kind: "CronJob", namespace: "production", name: "daily-backup", manager: "kubectl-patch", minutes: (DEMO_EPOCH - demoCronLastRun("daily-backup", DEMO_EPOCH)) / 60_000 + 60, fields: [{ path: "spec.schedule", old: "0 3 * * *", new: DEMO_CRONJOBS["daily-backup"].schedule }] },
    { action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "dev", name: "recommendation-engine", manager: "kubeglass", minutes: 240, revision: 2, fields: [{ path: "spec.template.metadata.annotations[kubectl.kubernetes.io/restartedAt]", new: ago(240) }] },
    { action: "deleted", resource: "services", kind: "Service", namespace: "dev", name: "legacy-api", manager: "kubectl", minutes: 1500 },
  ];
  const all = [...recorded, ...demoSeededChanges()].sort((a, b) => a.minutes - b.minutes);
  const ns = q.get("namespace");
  const changes = all
    // Each change keeps its ID whatever the filter, the newest the highest.
    .map(({ minutes, ...c }, i): ChangeEntry => ({
      id: all.length - i,
      time: ago(minutes),
      ...c,
      // As the server decides: Secret values aren't kept, and what controllers do on their own isn't offered.
      ...(c.revertible !== undefined || c.noRevert ? {} : c.kind === "Secret" ? { noRevert: "secret" } : c.action !== "created" && !c.automatic ? { revertible: true } : {}),
    }))
    .filter((c) => (!ns || c.namespace === ns)
      && (!q.get("resource") || c.resource === q.get("resource"))
      && (!q.get("name") || c.name === q.get("name"))
      && (q.get("automatic") === "true" || !c.automatic));
  // The demo cluster's own records were read in full, as a server says once it has.
  return { changes, total: changes.length, since: ago(3 * 1440), history: { state: "done" as const } };
}

/**
 * The run the server folds a bulk delete into (api.TimelineGroup): CI
 * cleaning up the preview environments' ConfigMaps in staging.
 */
function demoPreviewCleanup() {
  const names = Array.from({ length: 240 }, (_, i) => `preview-pr-${4812 - i}-config`);
  const time = ago(36);
  return {
    timestamp: time, source: "change", severity: "warning", category: "change", title: "deleted", detail: "", count: 1,
    resource: { kind: "ConfigMap", name: names[0]!, namespace: "staging" },
    change: { id: 9001, time, action: "deleted", resource: "configmaps", kind: "ConfigMap", namespace: "staging", name: names[0]!, revertible: true },
    group: { count: names.length, since: ago(36 + 40 / 60), names },
  };
}

/**
 * GET /api/v1/timeline (api.TimelineResponse): the demo's changes, its
 * events and the crash-looping container's last stop, newest first.
 */
function demoTimeline(q: URLSearchParams) {
  const windowMinutes = { "1h": 60, "6h": 360, "24h": 1440, "168h": 10080 }[q.get("window") ?? "1h"] ?? 60;
  const ns = q.get("namespace") || undefined;
  const start = Date.now() - windowMinutes * 60_000;
  const inWindow = (iso: string) => new Date(iso).getTime() >= start;
  // Changes made after the window's start, as the server reads them
  // (changes.Filter.After). A Deployment the demo created 6 hours before its
  // clock started sits on the 6h window's start only in the millisecond the
  // clock starts, so the first answer had it and the next didn't.
  const changedIn = (iso: string) => new Date(iso).getTime() > start;
  const changes = demoChanges(q).changes.filter((c) => changedIn(c.time)).map((c) => ({
    timestamp: c.time, source: "change", severity: c.action === "deleted" ? "warning" : "info", category: "change", title: c.action,
    detail: "", count: 1, resource: { kind: c.kind, name: c.name, namespace: c.namespace ?? "" }, change: c,
  }));
  const cleanup = [demoPreviewCleanup()].filter((e) => (!ns || e.resource.namespace === ns) && changedIn(e.timestamp));
  const events = demoEvents(ns).filter((e) => inWindow(e.lastSeen)).map((e) => ({
    timestamp: e.lastSeen, source: "event", severity: e.type === "Warning" ? "warning" : "info", category: "event", title: e.reason,
    detail: e.message, count: e.count, actor: e.source, resource: { kind: e.involvedObject.kind, name: e.involvedObject.name, namespace: e.involvedObject.namespace ?? "" },
  }));
  const stops = podSpecs().filter((p) => p.waitingReason === "CrashLoopBackOff" && (!ns || p.namespace === ns) && inWindow(ago(2))).map((p) => {
    const container = (p.image.split("/").pop() ?? "").split(":")[0]!;
    return {
      timestamp: ago(2), source: "pod-transition", severity: "warning", category: "crash", title: "Container restarted",
      detail: `Container ${container} exited with code 1`, code: "container-exited", params: { container, exitCode: "1" },
      count: 1, container, resource: { kind: "Pod", name: p.name, namespace: p.namespace },
    };
  });
  // The allowed namespaces, when the cluster is limited to some.
  const only = ns ? [] : (q.get("namespaces") ?? "").split(",").filter(Boolean);
  const show = q.get("show");
  const entries = [...changes, ...cleanup, ...events, ...stops]
    .filter((e) => only.length === 0 || only.includes(e.resource.namespace))
    // As the server picks them, before any cut.
    .filter((e) => (show === "changes" ? e.source === "change" : show === "events" ? e.source === "event" : show === "warnings" ? e.severity !== "info" : true))
    .sort((x, y) => y.timestamp.localeCompare(x.timestamp));
  return { entries, total: entries.length, window: { start: new Date(start).toISOString(), end: new Date().toISOString() }, changesSince: ago(3 * 1440), changesHistory: { state: "done" as const } };
}

/**
 * What the server's fleet probe (probeClusterHealth in
 * internal/api/fleet_handlers.go) finds in a demo cluster: its pods not yet
 * finished, the ones in trouble, and the status those make.
 */
function demoFleetProbe(context: string) {
  return asDemoContext(context, () => {
    const pods = podSpecs().filter((p) => p.phase !== "Succeeded" && p.phase !== "Failed");
    const nodes = demoNodes();
    const readyNodes = nodes.filter((n) => n.status.conditions.some((c) => c.type === "Ready" && c.status === "True")).length;
    const crashLoopCount = pods.filter((p) => p.waitingReason === "CrashLoopBackOff").length * DEMO_SCALE;
    const warningCount = pods.reduce((n, p) => n
      + (p.waitingReason === "CrashLoopBackOff" || p.waitingReason === "ImagePullBackOff" ? 1 : 0)
      + (p.restartCount > 10 ? 1 : 0), 0) * DEMO_SCALE;
    const podCount = pods.length * DEMO_SCALE;
    // classifyClusterHealth
    const status = readyNodes < (nodes.length + 1) / 2 || warningCount > podCount / 5 ? "critical"
      : readyNodes < nodes.length || warningCount > 0 ? "warning" : "healthy";
    return { status, nodeCount: nodes.length, readyNodeCount: readyNodes, podCount, warningCount, crashLoopCount };
  });
}

type DiscoveryGroup = { name: string; preferredVersion: string; versions: string[]; resources: { name: string; kind: string; namespaced: boolean; verbs: string[]; shortNames?: string[] }[] };

/** The demo's API groups with their resources, each naming its group and version as the server's discovery does. */
function demoDiscovery() {
  const groups = (EXACT_ROUTES.get("/api/v1/schema/api-groups")!() as { data: DiscoveryGroup[] }).data;
  return groups.map((g) => ({ ...g, resources: g.resources.map((r) => ({ ...r, group: g.name, version: g.preferredVersion })) }));
}

/** When each CRD group's add-on installed it, before any of its objects; the rest came with the cluster's add-ons. */
const CRD_GROUP_MINUTES: Record<string, number> = {
  "cert-manager.io": installed("cert-manager"), "acme.cert-manager.io": installed("cert-manager"),
  "argoproj.io": installed("argocd"), "monitoring.coreos.com": installed("monitoring"),
  "kyverno.io": installed("kyverno"), "wgpolicyk8s.io": installed("kyverno"),
};

/** The CustomResourceDefinitions behind the custom kinds the demo's discovery lists, so the two agree. */
function demoCRDs() {
  const groups = (EXACT_ROUTES.get("/api/v1/schema/api-groups")!() as { data: DiscoveryGroup[] }).data;
  return groups.filter((g) => CRD_GROUPS.has(g.name)).flatMap((g) => g.resources.map((r) => ({
    metadata: { name: `${r.name}.${g.name}`, uid: uid(), creationTimestamp: ago(CRD_GROUP_MINUTES[g.name] ?? 100 * DAY) },
    spec: {
      group: g.name,
      names: { kind: r.kind, listKind: `${r.kind}List`, plural: r.name, singular: r.kind.toLowerCase(), ...(r.shortNames && { shortNames: r.shortNames }) },
      scope: r.namespaced ? "Namespaced" : "Cluster",
      versions: demoCrdVersions(`${r.name}.${g.name}`, g.versions.map((v) => ({ name: v, served: true, storage: v === g.preferredVersion }))),
    },
    status: {
      conditions: [{ type: "NamesAccepted", status: "True", reason: "NoConflicts" }, { type: "Established", status: "True", reason: "InitialNamesAccepted" }],
      acceptedNames: { kind: r.kind, plural: r.name },
      storedVersions: [g.preferredVersion],
    },
  })));
}

/** GET /api/v1/fleet/health (api.FleetHealthResponse) for the demo clusters. */
function demoFleetHealth() {
  const now = new Date().toISOString();
  const clusters = [
    { context: DEMO_PRIMARY, version: `${DEMO_KUBERNETES_VERSION}-eks-1234abc`, provider: "eks", region: "us-east-1", ...demoFleetProbe(DEMO_PRIMARY), latencyMs: 14, lastChecked: now },
    { context: "shopkube-staging-us-east-1", version: "v1.36.5-eks-5678def", provider: "eks", region: "us-east-1", ...demoFleetProbe("shopkube-staging-us-east-1"), latencyMs: 11, lastChecked: now },
    { context: "shopkube-prod-eu-west-1", version: `${DEMO_KUBERNETES_VERSION}-eks-1234abc`, provider: "eks", region: "eu-west-1", ...demoFleetProbe("shopkube-prod-eu-west-1"), latencyMs: 86, lastChecked: now },
    { context: "shopkube-dev-local", status: "unreachable", provider: "kind", region: "local", nodeCount: 0, readyNodeCount: 0, podCount: 0, warningCount: 0, crashLoopCount: 0, error: "API server unreachable", latencyMs: 0, lastChecked: now },
    { context: "corp-aks-westeurope", status: "unknown", provider: "aks", region: "westeurope", nodeCount: 0, readyNodeCount: 0, podCount: 0, warningCount: 0, crashLoopCount: 0, error: "not checked until opened: its credential plugin may start a login", latencyMs: 0, lastChecked: now },
  ].filter((c) => demoHasContext(c.context));
  const tally = (key: (c: (typeof clusters)[number]) => string) =>
    clusters.reduce<Record<string, number>>((acc, c) => ({ ...acc, [key(c)]: (acc[key(c)] ?? 0) + 1 }), {});
  const regionNames = [...new Set(clusters.map((c) => c.region))];
  const regions = regionNames.map((region) => {
    const rc = clusters.filter((c) => c.region === region);
    const reachable = rc.filter((c) => c.status !== "unreachable");
    return {
      region,
      totalClusters: rc.length,
      healthyClusters: rc.filter((c) => c.status === "healthy").length,
      warningClusters: rc.filter((c) => c.status === "warning").length,
      criticalClusters: rc.filter((c) => c.status === "critical").length,
      unreachableClusters: rc.filter((c) => c.status === "unreachable").length,
      totalNodes: rc.reduce((n, c) => n + c.nodeCount, 0),
      totalPods: rc.reduce((n, c) => n + c.podCount, 0),
      avgLatencyMs: reachable.length ? Math.round(reachable.reduce((n, c) => n + c.latencyMs, 0) / reachable.length) : 0,
    };
  });
  const statusDistribution = tally((c) => c.status);
  return {
    clusters,
    summary: {
      totalClusters: clusters.length,
      healthyClusters: statusDistribution.healthy ?? 0,
      warningClusters: statusDistribution.warning ?? 0,
      criticalClusters: statusDistribution.critical ?? 0,
      unreachableClusters: statusDistribution.unreachable ?? 0,
      totalNodes: clusters.reduce((n, c) => n + c.nodeCount, 0),
      totalPods: clusters.reduce((n, c) => n + c.podCount, 0),
      totalRegions: regionNames.length,
    },
    providerDistribution: tally((c) => c.provider),
    statusDistribution,
    regionDistribution: tally((c) => c.region),
    regions,
    timestamp: now,
  };
}

/** The last demo change to one of objects in the day before `before`, as the server's ChangeFinder. */
const demoChangeBefore: DemoChangeFinder = (objects, before) => {
  const until = new Date(before).getTime();
  return demoChanges(new URLSearchParams()).changes.find((c) => {
    const at = new Date(c.time).getTime();
    return at <= until && at > until - 24 * 3_600_000
      && objects.some((o) => o.resource === c.resource && (o.namespace ?? "") === (c.namespace ?? "") && o.name === c.name);
  });
};

/** The demo's objects of a resource in ns ("" for all), as the problems and the map read them. */
function demoListOf(ns: string) {
  return (resource: string) => {
    const list = (ns && resource !== "nodes" ? NAMESPACED_ROUTES.get(resource)?.(ns) : EXACT_ROUTES.get(`/api/v1/${resource}`)?.()) as { data?: unknown[] } | undefined;
    return (list?.data ?? []) as Parameters<typeof objectsResponse>[1];
  };
}

/** GET /api/v1/problems for the current demo cluster. */
function demoClusterProblems(ns: string) {
  const listOf = demoListOf(ns);
  const firing = demoAlerts().map((a) => ({ name: a.name, severity: a.severity, message: a.message, firingSince: a.firingSince, labels: a.labels }));
  return demoProblems(listOf, (pod) => podOwner(pod), firing, ns, demoChangeBefore);
}

/**
 * GET /api/v1/contexts/problems (api.ContextProblems) for the demo
 * contexts, each worked out from its own objects (see troubled); the kind
 * cluster is down and the AKS one waits for a sign-in.
 */
function demoContextsProblems() {
  type Row = ReturnType<typeof demoClusterProblems>["data"][number];
  type Alert = ReturnType<typeof demoClusterProblems>["alerts"][number];
  // Alerts that name no object count too, as on the Overview.
  const entry = (context: string) => {
    const { data: rows, alerts } = asDemoContext(context, () => demoClusterProblems(""));
    return {
      context,
      reachable: true,
      counts: {
        error: rows.filter((r: Row) => r.summary.tone === "error").length + alerts.filter((a: Alert) => a.tone === "error").length,
        warn: rows.filter((r: Row) => r.summary.tone !== "error").length + alerts.filter((a: Alert) => a.tone !== "error").length,
      },
      problems: rows.slice(0, 20),
      alerts: alerts.slice(0, 5),
    };
  };
  return [
    ...[DEMO_PRIMARY, "shopkube-staging-us-east-1", "shopkube-prod-eu-west-1"].filter(demoHasContext).map(entry),
    ...Object.entries(DEMO_UNREACHABLE).filter(([context]) => demoHasContext(context)).map(([context, error]) => ({ context, reachable: false, error, counts: { error: 0, warn: 0 }, problems: [] })),
  ];
}

/** A log line's time, `minutes` ago plus `seconds`. */
const logTime = (minutes: number, seconds = 0) => new Date(Date.now() - minutes * 60_000 + seconds * 1000).toISOString();

/**
 * GET /api/v1/namespaces/{ns}/pods/{name}/log. notification-svc can't
 * resolve the SMTP host its last change set, logs why and exits; a
 * container that never started has no logs, as the API server says.
 */
function demoPodLog(podName: string, previous: boolean): string {
  const spec = podSpecs().find((p) => p.name === podName);
  if (spec?.waitingReason && spec.waitingReason !== "CrashLoopBackOff") {
    throw new ApiError(400, "Bad Request", { error: "bad_request", message: `container in pod "${podName}" is waiting to start: ${spec.waitingReason}` });
  }
  if (spec?.waitingReason === "CrashLoopBackOff") {
    // Waiting to restart: the current logs are the last run's, and there is no previous one.
    if (previous) return "";
    return [
      `${logTime(3)} INFO  notification-svc 2.1.0 starting`,
      `${logTime(3, 1)} INFO  config: SMTP_HOST=smtp.mail.svc SMTP_PORT=25 QUEUE=notifications`,
      `${logTime(3, 1)} INFO  db: connected to postgres-primary.production.svc:5432`,
      `${logTime(3, 2)} INFO  queue: subscribed to notifications (3 consumers)`,
      `${logTime(3, 2)} INFO  smtp: connecting to smtp.mail.svc:25`,
      `${logTime(3, 7)} WARN  smtp: attempt 1 of 3 failed, retrying in 2s`,
      `${logTime(3, 11)} WARN  smtp: attempt 2 of 3 failed, retrying in 2s`,
      `${logTime(3, 15)} FATAL smtp: dial tcp: lookup smtp.mail.svc on 10.96.0.10:53: no such host`,
      "",
    ].join("\n");
  }
  const base = spec?.ageMinutes ? Math.min(spec.ageMinutes, 30) : 30;
  return [
    `${logTime(base)} [INFO]  Server started on :8080`,
    `${logTime(base, 1)} [INFO]  Connected to database`,
    `${logTime(base, 2)} [INFO]  Health check endpoint registered`,
    `${logTime(base, 4)} [DEBUG] Loading configuration from /etc/config`,
    `${logTime(base, 5)} [INFO]  TLS certificates loaded`,
    `${logTime(base, 9)} [INFO]  Ready to accept connections`,
    `${logTime(base - 1)} [INFO]  GET /healthz 200 1ms`,
    `${logTime(base - 2)} [INFO]  GET /api/v1/status 200 3ms`,
    `${logTime(base - 3)} [INFO]  POST /api/v1/process 201 12ms`,
    `${logTime(base - 4)} [WARN]  High memory usage: 78%`,
    `${logTime(base - 5)} [INFO]  GET /metrics 200 2ms`,
    `${logTime(base - 6)} [INFO]  Connection pool: 5/10 active`,
    "",
  ].join("\n");
}

/** Pod phase to xray status, as podPhaseToStatus in xray_handlers.go. */
function xrayPodStatus(p: DemoPodSpec): string {
  return p.phase === "Running" || p.phase === "Succeeded" ? "ok" : p.phase === "Pending" ? "warning" : "error";
}

/**
 * GET /api/v1/xray/namespaces/{ns}/{resource}/{name} and /api/v1/xray/{resource}/{name}
 * (api.XrayNode). Deployments get their ReplicaSet, pods and selecting
 * Services from the demo specs; other kinds return just the root node.
 */
function demoXray(barePath: string) {
  const parts = barePath.replace("/api/v1/xray/", "").split("/").map(decodeURIComponent);
  const namespaced = parts[0] === "namespaces";
  const namespace = namespaced ? parts[1]! : undefined;
  const resource = namespaced ? parts[2]! : parts[0]!;
  const name = namespaced ? parts[3]! : parts[1]!;
  const kind = resource.replace(/ies$/, "y").replace(/sses$/, "ss").replace(/s$/, "").replace(/^(.)/, (c) => c.toUpperCase())
    .replace(/^Statefulset$/, "StatefulSet").replace(/^Daemonset$/, "DaemonSet").replace(/^Replicaset$/, "ReplicaSet").replace(/^Cronjob$/, "CronJob");
  const root = { kind, name, ...(namespace ? { namespace } : {}), status: "ok", relationship: "self" };
  const dep = resource === "deployments" ? deploymentSpecs().find((d) => d.namespace === namespace && d.name === name) : undefined;
  if (!dep) return root;
  const rsName = replicaSetName(dep);
  const pods = podSpecs().filter((p) => p.namespace === dep.namespace && p.name.startsWith(`${rsName}-`));
  const podNodes = pods.map((p) => ({ kind: "Pod", name: p.name, namespace: p.namespace, status: xrayPodStatus(p), relationship: "owned" }));
  const services = SERVICE_SPECS
    .filter((svc) => svc.namespace === dep.namespace && Object.entries(svc.selector).every(([k, v]) => dep.labels[k] === v))
    .map((svc) => ({ kind: "Service", name: svc.name, namespace: svc.namespace, status: "ok", relationship: "selects" }));
  return {
    ...root,
    status: dep.readyReplicas < dep.replicas ? "warning" : "ok",
    children: [
      { kind: "ReplicaSet", name: rsName, namespace: dep.namespace, status: "ok", relationship: "owned", children: podNodes },
      ...services,
    ],
  };
}

const EXACT_ROUTES: ReadonlyMap<string, () => unknown> = new Map<string, () => unknown>([
  ["/healthz", () => ({ status: "ok" })],
  ["/api/v1/cluster/reach", () => envelope({ reachable: true, version: DEMO_KUBERNETES_VERSION })],
  ["/api/v1/namespaces", () => envelope(demoNamespaces())],
  ["/api/v1/nodes", () => envelope(demoNodes())],
  ["/api/v1/events", () => envelope(demoEvents())],

  ["/api/v1/dashboard/summary", () => envelope(demoDashboardSummary())],
  ["/api/v1/rightsizing", () => demoRightsizing(demoPodOwner)],

  // rbac.RoleInfo / rbac.RoleBindingInfo: flat objects, not Kubernetes metadata.
  ["/api/v1/rbac/roles", () => envelope(demoRBACRoles())],
  ["/api/v1/rbac/bindings", () => envelope(demoRBACBindings())],

  // Cluster-wide resource lists
  ["/api/v1/pods", () => envelope(demoPods())],
  ["/api/v1/deployments", () => envelope(demoDeployments())],
  ["/api/v1/services", () => envelope(demoServices())],
  ["/api/v1/configmaps", () => envelope(demoConfigMaps())],
  ["/api/v1/secrets", () => envelope(demoSecrets())],
  ["/api/v1/ingresses", () => envelope(demoIngresses())],
  ["/api/v1/endpoints", () => envelope(demoEndpoints())],
  ["/api/v1/endpointslices", () => envelope(demoEndpointSlices())],
  ["/api/v1/leases", () => envelope(demoLeases())],
  ["/api/v1/ingressclasses", () => envelope(demoIngressClasses())],
  ["/api/v1/statefulsets", () => envelope(demoStatefulSets())],
  ["/api/v1/daemonsets", () => envelope(demoDaemonSets())],
  ["/api/v1/jobs", () => envelope(demoJobs())],
  ["/api/v1/cronjobs", () => envelope(demoCronJobs())],
  ["/api/v1/replicasets", () => envelope(demoReplicaSets())],
  ["/api/v1/clusterroles", () => envelope(demoClusterRoles())],
  ["/api/v1/clusterrolebindings", () => envelope(demoClusterRoleBindings())],
  ["/api/v1/persistentvolumes", () => envelope(demoPVs())],
  ["/api/v1/persistentvolumeclaims", () => envelope(demoPVCs())],
  ["/api/v1/storageclasses", () => envelope(demoStorageClasses())],
  ["/api/v1/serviceaccounts", () => envelope(demoServiceAccounts())],
  ["/api/v1/roles", () => envelope(demoRoles())],
  ["/api/v1/rolebindings", () => envelope(demoRoleBindings())],
  // Metrics - hooks unwrap via res.data, so must be enveloped
  ["/api/v1/metrics/cluster", () => envelope(demoClusterMetrics())],
  ["/api/v1/metrics/alerts", () => envelope(demoAlerts())],
  // Cluster info & discovery - hook unwraps via res.data
  ["/api/v1/cluster/info", () => envelope({
    kubernetesVersion: DEMO_KUBERNETES_VERSION,
    gitVersion: `${DEMO_KUBERNETES_VERSION}-eks-1234abc`,
    platform: "linux/amd64",
    provider: "eks",
    providerDisplayName: "Amazon EKS",
    isOpenShift: false,
    hasMetricsServer: true,
    hasPrometheus: true,
    hasIstio: false,
    hasCertManager: true,
    hasArgoCD: true,
    hasKnative: false,
    hasFluxCD: false,
    hasCrossplane: false,
    hasPulumi: false,
    hasTerraform: false,
    hasACK: false,
    hasASO: false,
    hasKCC: false,
    hasVelero: false,
    hasGatewayAPI: true,
    hasOPA: false,
    hasKyverno: true,
    hasVPA: false,
    hasLeases: true,
    hasKEDA: false,
    supportsProjects: false,
    supportsRoutes: false,
    supportsDeploymentConfigs: false,
    nodeCount: 3,
    namespaceCount: NAMESPACES.length,
    supportsBuildConfigs: false,
    supportsImageStreams: false,
    availableApiGroups: ["", "apps", "batch", "networking.k8s.io", "storage.k8s.io", "rbac.authorization.k8s.io", "autoscaling", "policy", "apiextensions.k8s.io", "admissionregistration.k8s.io", "scheduling.k8s.io", "coordination.k8s.io", "discovery.k8s.io", "flowcontrol.apiserver.k8s.io", "node.k8s.io", "certificates.k8s.io", "events.k8s.io", "gateway.networking.k8s.io", "metrics.k8s.io", "monitoring.coreos.com", "cert-manager.io", "argoproj.io", "kyverno.io", "snapshot.storage.k8s.io"],
    detectedAt: new Date().toISOString(),
    localShellEnabled: false,
  })],
  ["/api/v1/resources", () => envelope([
    { name: "pods", singularName: "pod", namespaced: true, kind: "Pod", group: "", version: "v1" },
    { name: "deployments", singularName: "deployment", namespaced: true, kind: "Deployment", group: "apps", version: "v1" },
    { name: "services", singularName: "service", namespaced: true, kind: "Service", group: "", version: "v1" },
    { name: "configmaps", singularName: "configmap", namespaced: true, kind: "ConfigMap", group: "", version: "v1" },
    { name: "secrets", singularName: "secret", namespaced: true, kind: "Secret", group: "", version: "v1" },
    { name: "ingresses", singularName: "ingress", namespaced: true, kind: "Ingress", group: "networking.k8s.io", version: "v1" },
    { name: "statefulsets", singularName: "statefulset", namespaced: true, kind: "StatefulSet", group: "apps", version: "v1" },
    { name: "daemonsets", singularName: "daemonset", namespaced: true, kind: "DaemonSet", group: "apps", version: "v1" },
    { name: "jobs", singularName: "job", namespaced: true, kind: "Job", group: "batch", version: "v1" },
    { name: "cronjobs", singularName: "cronjob", namespaced: true, kind: "CronJob", group: "batch", version: "v1" },
    { name: "replicasets", singularName: "replicaset", namespaced: true, kind: "ReplicaSet", group: "apps", version: "v1" },
    { name: "nodes", singularName: "node", namespaced: false, kind: "Node", group: "", version: "v1" },
    { name: "namespaces", singularName: "namespace", namespaced: false, kind: "Namespace", group: "", version: "v1" },
    { name: "persistentvolumes", singularName: "persistentvolume", namespaced: false, kind: "PersistentVolume", group: "", version: "v1" },
    { name: "persistentvolumeclaims", singularName: "persistentvolumeclaim", namespaced: true, kind: "PersistentVolumeClaim", group: "", version: "v1" },
    { name: "storageclasses", singularName: "storageclass", namespaced: false, kind: "StorageClass", group: "storage.k8s.io", version: "v1" },
    { name: "networkpolicies", singularName: "networkpolicy", namespaced: true, kind: "NetworkPolicy", group: "networking.k8s.io", version: "v1" },
    { name: "roles", singularName: "role", namespaced: true, kind: "Role", group: "rbac.authorization.k8s.io", version: "v1" },
    { name: "rolebindings", singularName: "rolebinding", namespaced: true, kind: "RoleBinding", group: "rbac.authorization.k8s.io", version: "v1" },
    { name: "clusterroles", singularName: "clusterrole", namespaced: false, kind: "ClusterRole", group: "rbac.authorization.k8s.io", version: "v1" },
    { name: "clusterrolebindings", singularName: "clusterrolebinding", namespaced: false, kind: "ClusterRoleBinding", group: "rbac.authorization.k8s.io", version: "v1" },
    { name: "serviceaccounts", singularName: "serviceaccount", namespaced: true, kind: "ServiceAccount", group: "", version: "v1" },
  ])],
  // What discovery serves, with each group's resources, as the server's handleListAPIGroups.
  ["/api/v1/resources/groups", () => envelope(demoDiscovery())],
  // Helm - api.HelmRelease: revision is a string, app_version is snake_case,
  // updated is RFC 3339. The hook normalizes these.
  ["/api/v1/helm/releases", () => envelope([
    helmRelease("ingress-nginx", "ingress-nginx", "ingress-nginx-4.12.0", "1.12.0", 3, 30240),
    // Its last upgrade rolled out Grafana 12.4.0 (demoChanges).
    helmRelease("prometheus", "monitoring", "kube-prometheus-stack-67.8.0", "v3.2.1", 5, 190),
    helmRelease("cert-manager", "cert-manager", "cert-manager-v1.16.3", "v1.16.3", 2, 43200),
    helmRelease("argocd", "argocd", "argo-cd-7.8.4", "v2.14.2", 4, 15120),
    helmRelease("kyverno", "kyverno", "kyverno-3.3.4", "v1.13.2", 3, 25920),
    helmRelease("metrics-server", "kube-system", "metrics-server-3.12.2", "0.7.2", 2, 43200),
  ])],
  // Fleet - api.FleetHealthResponse. The current cluster's counts come from the demo specs.
  ["/api/v1/fleet/health", () => envelope(demoFleetHealth())],
  // Port-forwards - hook expects APIEnvelope
  ["/api/v1/portforwards", () => envelope([])],
  ["/api/v1/portforwards/ended", () => envelope([])],

  ["/api/v1/settings", () => envelope({
    is_local: true,
    editable: true,
    settings: [
      demoSetting("log_level", "Log level", "Minimum severity written to the server log", "Diagnostics", "string", "info", "info"),
      demoSetting("prometheus_url", "Prometheus URL", "Prometheus server used for metric history. Leave empty to use metrics-server.", "Integrations", "string", "http://prometheus.monitoring.svc:9090", "", true),
      demoSetting("alert_webhook_enabled", "Webhook alerts", "Send drift alerts to the webhook URL", "Alerting", "bool", false, false),
      demoSetting("alert_webhook_url", "Webhook URL", "URL that receives alert payloads as JSON POST requests", "Alerting", "string", "", ""),
      demoSetting("alert_slack_enabled", "Slack alerts", "Send drift alerts to Slack", "Alerting", "bool", true, false),
      demoSetting("alert_slack_webhook_url", "Slack webhook URL", "Slack incoming webhook URL", "Alerting", "string", "https://hooks.slack.com/services/T0000/B0000/XXXX", ""),
    ],
  })],

  // Pulse over the last 30 minutes, counted from EVENT_SPECS by last-seen time.
  ["/api/v1/pulse", () => envelope({
    timeWindowMinutes: 30,
    counts: { podsCreated: 1, podsDeleted: 0, podsFailed: 0, podsRestarted: 1, deploymentsChanged: 0, scalingEvents: 0, warningEvents: 4, normalEvents: 2, totalEvents: 6 },
    topEvents: [
      { type: "Warning", reason: "Unhealthy", message: "Readiness probe failed: HTTP probe failed with statuscode: 503", object: "Pod/notification-svc-8f7e6d5c4-kl012", namespace: "production", count: 28, lastSeen: ago(5) },
      { type: "Warning", reason: "BackOff", message: "Back-off restarting failed container notification-svc in pod notification-svc-8f7e6d5c4-kl012_production", object: "Pod/notification-svc-8f7e6d5c4-kl012", namespace: "production", count: 14, lastSeen: ago(5) },
      { type: "Warning", reason: "Failed", message: "Error: ImagePullBackOff", object: "Pod/ml-pipeline-runner-qr901", namespace: "staging", count: 12, lastSeen: ago(5) },
      { type: "Warning", reason: "Failed", message: "Failed to pull image \"company/ml-pipeline:0.9.1\": rpc error: code = NotFound desc = failed to pull and unpack image", object: "Pod/ml-pipeline-runner-qr901", namespace: "staging", count: 6, lastSeen: ago(5) },
      { type: "Normal", reason: "NoPods", message: "No matching pods found", object: "Endpoint/notification-svc", namespace: "production", count: 3, lastSeen: ago(30) },
      { type: "Normal", reason: "Pulling", message: "Pulling image \"company/search-indexer:0.1.0-alpha\"", object: "Pod/search-indexer-3e4f5a6b7-f7h8z", namespace: "dev", count: 1, lastSeen: ago(5) },
    ],
    namespaceActivity: [
      { namespace: "production", events: 3, warnings: 2 },
      { namespace: "staging", events: 2, warnings: 2 },
      { namespace: "dev", events: 1, warnings: 0 },
    ],
    warningRate: 0.13, // warnings per minute: 4 / 30
    hotspots: [
      { kind: "Pod", name: "notification-svc-8f7e6d5c4-kl012", namespace: "production", events: 2, warnings: 2 },
      { kind: "Pod", name: "ml-pipeline-runner-qr901", namespace: "staging", events: 2, warnings: 2 },
    ],
    generatedAt: new Date().toISOString(),
  })],

  ["/api/v1/authz/whoami", () => envelope({
    user: "demo-user",
    groups: ["system:authenticated"],
    authMode: "demo",
    // As useWhoAmI answers in demo mode.
    isAdmin: true,
  })],
  ["/api/v1/authz/identity", () => envelope(DEMO_IDENTITY)],
  ["/api/v1/authz/can-i", () => envelope({ allowed: true })],

  ["/api/v1/customresourcedefinitions", () => envelope(demoCRDs())],

  ["/api/v1/schema/api-groups", () => envelope([
    { name: "", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "pods", kind: "Pod", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["po"] },
      { name: "services", kind: "Service", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["svc"] },
      { name: "configmaps", kind: "ConfigMap", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["cm"] },
      { name: "secrets", kind: "Secret", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "serviceaccounts", kind: "ServiceAccount", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["sa"] },
      { name: "endpoints", kind: "Endpoints", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["ep"] },
      { name: "events", kind: "Event", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["ev"] },
      { name: "namespaces", kind: "Namespace", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["ns"] },
      { name: "nodes", kind: "Node", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["no"] },
      { name: "persistentvolumeclaims", kind: "PersistentVolumeClaim", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["pvc"] },
      { name: "persistentvolumes", kind: "PersistentVolume", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["pv"] },
      { name: "replicationcontrollers", kind: "ReplicationController", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["rc"] },
      { name: "resourcequotas", kind: "ResourceQuota", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["quota"] },
      { name: "limitranges", kind: "LimitRange", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["limits"] },
      { name: "podtemplates", kind: "PodTemplate", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "componentstatuses", kind: "ComponentStatus", namespaced: false, verbs: ["get", "list"], shortNames: ["cs"] },
    ] },
    { name: "apps", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "deployments", kind: "Deployment", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["deploy"] },
      { name: "statefulsets", kind: "StatefulSet", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["sts"] },
      { name: "daemonsets", kind: "DaemonSet", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["ds"] },
      { name: "replicasets", kind: "ReplicaSet", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["rs"] },
      { name: "controllerrevisions", kind: "ControllerRevision", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
    ] },
    { name: "batch", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "jobs", kind: "Job", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "cronjobs", kind: "CronJob", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["cj"] },
    ] },
    { name: "networking.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "ingresses", kind: "Ingress", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["ing"] },
      { name: "ingressclasses", kind: "IngressClass", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "networkpolicies", kind: "NetworkPolicy", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["netpol"] },
    ] },
    // v1beta1 for VolumeAttributesClass, which the upgrade check finds (demo-data/upgrade.ts).
    { name: "storage.k8s.io", preferredVersion: "v1", versions: ["v1", "v1beta1"], resources: [
      { name: "storageclasses", kind: "StorageClass", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["sc"] },
      { name: "volumeattachments", kind: "VolumeAttachment", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "csidrivers", kind: "CSIDriver", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "csinodes", kind: "CSINode", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "csistoragecapacities", kind: "CSIStorageCapacity", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
    ] },
    { name: "rbac.authorization.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "roles", kind: "Role", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "rolebindings", kind: "RoleBinding", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "clusterroles", kind: "ClusterRole", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "clusterrolebindings", kind: "ClusterRoleBinding", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
    ] },
    { name: "autoscaling", preferredVersion: "v2", versions: ["v2", "v1"], resources: [
      { name: "horizontalpodautoscalers", kind: "HorizontalPodAutoscaler", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["hpa"] },
    ] },
    { name: "autoscaling.k8s.io", preferredVersion: "v1", versions: ["v1", "v1beta2"], resources: [
      { name: "verticalpodautoscalers", kind: "VerticalPodAutoscaler", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["vpa"] },
      { name: "verticalpodautoscalercheckpoints", kind: "VerticalPodAutoscalerCheckpoint", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["vpacheckpoint"] },
    ] },
    { name: "policy", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "poddisruptionbudgets", kind: "PodDisruptionBudget", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["pdb"] },
    ] },
    { name: "apiregistration.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "apiservices", kind: "APIService", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
    ] },
    { name: "apiextensions.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "customresourcedefinitions", kind: "CustomResourceDefinition", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["crd", "crds"] },
    ] },
    { name: "admissionregistration.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "mutatingwebhookconfigurations", kind: "MutatingWebhookConfiguration", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "validatingwebhookconfigurations", kind: "ValidatingWebhookConfiguration", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "validatingadmissionpolicies", kind: "ValidatingAdmissionPolicy", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "validatingadmissionpolicybindings", kind: "ValidatingAdmissionPolicyBinding", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
    ] },
    { name: "scheduling.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "priorityclasses", kind: "PriorityClass", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["pc"] },
    ] },
    { name: "coordination.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "leases", kind: "Lease", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
    ] },
    { name: "discovery.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "endpointslices", kind: "EndpointSlice", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
    ] },
    { name: "flowcontrol.apiserver.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "flowschemas", kind: "FlowSchema", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "prioritylevelconfigurations", kind: "PriorityLevelConfiguration", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
    ] },
    { name: "node.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "runtimeclasses", kind: "RuntimeClass", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
    ] },
    { name: "certificates.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "certificatesigningrequests", kind: "CertificateSigningRequest", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["csr"] },
    ] },
    { name: "events.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "events", kind: "Event", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["ev"] },
    ] },
    { name: "gateway.networking.k8s.io", preferredVersion: "v1", versions: ["v1", "v1beta1"], resources: [
      { name: "gateways", kind: "Gateway", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["gtw"] },
      { name: "gatewayclasses", kind: "GatewayClass", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "httproutes", kind: "HTTPRoute", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "grpcroutes", kind: "GRPCRoute", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "referencegrants", kind: "ReferenceGrant", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
    ] },
    { name: "metrics.k8s.io", preferredVersion: "v1beta1", versions: ["v1beta1"], resources: [
      { name: "nodes", kind: "NodeMetrics", namespaced: false, verbs: ["get", "list"] },
      { name: "pods", kind: "PodMetrics", namespaced: true, verbs: ["get", "list"] },
    ] },
    { name: "monitoring.coreos.com", preferredVersion: "v1", versions: ["v1", "v1alpha1"], resources: [
      { name: "prometheuses", kind: "Prometheus", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "prometheusrules", kind: "PrometheusRule", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "servicemonitors", kind: "ServiceMonitor", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["smon"] },
      { name: "podmonitors", kind: "PodMonitor", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "alertmanagers", kind: "Alertmanager", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "alertmanagerconfigs", kind: "AlertmanagerConfig", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "thanosrulers", kind: "ThanosRuler", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "scrapeconfigs", kind: "ScrapeConfig", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "probes", kind: "Probe", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
    ] },
    { name: "cert-manager.io", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "certificates", kind: "Certificate", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["cert", "certs"] },
      { name: "certificaterequests", kind: "CertificateRequest", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["cr", "crs"] },
      { name: "issuers", kind: "Issuer", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "clusterissuers", kind: "ClusterIssuer", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
    ] },
    { name: "acme.cert-manager.io", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "orders", kind: "Order", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
      { name: "challenges", kind: "Challenge", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
    ] },
    { name: "argoproj.io", preferredVersion: "v1alpha1", versions: ["v1alpha1"], resources: [
      { name: "applications", kind: "Application", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["app", "apps"] },
      { name: "applicationsets", kind: "ApplicationSet", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["appset", "appsets"] },
      { name: "appprojects", kind: "AppProject", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"] },
    ] },
    { name: "kyverno.io", preferredVersion: "v1", versions: ["v1", "v2beta1"], resources: [
      { name: "clusterpolicies", kind: "ClusterPolicy", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["cpol"] },
      { name: "policies", kind: "Policy", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["pol"] },
    ] },
    { name: "wgpolicyk8s.io", preferredVersion: "v1alpha2", versions: ["v1alpha2"], resources: [
      { name: "policyreports", kind: "PolicyReport", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["polr"] },
      { name: "clusterpolicyreports", kind: "ClusterPolicyReport", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["cpolr"] },
    ] },
    { name: "snapshot.storage.k8s.io", preferredVersion: "v1", versions: ["v1"], resources: [
      { name: "volumesnapshots", kind: "VolumeSnapshot", namespaced: true, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["vs"] },
      { name: "volumesnapshotclasses", kind: "VolumeSnapshotClass", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["vsclass"] },
      { name: "volumesnapshotcontents", kind: "VolumeSnapshotContent", namespaced: false, verbs: ["create", "delete", "get", "list", "patch", "update", "watch"], shortNames: ["vsc"] },
    ] },
  ])],

  ...allDomainRoutes,
]);

/**
 * Map of namespace-scoped resource kinds to their data-producing functions.
 * Used inside `getDemoResponse` for the `/api/v1/namespaces/{ns}/{kind}` pattern.
 */
const NAMESPACED_ROUTES: ReadonlyMap<string, (ns: string) => unknown> = new Map<string, (ns: string) => unknown>([
  ["pods", (ns) => envelope(demoPods(ns))],
  ["deployments", (ns) => envelope(demoDeployments(ns))],
  ["services", (ns) => envelope(demoServices(ns))],
  ["events", (ns) => envelope(demoEvents(ns))],
  ["configmaps", (ns) => envelope(demoConfigMaps(ns))],
  ["secrets", (ns) => envelope(demoSecrets(ns))],
  ["ingresses", (ns) => envelope(demoIngresses(ns))],
  ["endpoints", (ns) => envelope(demoEndpoints(ns))],
  ["endpointslices", (ns) => envelope(demoEndpointSlices(ns))],
  ["leases", (ns) => envelope(demoLeases(ns))],
  ["persistentvolumeclaims", (ns) => envelope(demoPVCs(ns))],
  ["roles", (ns) => envelope(demoRoles(ns))],
  ["rolebindings", (ns) => envelope(demoRoleBindings(ns))],
  ["serviceaccounts", (ns) => envelope(demoServiceAccounts(ns))],
  // Additional resource kinds apps often request
  ["statefulsets", (ns) => envelope(demoStatefulSets(ns))],
  ["daemonsets", (ns) => envelope(demoDaemonSets(ns))],
  ["jobs", (ns) => envelope(demoJobs(ns))],
  ["cronjobs", (ns) => envelope(demoCronJobs(ns))],
  ["replicasets", (ns) => envelope(demoReplicaSets(ns))],
  ["networkpolicies", () => envelope([])],
  ["horizontalpodautoscalers", () => envelope([])],
  ["poddisruptionbudgets", () => envelope([])],
  ["resourcequotas", () => envelope([])],
  ["limitranges", () => envelope([])],

  ...allDomainNamespacedRoutes,
]);

/**
 * Return a mock API response for a given path and options.
 *
 * Used exclusively in demo mode to simulate a real Kubernetes backend.
 * Route resolution is O(1) for exact-match paths thanks to the `EXACT_ROUTES` map.
 *
 * @template T - Expected response type (cast from the mock data).
 * @param path - The API path (e.g. `/api/v1/namespaces/default/pods`).
 * @param options - Optional request options (method, body).
 */
export function getDemoResponse<T>(path: string, options?: DemoRequestOptions): T {
  // Small simulated delay handled by the caller; here we just return data.

  const method = (options?.method ?? "GET").toUpperCase();

  // Strip query-string so hooks that bake params into the URL (e.g.
  // `/api/v1/timeline?window=1h`) still match their EXACT_ROUTES key.
  const barePath = path.split("?")[0]!;
  const queryString = path.includes("?") ? path.slice(path.indexOf("?") + 1) : "";

  // A demo cluster that is down answers nothing, as a real one: the server's 502.
  const down = demoClusterDown(barePath);
  if (down) throw new ApiError(502, "Bad Gateway", { error: "cluster_unreachable", message: `Get "https://${demoContext()}.example:6443/api": ${down}` });

  // Demo data is static so identical paths always produce identical output.
  // Caching the assembled response avoids rebuilding object graphs on every
  // poll cycle. React Query's structuralSharing finds identical references
  // and skips re-renders entirely.
  // Cache key includes query string for filtered requests (events, labelSelector),
  // and the cluster, whose objects differ.
  const cacheKey = `resp:${demoContext()}:${path}`;
  // Leases are renewed all the time; a kept answer would show them expiring.
  const keep = !/\/leases(\/|$)/.test(barePath);
  if (method === "GET" && keep) {
    const cached = _demoCache.get(cacheKey);
    if (cached !== undefined) return cached as T;
  }

  const result = _getDemoResponseInner<T>(barePath, method, options, queryString);

  // Cache GET responses for future calls.
  if (method === "GET" && keep && result !== undefined) {
    _demoCache.set(cacheKey, result);
  }

  return result;
}

/** Demo clusters that answer no request, and what the server would say about each. */
const DEMO_DOWN: Record<string, string> = {
  "shopkube-dev-local": "the cluster didn't answer",
  "corp-aks-westeurope": "not signed in yet",
};

/**
 * getDemoResponse for a request that names its cluster (a row of a list
 * that shows several): that cluster's objects, or the error the server
 * gives for a cluster that doesn't answer.
 */
export function getDemoResponseOf<T>(cluster: string, path: string, options?: DemoRequestOptions): T {
  const down = DEMO_DOWN[cluster];
  if (down) throw new ApiError(502, "Bad Gateway", { error: "api_unreachable", message: `${cluster}: ${down}` });
  return asDemoContext(cluster, () => getDemoResponse<T>(path, options));
}

/** Inner response resolver - separated to keep caching logic clean. */
function _getDemoResponseInner<T>(barePath: string, method: string, options?: DemoRequestOptions, queryString = ""): T {

  if (barePath === "/api/v1/timeline") return envelope(demoTimeline(new URLSearchParams(queryString))) as T;
  const clusterSettings = demoClusterSettings(barePath, method, options?.body);
  if (clusterSettings !== undefined) {
    // The next read answers with what was just saved.
    if (method !== "GET") _demoCache.clear();
    return clusterSettings as T;
  }
  if (barePath === "/api/v1/metrics/history") return envelope(demoUsageHistory(new URLSearchParams(queryString))) as T;
  const disconnect = /^\/api\/v1\/connect\/clusters\/([^/]+)$/.exec(barePath);
  if (disconnect && method === "DELETE") {
    const removed = demoRemoveContext(decodeURIComponent(disconnect[1]!));
    // Every list of clusters leaves it out from the next read.
    _demoCache.clear();
    return removed as T;
  }
  const drift = demoDrift(barePath, method, queryString, options?.body);
  if (drift) {
    // The next read answers with what changed.
    if (drift.changed) for (const key of [..._demoCache.keys()]) if (key.includes("/api/v1/drift/")) _demoCache.delete(key);
    return envelope(drift.data) as T;
  }

  if (barePath === "/api/v1/events") {
    const params = new URLSearchParams(queryString);
    return envelope(demoEvents(params.get("namespace") ?? undefined, {
      involvedName: params.get("involvedName") ?? undefined,
      involvedKind: params.get("involvedKind") ?? undefined,
      includeOwned: params.get("includeOwned") === "true",
    })) as T;
  }

  // Namespaced pods with labelSelector: filter by label match
  if (queryString) {
    const params = new URLSearchParams(queryString);
    const labelSelector = params.get("labelSelector");
    if (labelSelector && barePath.match(/^\/api\/v1\/namespaces\/[^/]+\/pods$/)) {
      const ns = extractNamespace(barePath) ?? "";
      const pods = demoPods(ns) as Array<{ metadata: { labels?: Record<string, string> } }>;
      const selectorParts = labelSelector.split(",").map((s) => {
        const [key, value] = s.split("=");
        return { key: key ?? "", value: value ?? "" };
      });
      const filtered = pods.filter((pod) =>
        selectorParts.every(({ key, value }) => pod.metadata.labels?.[key] === value),
      );
      // Fall back to all pods if no match (avoids empty deployment overview)
      return envelope(filtered.length > 0 ? filtered : pods.slice(0, 3)) as T;
    }
  }


  // Pages that filter on the server get their query applied.
  if (barePath === "/api/v1/certificates" && queryString) return demoCertificatesFor(queryString) as T;
  if (barePath === "/api/v1/vulnerabilities" && queryString) return demoVulnerabilitiesFor(queryString) as T;
  if (barePath === "/api/v1/audit/events" && queryString) return demoAuditEventsFor(queryString) as T;
  if (barePath === "/api/v1/policy/violations" && queryString) return demoPolicyViolationsFor(queryString) as T;
  if (barePath === "/api/v1/images" && queryString) return demoImagesFor(queryString) as T;

  if (barePath === "/api/v1/helm/repos" && queryString) {
    const chart = new URLSearchParams(queryString).get("chart");
    if (chart) return envelope(demoHelmReposWithChart(chart)) as T;
  }
  {
    const helm = demoHelmChartRoute<T>(barePath, method, new URLSearchParams(queryString), options);
    if (helm !== undefined) return helm;
  }

  // The kubelet's volume stats for one claim, as the demo's Prometheus has them.
  if (barePath === "/api/v1/metrics/query" && method === "POST") {
    const used = demoVolumeUsed(String((options?.body as { query?: string } | undefined)?.query ?? ""));
    if (used !== undefined) return used as T;
  }

  const exactHandler = EXACT_ROUTES.get(barePath);
  if (exactHandler) {
    return exactHandler() as T;
  }

  // Distributed tracing prefix routes

  // CLI tools sub-routes: scan, detail, refresh, recommendations

  if (barePath.startsWith("/api/v1/xray/")) {
    return envelope(demoXray(barePath)) as T;
  }

  if (barePath.startsWith("/api/v1/schema/")) {
    const schemaParts = barePath.replace("/api/v1/schema/", "").split("/");
    const [schemaGroup = "apps", schemaVersion = "v1", schemaResource = "deployments"] = schemaParts;
    const kind = schemaResource.replace(/ies$/, "y").replace(/ses$/, "s").replace(/s$/, "").replace(/^(.)/, (c) => c.toUpperCase());
    const schemaMap: Record<string, { scope: string; description: string; properties: { name: string; type: string; required: boolean; description: string; properties?: { name: string; type: string; required: boolean; description: string }[] }[] }> = {
      deployments: { scope: "Namespaced", description: "Deployment enables declarative updates for Pods and ReplicaSets.", properties: [
        { name: "metadata", type: "object", required: true, description: "Standard object metadata" },
        { name: "spec", type: "object", required: true, description: "Specification of the desired behavior of the Deployment", properties: [
          { name: "replicas", type: "integer", required: false, description: "Number of desired pods" },
          { name: "selector", type: "object", required: true, description: "Label selector for pods" },
          { name: "template", type: "object", required: true, description: "Template describes the pods that will be created" },
          { name: "strategy", type: "object", required: false, description: "The deployment strategy to replace existing pods with new ones" },
          { name: "minReadySeconds", type: "integer", required: false, description: "Minimum seconds for a newly created pod to be ready" },
          { name: "revisionHistoryLimit", type: "integer", required: false, description: "Number of old ReplicaSets to retain" },
          { name: "progressDeadlineSeconds", type: "integer", required: false, description: "Maximum time for a deployment to make progress" },
          { name: "paused", type: "boolean", required: false, description: "Indicates that the deployment is paused" },
        ] },
        { name: "status", type: "object", required: false, description: "Most recently observed status of the Deployment", properties: [
          { name: "replicas", type: "integer", required: false, description: "Total number of non-terminated pods" },
          { name: "readyReplicas", type: "integer", required: false, description: "Number of pods with a Ready condition" },
          { name: "availableReplicas", type: "integer", required: false, description: "Number of available pods" },
          { name: "unavailableReplicas", type: "integer", required: false, description: "Number of unavailable pods" },
          { name: "conditions", type: "array", required: false, description: "Represents the latest observations of a deployment's state" },
          { name: "observedGeneration", type: "integer", required: false, description: "The generation observed by the controller" },
        ] },
      ] },
      pods: { scope: "Namespaced", description: "Pod is a collection of containers that can run on a host.", properties: [
        { name: "metadata", type: "object", required: true, description: "Standard object metadata" },
        { name: "spec", type: "object", required: true, description: "Specification of the desired behavior of the pod", properties: [
          { name: "containers", type: "array", required: true, description: "List of containers belonging to the pod" },
          { name: "initContainers", type: "array", required: false, description: "List of initialization containers" },
          { name: "volumes", type: "array", required: false, description: "List of volumes that can be mounted by containers" },
          { name: "restartPolicy", type: "string", required: false, description: "Restart policy for all containers (Always, OnFailure, Never)" },
          { name: "serviceAccountName", type: "string", required: false, description: "Name of the ServiceAccount to use" },
          { name: "nodeSelector", type: "object", required: false, description: "Selector for node scheduling" },
          { name: "tolerations", type: "array", required: false, description: "Pod tolerations for node taints" },
          { name: "affinity", type: "object", required: false, description: "Scheduling constraints for the pod" },
          { name: "dnsPolicy", type: "string", required: false, description: "DNS policy for the pod" },
          { name: "securityContext", type: "object", required: false, description: "Pod-level security attributes" },
          { name: "terminationGracePeriodSeconds", type: "integer", required: false, description: "Duration in seconds for graceful termination" },
        ] },
        { name: "status", type: "object", required: false, description: "Most recently observed status of the pod", properties: [
          { name: "phase", type: "string", required: false, description: "Current condition of the pod (Pending, Running, Succeeded, Failed, Unknown)" },
          { name: "conditions", type: "array", required: false, description: "Current service state of the pod" },
          { name: "containerStatuses", type: "array", required: false, description: "Details about each container's status" },
          { name: "podIP", type: "string", required: false, description: "Primary IP address allocated to the pod" },
          { name: "hostIP", type: "string", required: false, description: "IP address of the host to which the pod is assigned" },
          { name: "startTime", type: "string", required: false, description: "When the pod was accepted by the system" },
        ] },
      ] },
      services: { scope: "Namespaced", description: "Service is an abstraction which defines a logical set of Pods and a policy for accessing them.", properties: [
        { name: "metadata", type: "object", required: true, description: "Standard object metadata" },
        { name: "spec", type: "object", required: true, description: "Specification of the desired behavior of the service", properties: [
          { name: "type", type: "string", required: false, description: "Type of service (ClusterIP, NodePort, LoadBalancer, ExternalName)" },
          { name: "selector", type: "object", required: false, description: "Route traffic to pods matching these labels" },
          { name: "ports", type: "array", required: false, description: "List of ports exposed by the service" },
          { name: "clusterIP", type: "string", required: false, description: "IP address of the service" },
          { name: "sessionAffinity", type: "string", required: false, description: "Session affinity policy (None, ClientIP)" },
          { name: "loadBalancerIP", type: "string", required: false, description: "IP to request for LoadBalancer type" },
          { name: "externalTrafficPolicy", type: "string", required: false, description: "External traffic routing policy" },
        ] },
        { name: "status", type: "object", required: false, description: "Most recently observed status of the service" },
      ] },
      certificates: { scope: "Namespaced", description: "Certificate is a namespaced resource for requesting X.509 certificates from an Issuer or ClusterIssuer.", properties: [
        { name: "metadata", type: "object", required: true, description: "Standard object metadata" },
        { name: "spec", type: "object", required: true, description: "Desired state of the Certificate resource", properties: [
          { name: "secretName", type: "string", required: true, description: "Name of the Secret where the certificate will be stored" },
          { name: "issuerRef", type: "object", required: true, description: "Reference to the issuer responsible for issuing the certificate" },
          { name: "commonName", type: "string", required: false, description: "Common name for the certificate" },
          { name: "dnsNames", type: "array", required: false, description: "DNS subject alternative names for the certificate" },
          { name: "duration", type: "string", required: false, description: "Requested certificate duration (e.g., 2160h)" },
          { name: "renewBefore", type: "string", required: false, description: "Time before expiry to attempt renewal" },
          { name: "privateKey", type: "object", required: false, description: "Private key configuration" },
          { name: "usages", type: "array", required: false, description: "List of key usages" },
        ] },
        { name: "status", type: "object", required: false, description: "Status of the Certificate", properties: [
          { name: "conditions", type: "array", required: false, description: "Current conditions of the certificate" },
          { name: "notAfter", type: "string", required: false, description: "Expiration time of the certificate" },
          { name: "notBefore", type: "string", required: false, description: "Not valid before time" },
          { name: "renewalTime", type: "string", required: false, description: "Time at which cert-manager will begin trying to renew" },
        ] },
      ] },
      applications: { scope: "Namespaced", description: "Application is a definition of an ArgoCD application source and destination.", properties: [
        { name: "metadata", type: "object", required: true, description: "Standard object metadata" },
        { name: "spec", type: "object", required: true, description: "ApplicationSpec represents desired application state", properties: [
          { name: "source", type: "object", required: true, description: "Source is a reference to the location of the application manifests" },
          { name: "destination", type: "object", required: true, description: "Destination overrides the kubernetes server and namespace" },
          { name: "project", type: "string", required: true, description: "Project is a reference to the project this application belongs to" },
          { name: "syncPolicy", type: "object", required: false, description: "SyncPolicy controls when and how a sync will be performed" },
          { name: "ignoreDifferences", type: "array", required: false, description: "Resources and fields to ignore during comparison" },
        ] },
        { name: "status", type: "object", required: false, description: "ApplicationStatus contains status information", properties: [
          { name: "sync", type: "object", required: false, description: "Sync contains information about the sync status" },
          { name: "health", type: "object", required: false, description: "Health contains information about the application's health" },
          { name: "operationState", type: "object", required: false, description: "OperationState contains the sync operation state" },
          { name: "reconciledAt", type: "string", required: false, description: "When the application state was reconciled" },
          { name: "resources", type: "array", required: false, description: "List of Kubernetes resources managed by this application" },
        ] },
      ] },
      servicemonitors: { scope: "Namespaced", description: "ServiceMonitor defines monitoring for a set of services.", properties: [
        { name: "metadata", type: "object", required: true, description: "Standard object metadata" },
        { name: "spec", type: "object", required: true, description: "Specification of the desired behavior of the ServiceMonitor", properties: [
          { name: "selector", type: "object", required: true, description: "Label selector to identify services to monitor" },
          { name: "endpoints", type: "array", required: true, description: "List of endpoints to scrape" },
          { name: "namespaceSelector", type: "object", required: false, description: "Selector to select which namespaces to look for services in" },
          { name: "jobLabel", type: "string", required: false, description: "Label used to retrieve the job name from" },
          { name: "sampleLimit", type: "integer", required: false, description: "Maximum number of samples per scrape" },
        ] },
      ] },
      clusterpolicies: { scope: "Cluster", description: "ClusterPolicy declares validation, mutation, and generation behaviors for matching resources.", properties: [
        { name: "metadata", type: "object", required: true, description: "Standard object metadata" },
        { name: "spec", type: "object", required: true, description: "Spec declares policy behaviors", properties: [
          { name: "rules", type: "array", required: true, description: "Rules is a list of Rule instances" },
          { name: "validationFailureAction", type: "string", required: false, description: "Controls if a validation policy rule failure should block the admission request (Enforce, Audit)" },
          { name: "background", type: "boolean", required: false, description: "Controls whether rules are applied to existing resources during background scans" },
          { name: "webhookTimeoutSeconds", type: "integer", required: false, description: "Maximum time in seconds the webhook will wait" },
          { name: "failurePolicy", type: "string", required: false, description: "Defines how unrecognized and timeout errors are handled (Ignore, Fail)" },
        ] },
        { name: "status", type: "object", required: false, description: "Status contains policy runtime data" },
      ] },
      externalsecrets: { scope: "Namespaced", description: "ExternalSecret reads secret data from an external API and creates a Kubernetes Secret.", properties: [
        { name: "metadata", type: "object", required: true, description: "Standard object metadata" },
        { name: "spec", type: "object", required: true, description: "ExternalSecretSpec defines the desired state", properties: [
          { name: "secretStoreRef", type: "object", required: true, description: "Reference to a SecretStore or ClusterSecretStore" },
          { name: "target", type: "object", required: false, description: "Target specifies the Kubernetes Secret to create" },
          { name: "data", type: "array", required: false, description: "List specifying which secret keys to fetch" },
          { name: "dataFrom", type: "array", required: false, description: "Fetch all properties from the external provider" },
          { name: "refreshInterval", type: "string", required: false, description: "How often to refresh the secret (e.g., 1h)" },
        ] },
        { name: "status", type: "object", required: false, description: "Status of the ExternalSecret", properties: [
          { name: "conditions", type: "array", required: false, description: "Current conditions of the ExternalSecret" },
          { name: "refreshTime", type: "string", required: false, description: "Last time the secret was refreshed" },
          { name: "syncedResourceVersion", type: "string", required: false, description: "Resource version of the synced secret" },
        ] },
      ] },
    };
    const match = schemaMap[schemaResource];
    const scope = match?.scope ?? "Namespaced";
    const description = match?.description ?? `${kind} is a ${schemaGroup || "core"} API resource.`;
    const properties = match?.properties ?? [
      { name: "metadata", type: "object", required: true, description: "Standard object metadata" },
      { name: "spec", type: "object", required: false, description: "Desired state of the resource" },
      { name: "status", type: "object", required: false, description: "Most recently observed status" },
    ];
    return envelope({
      group: schemaGroup,
      version: schemaVersion,
      kind,
      resource: schemaResource,
      scope,
      description,
      properties,
      versions: [schemaVersion],
    }) as T;
  }

  if (barePath.match(/\/api\/v1\/nodes\/[^/]+\/shell/) && method === "POST") {
    return envelope({ podName: "kubeglass-shell-demo", namespace: "kubeglass-system", containerName: "shell" }) as T;
  }
  if (barePath.match(/\/api\/v1\/nodes\/[^/]+\/(cordon|uncordon|drain)/) && method === "POST") {
    return envelope({ success: true, message: "Operation completed (demo mode)" }) as T;
  }
  {
    // A drain in demo mode finishes at once, moving the node's pods.
    const drainMatch = barePath.match(/^\/api\/v1\/nodes\/([^/]+)\/drain$/);
    if (drainMatch && method === "GET") {
      const node = decodeURIComponent(drainMatch[1]!);
      const pods = podSpecs().filter((p) => p.node === node).map((p) => ({ namespace: p.namespace, name: p.name, state: "evicted" }));
      return envelope({ node, state: "done", startedAt: ago(1), finishedAt: ago(0), pods }) as T;
    }
  }
  {
    const allocMatch = barePath.match(/^\/api\/v1\/nodes\/([^/]+)\/allocation$/);
    if (allocMatch) return envelope(demoNodeAllocation(decodeURIComponent(allocMatch[1]!))) as T;
  }

  // kubectl top: /api/v1/top/pods?namespace=&sort=&order= and /api/v1/top/nodes
  if (barePath === "/api/v1/top/pods") {
    const q = new URLSearchParams(queryString);
    const sort = q.get("sort") ?? "cpu";
    const desc = (q.get("order") ?? "desc") === "desc";
    const value = (p: ReturnType<typeof demoPodMetricsList>[number]) =>
      sort === "memory" ? p.memoryBytes : sort === "memoryPercent" ? p.memoryUsagePercent : sort === "cpuPercent" ? p.cpuUsagePercent : p.cpuCores;
    const rows = demoPodMetricsList(q.get("namespace") || undefined);
    const sorted = sort === "name" || sort === "namespace"
      ? rows.sort((a, b) => (sort === "name" ? a.podName.localeCompare(b.podName) : a.namespace.localeCompare(b.namespace)))
      : rows.sort((a, b) => value(a) - value(b));
    return envelope(desc ? sorted.reverse() : sorted) as T;
  }
  if (barePath === "/api/v1/top/nodes") {
    return envelope(Object.entries(DEMO_NODE_USAGE).map(([nodeName, u]) => ({
      nodeName, cpuUsagePercent: u.cpuPercent, memoryUsagePercent: u.memoryPercent, diskUsagePercent: 0,
    }))) as T;
  }

  // Batch pod metrics: /api/v1/metrics/namespaces/{ns}/pods (no specific pod name)
  const batchPodMetricsMatch = barePath.match(/^\/api\/v1\/metrics\/namespaces\/([^/]+)\/pods$/);
  if (batchPodMetricsMatch) {
    const metricsNs = decodeURIComponent(batchPodMetricsMatch[1]!);
    return envelope(demoPodMetricsList(metricsNs === "all" ? undefined : metricsNs)) as T;
  }

  // Individual pod metrics: /api/v1/metrics/namespaces/{ns}/pods/{podName}
  const podMetricsMatch = barePath.match(/^\/api\/v1\/metrics\/namespaces\/([^/]+)\/pods\/([^/]+)$/);
  if (podMetricsMatch) {
    const podNs = decodeURIComponent(podMetricsMatch[1]!);
    const podName = decodeURIComponent(podMetricsMatch[2]!);
    const found = demoPodMetricsList(podNs).find((p) => p.podName === podName);
    // Pods that are not running have no metrics; the hook treats null as "no data".
    if (!found) return envelope(null) as T;
    // The pod's own container, named as the pod list names it, with what its
    // sidecars don't use, so the containers add up to the usage the list shows.
    const spec = podSpecs().find((p) => p.name === podName && p.namespace === podNs);
    const container = (spec?.image.split("/").pop() ?? "").split(":")[0] ?? "";
    const sidecars = (spec?.sidecars ?? []).map((c) => ({ name: c.name, cpuCores: SIDECAR_USAGE.cpuCores, memoryBytes: SIDECAR_USAGE.memoryBytes }));
    const main = {
      name: container,
      cpuCores: Math.max(0, found.cpuCores - sidecars.length * SIDECAR_USAGE.cpuCores),
      memoryBytes: Math.max(0, found.memoryBytes - sidecars.length * SIDECAR_USAGE.memoryBytes),
    };
    return envelope({ ...found, containers: [main, ...sidecars] }) as T;
  }

  if (barePath === "/api/v1/projects/apply" && method === "POST") {
    const res = demoProjectApply(options?.body, new URLSearchParams(queryString), demoNamespaces().map((n) => n.metadata.name));
    // The namespace list shows the new labels.
    if (!new URLSearchParams(queryString).has("dryRun")) _demoCache.clear();
    return res as T;
  }
  if (barePath === "/api/v1/apply" && method === "POST") {
    return envelope(demoApply(options?.body, new URLSearchParams(queryString), (p) => getDemoResponse(p))) as T;
  }
  if (barePath === "/api/v1/manifests/fetch" && method === "POST") {
    throw new ApiError(400, "Bad Request", { error: "manifest_fetch_failed", message: "Demo mode has no server to fetch URLs with. Open a file or paste the YAML instead." });
  }
  if (barePath === "/api/v1/search" && method === "POST") {
    const body = options?.body as { query?: string } | undefined;
    return envelope(demoSearch(body?.query ?? "")) as T;
  }

  if (barePath.match(/\/api\/v1\/contexts\/[^/]+\/switch/) && method === "PUT") {
    switchDemoContext(decodeURIComponent(barePath.split("/")[4] ?? ""));
    return envelope({ success: true }) as T;
  }

  if (barePath.startsWith("/api/v1/rbac/matrix/")) {
    return envelope(demoAccessMatrix(decodeURIComponent(barePath.slice("/api/v1/rbac/matrix/".length)), new URLSearchParams(queryString))) as T;
  }

  {
    // A release: its detail, or an upgrade, which the demo answers without keeping.
    const relMatch = barePath.match(/^\/api\/v1\/helm\/releases\/([^/]+)\/([^/]+)$/);
    if (relMatch) {
      const releases = (EXACT_ROUTES.get("/api/v1/helm/releases")!() as { data: ReturnType<typeof helmRelease>[] }).data;
      const rel = releases.find((r) => r.namespace === relMatch[1] && r.name === relMatch[2]);
      if (!rel) throw new ApiError(404, "Not Found", { error: "not_found", message: `Helm release "${relMatch[2]}" not found` });
      const chartName = rel.chart.replace(/-v?\d[\w.+-]*$/, "");
      if (method === "PUT") {
        const body = (options?.body ?? {}) as { chartName?: string; version?: string; values?: string; dryRun?: boolean; operationId?: string };
        const next = { ...rel, revision: String(Number(rel.revision) + 1), chart: body.version ? `${body.chartName ?? ""}-${body.version}` : rel.chart };
        if (!body.dryRun) {
          return envelope({ ...demoHelmOperation(body.operationId ?? "demo-upgrade"), action: "upgrade", namespace: rel.namespace, name: rel.name, result: { status: "upgraded", name: rel.name, namespace: rel.namespace, release: next } }) as T;
        }
        const config = demoParseValues(body.values);
        const replicas = demoReplicas(config);
        return envelope({
          status: "upgraded", name: rel.name, namespace: rel.namespace, release: next, config,
          ...demoRenderedChart(rel.name, rel.namespace, chartName, body.version || rel.chart.slice(chartName.length + 1), replicas),
          notes: demoHelmNotes(rel.name, rel.namespace),
          check: { checked: 3, problems: [] },
        }) as T;
      }
      if (method === "GET") {
        const revision = Number(new URLSearchParams(queryString).get("revision")) || Number(rel.revision);
        const replicas = demoReplicas(demoHelmValues(rel.name, revision < Number(rel.revision)));
        return envelope({ name: rel.name, namespace: rel.namespace, release: { ...rel, revision: String(revision) }, notes: demoHelmNotes(rel.name, rel.namespace), manifest: demoHelmManifest(rel.name, rel.namespace, chartName, replicas) }) as T;
      }
    }
  }

  {
    const helmMatch = barePath.match(/^\/api\/v1\/helm\/releases\/([^/]+)\/([^/]+)\/(history|values)$/);
    if (helmMatch) {
      const [, relNs, relName, sub] = helmMatch;
      const releases = (EXACT_ROUTES.get("/api/v1/helm/releases")!() as { data: ReturnType<typeof helmRelease>[] }).data;
      const rel = releases.find((r) => r.namespace === relNs && r.name === relName) ?? releases[0]!;
      if (sub === "history") {
        // Newest first, like `helm history` reversed; older revisions are superseded.
        const latest = Number(rel.revision);
        return envelope(Array.from({ length: latest }, (_, i) => {
          const revision = latest - i;
          return { ...rel, revision: String(revision), status: i === 0 ? "deployed" : "superseded", updated: i === 0 ? rel.updated : helmTime(43200 + 1440 * (latest - revision)) };
        })) as T;
      }
      const q = new URLSearchParams(queryString);
      const older = Number(q.get("revision") || rel.revision) < Number(rel.revision);
      const user = demoHelmValues(rel.name, older);
      if (q.get("all") !== "true") return envelope(user) as T;
      const chartName = rel.chart.replace(/-v?\d[\w.+-]*$/, "");
      return envelope(demoMergeValues(demoParseValues(demoChartValues(chartName, "").values), user)) as T;
    }
  }

  {
    const helmRepoMatch = barePath.match(/^\/api\/v1\/helm\/repos\/([^/]+)\/charts$/);
    if (helmRepoMatch) {
      // As the server: the keyword is a substring of the chart's name, any case.
      const keyword = (new URLSearchParams(queryString).get("keyword") ?? "").toLowerCase();
      const charts = demoHelmCharts(decodeURIComponent(helmRepoMatch[1]!));
      return envelope(keyword ? charts.filter((c) => (c.name.split("/").pop() ?? "").toLowerCase().includes(keyword)) : charts) as T;
    }
  }

  if (barePath.match(/^\/api\/v1\/gitops\/repos\/[^/]+\/[^/]+\/tree$/)) {
    return envelope([
      { path: "apps", mode: "040000", type: "tree" as const, sha: "abc1234" },
      { path: "apps/api-gateway", mode: "040000", type: "tree" as const, sha: "abc1235" },
      { path: "apps/api-gateway/deployment.yaml", mode: "100644", type: "blob" as const, sha: "def5678", size: 1240 },
      { path: "apps/api-gateway/service.yaml", mode: "100644", type: "blob" as const, sha: "def5679", size: 380 },
      { path: "apps/user-service", mode: "040000", type: "tree" as const, sha: "abc1236" },
      { path: "charts", mode: "040000", type: "tree" as const, sha: "abc1237" },
      { path: "charts/monitoring", mode: "040000", type: "tree" as const, sha: "abc1238" },
    ]) as T;
  }
  if (barePath.match(/^\/api\/v1\/gitops\/repos\/[^/]+\/[^/]+\/file$/)) {
    return envelope({
      path: "apps/api-gateway/deployment.yaml",
      sha: "def5678",
      size: 1240,
      content: btoa("apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: api-gateway\n  namespace: production\nspec:\n  replicas: 3\n  selector:\n    matchLabels:\n      app: api-gateway\n"),
      encoding: "base64",
      html_url: "https://github.com/shopkube/k8s-manifests/blob/main/apps/api-gateway/deployment.yaml",
    }) as T;
  }

  if (barePath === "/api/v1/rbac/who-can-access") {
    const query = new URLSearchParams(queryString);
    const resource = query.get("resource") ?? "";
    const servedAs = demoWhoCanServedAs(resource);
    return { ...envelope(demoWhoCan(query)), group: demoWhoCanGroup(resource), ...(demoWhoCanServed(resource) ? {} : { notServed: true }), ...(servedAs ? { servedAs } : {}) } as T;
  }

  {
    const ext = demoExtensions(barePath, method, options?.body);
    if (ext) {
      // A save changes what the cached answers said.
      if (ext.changed) for (const key of [..._demoCache.keys()]) if (key.includes("/api/v1/extensions")) _demoCache.delete(key);
      return envelope(ext.data) as T;
    }
  }

  if (barePath === "/api/v1/changes") {
    return envelope(demoChanges(new URLSearchParams(queryString))) as T;
  }

  const filesMatch = barePath.match(/^\/api\/v1\/namespaces\/[^/]+\/pods\/([^/]+)\/files(\/content)?$/);
  if (filesMatch && method === "GET") {
    const pod = decodeURIComponent(filesMatch[1]!);
    const at = new URLSearchParams(queryString).get("path") ?? "/";
    return (filesMatch[2] ? demoPodFileContent(pod, at) : demoPodFiles(pod, at)) as T;
  }

  if (barePath.match(/\/api\/v1\/namespaces\/[^/]+\/pods\/[^/]+\/env/)) {
    const envParts = barePath.split("/");
    const podName = decodeURIComponent(envParts[envParts.indexOf("pods") + 1] ?? "api-gateway-pod");
    return envelope({
      podName,
      containerName: "main",
      env: [
        { name: "NODE_ENV", value: "production", source: "literal", sourceDetail: "Deployment spec", masked: false },
        { name: "DATABASE_URL", value: "postgres://shopkube:****@postgres-svc:5432/shopkube", source: "secret", sourceDetail: "Secret/api-gateway-db-creds", masked: true },
        { name: "REDIS_URL", value: "redis://redis-svc:6379", source: "configmap", sourceDetail: "ConfigMap/api-gateway-config", masked: false },
        { name: "LOG_LEVEL", value: "debug", source: "configmap", sourceDetail: "ConfigMap/api-gateway-config", masked: false },
        { name: "JWT_SECRET", value: "****", source: "secret", sourceDetail: "Secret/api-gateway-jwt", masked: true },
        { name: "POD_NAME", value: podName, source: "fieldRef", sourceDetail: "metadata.name", masked: false },
        { name: "POD_NAMESPACE", value: "production", source: "fieldRef", sourceDetail: "metadata.namespace", masked: false },
        { name: "CPU_LIMIT", value: "500m", source: "resourceFieldRef", sourceDetail: "limits.cpu", masked: false },
      ],
    }) as T;
  }

  if (barePath === "/api/v1/cross-cluster/search" && method === "POST") {
    return envelope(demoCrossClusterSearch(options?.body as { query?: string; contexts?: string[] } | undefined)) as T;
  }
  if (barePath.startsWith("/api/v1/cross-cluster/") && method === "POST") {
    const cross = demoCrossCluster(barePath, options?.body);
    if (cross !== undefined) return envelope(cross) as T;
  }

  if (barePath === "/api/v1/gitops/diff" && method === "POST") {
    return envelope({ app: "api-gateway", diffs: [{ kind: "Deployment", name: "api-gateway", namespace: "production", live: "replicas: 3", desired: "replicas: 2", status: "different" }] }) as T;
  }
  if (barePath === "/api/v1/gitops/diff/multi" && method === "POST") {
    return envelope({ results: [
      { app: "api-gateway", diffs: [{ kind: "Deployment", name: "api-gateway", namespace: "production", live: "replicas: 3", desired: "replicas: 2", status: "different" }] },
      { app: "order-service", diffs: [] },
    ], summary: { totalApps: 2, diverged: 1, synced: 1 } }) as T;
  }

  if (barePath === "/api/v1/graph") {
    const params = new URLSearchParams(queryString);
    const ns = params.get("namespace") ?? "";
    const groupBy = params.get("groupBy");
    return demoGraph(demoListOf(ns), demoClusterProblems(ns).data, {
      namespace: ns,
      groupBy: groupBy === "app" || groupBy === "node" ? groupBy : "namespace",
      problemsOnly: params.get("problemsOnly") === "true",
    }) as T;
  }
  if (barePath === "/api/v1/problems") {
    return demoClusterProblems(new URLSearchParams(queryString).get("namespace") ?? "") as T;
  }
  if (barePath === "/api/v1/contexts/problems") {
    return demoContextsProblems() as T;
  }

  // Lists of any kind, with the summaries the server would send.
  const objectsMatch = barePath.match(/^\/api\/v1\/objects\/([^/]+)\/[^/]+\/([^/]+)$/);
  if (objectsMatch) {
    const group = decodeURIComponent(objectsMatch[1]!);
    const resource = decodeURIComponent(objectsMatch[2]!);
    const params = new URLSearchParams(queryString);
    const ns = params.get("namespace") ?? "";
    if (isDemoCustomKind(group, resource)) return demoCustomList(group, resource, ns, params.get("table") === "1") as T;
    if (resource === "events") return objectsResponse("events", eventObjects(demoEvents(ns || undefined))) as T;
    const list = (ns ? NAMESPACED_ROUTES.get(resource)?.(ns) : EXACT_ROUTES.get(`/api/v1/${resource}`)?.()) as { data?: unknown[] } | undefined;
    let items = (list?.data ?? []) as Parameters<typeof objectsResponse>[1];
    if (ns) items = items.filter((i) => !i.metadata.namespace || i.metadata.namespace === ns);
    // As the API server: a selector it can't read is a 400, which a demo list shows as empty.
    const selector = params.get("labelSelector");
    if (selector) {
      const parsed = parseSelectorString(selector);
      items = "error" in parsed ? [] : items.filter((i) => requirementsMatch(parsed.requirements, (i.metadata as { labels?: Record<string, string> }).labels));
    }
    return objectsResponse(resource, items) as T;
  }

  // One custom object: /api/v1/cluster/{plural}/{name} or /api/v1/namespaces/{ns}/{plural}/{name}, with ?group=.
  const customGroup = new URLSearchParams(queryString).get("group") ?? "";
  const customMatch = customGroup && method === "GET" ? barePath.match(/^\/api\/v1\/(?:cluster|namespaces\/([^/]+))\/([^/]+)\/([^/]+)$/) : null;
  if (customMatch && isDemoCustomKind(customGroup, decodeURIComponent(customMatch[2]!))) {
    return demoCustomObject(customGroup, decodeURIComponent(customMatch[2]!), decodeURIComponent(customMatch[1] ?? ""), decodeURIComponent(customMatch[3]!)) as T;
  }

  // Must come after all other prefix matchers so it doesn't swallow them.
  // The detail page asks /api/v1/cluster/{plural}/{name}, the generic endpoint.
  const clusterDetailMatch = barePath.match(/^\/api\/v1\/(?:cluster\/)?(nodes|namespaces|persistentvolumes|storageclasses|ingressclasses|clusterroles|clusterrolebindings|customresourcedefinitions)\/([^/]+)$/);
  if (clusterDetailMatch && method === "GET") {
    type KubeItem = { metadata: { name: string } };
    const clusterGenerators: Record<string, () => KubeItem[]> = {
      nodes: demoNodes, namespaces: demoNamespaces, persistentvolumes: demoPVs, storageclasses: demoStorageClasses,
      ingressclasses: demoIngressClasses, clusterroles: demoClusterRoles, clusterrolebindings: demoClusterRoleBindings, customresourcedefinitions: demoCRDs,
    };
    const clusterGen = clusterGenerators[clusterDetailMatch[1]!];
    if (clusterGen) {
      const items = clusterGen();
      const detailName = decodeURIComponent(clusterDetailMatch[2]!);
      const found = items.find((i) => i.metadata.name === detailName);
      if (!found) throw new ApiError(404, "Not Found", { error: "not_found", message: `${clusterDetailMatch[1]} "${detailName}" not found` });
      return { ...envelope({ ...DEMO_TYPES[clusterDetailMatch[1]!], ...found }), summary: demoSummary(clusterDetailMatch[1]!, found) } as T;
    }
  }

  const ns = extractNamespace(barePath);
  if (ns) {
    const afterNs = barePath.replace(`/api/v1/namespaces/${ns}/`, "");
    const resourceKind = afterNs.split("/")[0];
    const parts = afterNs.split("/");

    // Sub-resource routes: /api/v1/namespaces/{ns}/{kind}/{name}/{sub}
    // Must come before the generic detail lookup to avoid returning the
    // parent resource object for endpoints like /pods/{name}/log.
    if (parts.length >= 3) {
      const subResource = parts[2];
      if (subResource === "log" || subResource === "logs") {
        return demoPodLog(parts[1] ?? "unknown", new URLSearchParams(queryString).get("previous") === "true") as T;
      }
    }

    // A debug container joins the pod (internal/api handleDebugPod), and
    // the pod's next read shows it, as the dialog waits for it to run.
    if (parts[0] === "pods" && parts[2] === "debug" && method === "POST") {
      const podPath = `/api/v1/namespaces/${ns}/pods/${parts[1]}`;
      for (const key of [..._demoCache.keys()]) if (key.endsWith(podPath) || key.includes(`${podPath}?`)) _demoCache.delete(key);
      return envelope(demoAddDebugContainer(ns, decodeURIComponent(parts[1] ?? ""), options?.body)) as T;
    }

    // Check if it's a single-resource detail: /api/v1/namespaces/{ns}/{kind}/{name}
    if (parts.length >= 2 && !["scale", "restart", "yaml", "logs", "log"].includes(parts[1] ?? "")) {
      const resourceName = parts[1];
      // Generic resource-detail lookup: find by metadata.name in the matching generator
      type KubeItem = { metadata: { name: string } };
      const generatorMap: Record<string, (ns: string) => KubeItem[]> = {
        pods: demoPods, deployments: demoDeployments, services: demoServices,
        events: (n) => eventObjects(demoEvents(n)), networkpolicies: demoNetworkPolicies,
        configmaps: demoConfigMaps, secrets: demoSecrets, ingresses: demoIngresses,
        endpoints: demoEndpoints, endpointslices: demoEndpointSlices, leases: demoLeases, persistentvolumeclaims: demoPVCs,
        statefulsets: demoStatefulSets, daemonsets: demoDaemonSets,
        jobs: demoJobs, cronjobs: demoCronJobs, replicasets: demoReplicaSets,
        roles: demoRoles, rolebindings: demoRoleBindings,
        serviceaccounts: demoServiceAccounts,
        horizontalpodautoscalers: demoHPAs, poddisruptionbudgets: demoPDBs,
        resourcequotas: demoResourceQuotas, limitranges: demoLimitRanges,
        verticalpodautoscalers: demoVPAs,
      };
      const gen = generatorMap[resourceKind ?? ""];
      if (gen) {
        const found = gen(ns).find((item) => item.metadata.name === resourceName);
        if (!found) throw new ApiError(404, "Not Found", { error: "not_found", message: `${resourceKind} "${resourceName}" not found` });
        // Detail responses carry apiVersion and kind, as the API's do.
        const withDebuggers = resourceKind === "pods" ? withDemoDebugContainers(ns, resourceName ?? "", found as { spec?: object; status?: object }) : found;
        const detail: Record<string, unknown> = { ...DEMO_TYPES[resourceKind ?? ""], ...withDebuggers };
        if (resourceKind === "secrets" && new URLSearchParams(queryString).get("showValues") === "true") {
          const data = (found as { data?: Record<string, string> }).data ?? {};
          detail.data = Object.fromEntries(Object.keys(data).map((k) => [k, btoa(`demo-${k}`)]));
        }
        return { ...envelope(detail), summary: demoSummary(resourceKind ?? "", found) } as T;
      }
      // An object of a kind the demo has none of: the API's 404, not the kind's list.
      if (method === "GET" && parts.length === 2 && resourceName) throw new ApiError(404, "Not Found", { error: "not_found", message: `${resourceKind} "${resourceName}" not found` });
    }

    // Mutation operations (restart, delete, scale, yaml)
    if (method !== "GET") {
      return envelope({ success: true, message: "Operation completed (demo mode)" }) as T;
    }

    // Namespace-scoped list routes (O(1) lookup)
    const namespacedHandler = NAMESPACED_ROUTES.get(resourceKind ?? "");
    if (namespacedHandler) {
      return namespacedHandler(ns) as T;
    }
  }

  if (method !== "GET") {
    return envelope({ success: true, message: "Operation completed (demo mode)" }) as T;
  }

  // One cluster-scoped object of a kind the demo has none of, as above.
  const clusterObject = barePath.match(/^\/api\/v1\/cluster\/([^/]+)\/([^/]+)$/);
  if (clusterObject) throw new ApiError(404, "Not Found", { error: "not_found", message: `${decodeURIComponent(clusterObject[1]!)} "${decodeURIComponent(clusterObject[2]!)}" not found` });

  return envelope([]) as T;
}
