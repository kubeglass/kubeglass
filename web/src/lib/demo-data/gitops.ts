// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - GitOps providers (Argo CD), applications, sources, clusters.
 *
 * Shapes follow internal/gitops/provider.go (ProviderInfo, Application,
 * Source, ResourceNode, ManagedCluster, TopologyNode, ...).
 * One Argo CD install in the argocd namespace manages the apps. Every count
 * (provider appCount, cluster and topology counts) is derived from DEMO_APPS
 * so they always agree with the app list.
 */
import { ago, envelope } from "./helpers";

const ARGO_NS = "argocd";
const INSTANCE_ID = "argocd/argocd";
const LOCAL_SERVER = "https://kubernetes.default.svc";
const MANIFESTS_REPO = "https://github.com/shopkube/k8s-manifests";
const PROMETHEUS_CHARTS = "https://prometheus-community.github.io/helm-charts";

type Sync = "Synced" | "OutOfSync";
type Health = "Healthy" | "Degraded" | "Progressing";

interface DemoResource {
  group: string;
  kind: string;
  name: string;
  status?: Sync;
  health?: Health;
  message?: string;
}

/** One source of a multi-source app (spec.sources). */
interface DemoSource {
  repoURL: string;
  chart?: string;
  path?: string;
  targetRef: string;
  /** The name other sources read its files by ($values/...). */
  ref?: string;
  revision: string;
}

interface DemoAppSpec {
  name: string;
  project: string;
  destNamespace: string;
  /** Destination cluster name; omitted for the local cluster. */
  destCluster?: string;
  destServer: string;
  repoURL: string;
  path?: string;
  chart?: string;
  targetRef: string;
  revision: string;
  sync: Sync;
  health: Health;
  message?: string;
  syncedMinutesAgo: number;
  createdMinutesAgo: number;
  /** Argo CD syncs it by itself; false for an app someone syncs by hand, which can be rolled back. */
  autoSync?: boolean;
  /** A multi-source app's sources; repoURL, chart, path, targetRef and revision are then its first's. */
  sources?: DemoSource[];
  resources: DemoResource[];
}

const deploy = (name: string, health: Health = "Healthy", message?: string): DemoResource => ({ group: "apps", kind: "Deployment", name, health, message });
const svc = (name: string): DemoResource => ({ group: "", kind: "Service", name, health: "Healthy" });
const cm = (name: string): DemoResource => ({ group: "", kind: "ConfigMap", name });
const ing = (name: string): DemoResource => ({ group: "networking.k8s.io", kind: "Ingress", name, health: "Healthy" });

const DEGRADED_MSG = "Deployment \"notification-svc\" exceeded its progress deadline";

/** When the shop's apps first deployed, the oldest sync in their history; their Deployments were made then. */
export const ARGO_FIRST_SYNC_MINUTES = 30240;
const REVISION = "a3f8b2c41d9e07f6b5a2c8d1e4f7a0b3c6d9e2f5";

/** The Argo CD apps on shopkube-prod-us-east-1. */
const DEMO_APPS: DemoAppSpec[] = [
  {
    name: "api-gateway", project: "shop", destNamespace: "production", destServer: LOCAL_SERVER,
    repoURL: MANIFESTS_REPO, path: "apps/api-gateway/overlays/prod-us-east-1", targetRef: "main", revision: REVISION,
    sync: "Synced", health: "Healthy", syncedMinutesAgo: 30, createdMinutesAgo: 43200,
    resources: [deploy("api-gateway"), svc("api-gateway"), ing("api-gateway-ingress"), cm("api-gateway-config")],
  },
  {
    name: "user-service", project: "shop", destNamespace: "production", destServer: LOCAL_SERVER,
    repoURL: MANIFESTS_REPO, path: "apps/user-service/overlays/prod-us-east-1", targetRef: "main", revision: REVISION,
    sync: "Synced", health: "Healthy", syncedMinutesAgo: 30, createdMinutesAgo: 43200,
    resources: [deploy("user-service"), svc("user-service"), cm("user-service-config")],
  },
  {
    name: "order-processor", project: "shop", destNamespace: "production", destServer: LOCAL_SERVER,
    repoURL: MANIFESTS_REPO, path: "apps/order-processor/overlays/prod-us-east-1", targetRef: "main", revision: REVISION,
    sync: "Synced", health: "Healthy", syncedMinutesAgo: 30, createdMinutesAgo: 43200,
    resources: [deploy("order-processor"), svc("order-processor")],
  },
  {
    name: "payment-service", project: "shop", destNamespace: "production", destServer: LOCAL_SERVER,
    repoURL: MANIFESTS_REPO, path: "apps/payment-service/overlays/prod-us-east-1", targetRef: "main", revision: REVISION,
    sync: "Synced", health: "Healthy", syncedMinutesAgo: 30, createdMinutesAgo: 43200, autoSync: false,
    resources: [deploy("payment-service"), svc("payment-service")],
  },
  {
    name: "notification-svc", project: "shop", destNamespace: "production", destServer: LOCAL_SERVER,
    repoURL: MANIFESTS_REPO, path: "apps/notification-svc/overlays/prod-us-east-1", targetRef: "main", revision: REVISION,
    // Its last sync rolled out the SMTP_HOST change its pod has crashed on since.
    sync: "Synced", health: "Degraded", message: DEGRADED_MSG, syncedMinutesAgo: 52, createdMinutesAgo: 43200,
    resources: [deploy("notification-svc", "Degraded", DEGRADED_MSG), svc("notification-svc")],
  },
  {
    name: "monitoring-stack", project: "platform", destNamespace: "monitoring", destServer: LOCAL_SERVER,
    repoURL: PROMETHEUS_CHARTS, chart: "kube-prometheus-stack", targetRef: "67.8.0", revision: "67.8.0",
    sync: "Synced", health: "Healthy", syncedMinutesAgo: 30, createdMinutesAgo: 60480,
    // The chart, with its values from the manifests repository.
    sources: [
      { repoURL: PROMETHEUS_CHARTS, chart: "kube-prometheus-stack", targetRef: "67.8.0", revision: "67.8.0" },
      { repoURL: MANIFESTS_REPO, path: "platform/monitoring", targetRef: "main", ref: "values", revision: REVISION },
    ],
    resources: [
      { group: "apps", kind: "StatefulSet", name: "prometheus-server", health: "Healthy" },
      { group: "apps", kind: "StatefulSet", name: "alertmanager", health: "Healthy" },
      deploy("grafana"),
      { group: "apps", kind: "DaemonSet", name: "node-exporter", health: "Healthy" },
      svc("prometheus"), svc("grafana"), svc("alertmanager"),
      cm("prometheus-config"), cm("grafana-dashboards"),
    ],
  },
];

/** Resource nodes as reported in the Application's status.resources. */
function treeFor(app: DemoAppSpec) {
  return app.resources.map((r) => ({
    group: r.group,
    kind: r.kind,
    namespace: app.destNamespace,
    name: r.name,
    version: "v1",
    status: r.status ?? "Synced",
    ...(r.health ? { health: r.health } : {}),
    ...(r.message ? { message: r.message } : {}),
  }));
}

/** Mirrors gitops.ParseRepoOrg: first path segment of the URL. */
function repoOrg(url: string): string | undefined {
  const m = url.match(/^https?:\/\/[^/]+\/([^/]+)/);
  return m ? m[1] : undefined;
}

function clusterName(app: DemoAppSpec) {
  return app.destCluster ?? "in-cluster";
}

function buildApp(app: DemoAppSpec) {
  const tree = treeFor(app);
  const org = repoOrg(app.repoURL);
  return {
    name: app.name,
    namespace: ARGO_NS,
    provider: "argocd" as const,
    instanceId: INSTANCE_ID,
    repoURL: app.repoURL,
    ...(app.path ? { path: app.path } : {}),
    targetRef: app.targetRef,
    ...(app.chart ? { chart: app.chart } : {}),
    sourceType: app.chart ? ("helm" as const) : ("git" as const),
    ...(org ? { repoOrg: org } : {}),
    ...(app.sources ? {
      sources: app.sources.map((src) => ({
        repoURL: src.repoURL,
        ...(src.path ? { path: src.path } : {}),
        ...(src.chart ? { chart: src.chart } : {}),
        targetRef: src.targetRef,
        sourceType: src.chart ? ("helm" as const) : ("git" as const),
        ...(src.ref ? { ref: src.ref } : {}),
        revision: src.revision,
      })),
    } : {}),
    destServer: app.destServer,
    destCluster: clusterName(app),
    destNamespace: app.destNamespace,
    syncStatus: app.sync,
    healthStatus: app.health,
    ...(app.message ? { message: app.message } : {}),
    lastSyncedAt: ago(app.syncedMinutesAgo),
    lastSyncCommit: app.revision,
    revision: app.revision,
    ...(app.autoSync !== false ? { autoSync: true } : {}),
    operationPhase: "Succeeded",
    project: app.project,
    labels: { "app.kubernetes.io/part-of": app.project === "platform" ? "platform" : "shopkube" },
    createdAt: ago(app.createdMinutesAgo),
    resourceCount: tree.length,
    syncedCount: tree.filter((n) => n.status === "Synced").length,
    outOfSyncCount: tree.filter((n) => n.status === "OutOfSync").length,
    rawKind: "Application",
  };
}

/** A multi-source chart's values files, from the source it names by ref. */
function valueFilesOf(app: DemoAppSpec): string[] {
  const values = app.sources?.find((src) => src.ref);
  return values ? [`$${values.ref}/${values.path ?? ""}/values.yaml`] : [];
}

/** The demo's Argo CD Applications as the argoproj.io objects the cluster holds. */
export function demoArgoApplications() {
  return DEMO_APPS.map((app) => ({
    metadata: { name: app.name, namespace: ARGO_NS, creationTimestamp: ago(app.createdMinutesAgo), labels: { "app.kubernetes.io/part-of": app.project === "platform" ? "platform" : "shopkube" } },
    spec: {
      project: app.project,
      ...(app.sources
        ? { sources: app.sources.map((src) => ({ repoURL: src.repoURL, targetRevision: src.targetRef, ...(src.path ? { path: src.path } : {}), ...(src.chart ? { chart: src.chart, helm: { valueFiles: valueFilesOf(app) } } : {}), ...(src.ref ? { ref: src.ref } : {}) })) }
        : { source: { repoURL: app.repoURL, targetRevision: app.targetRef, ...(app.path ? { path: app.path } : {}), ...(app.chart ? { chart: app.chart } : {}) } }),
      destination: { server: app.destServer, namespace: app.destNamespace },
      syncPolicy: app.autoSync === false ? { syncOptions: ["CreateNamespace=true"] } : { automated: { prune: true, selfHeal: true } },
    },
    status: {
      sync: { status: app.sync, ...(app.sources ? { revisions: app.sources.map((src) => src.revision) } : { revision: app.revision }) },
      health: { status: app.health, ...(app.message ? { message: app.message } : {}) },
      reconciledAt: ago(Math.min(app.syncedMinutesAgo, 3)),
      operationState: { phase: "Succeeded", finishedAt: ago(app.syncedMinutesAgo), syncResult: { revision: app.revision } },
      resources: treeFor(app),
    },
  }));
}

/** The Argo CD projects the demo's Applications belong to, and Argo CD's own default. */
export function demoArgoProjects() {
  return ["default", ...new Set(DEMO_APPS.map((a) => a.project))].map((name) => ({
    metadata: { name, namespace: ARGO_NS, creationTimestamp: ago(60 * 1440) },
    spec: {
      description: name === "default" ? "" : `Applications of the ${name} team`,
      sourceRepos: ["*"],
      destinations: [{ server: LOCAL_SERVER, namespace: name === "platform" ? "monitoring" : "*" }],
      clusterResourceWhitelist: name === "platform" ? [{ group: "*", kind: "*" }] : [],
    },
  }));
}

function demoGitOpsProviders() {
  return [
    { kind: "argocd" as const, instanceId: INSTANCE_ID, name: "Argo CD", version: "2.14.2", healthy: true, namespace: ARGO_NS, appCount: DEMO_APPS.length },
  ];
}

/** Argo CD sources come from AppProject spec.sourceRepos. */
function demoGitOpsSources() {
  const projectRepos: Record<string, string[]> = {
    shop: [MANIFESTS_REPO],
    platform: [MANIFESTS_REPO, "https://prometheus-community.github.io/helm-charts"],
  };
  return Object.entries(projectRepos).flatMap(([project, repos]) =>
    repos.map((url) => {
      const org = repoOrg(url);
      return {
        name: project,
        namespace: ARGO_NS,
        provider: "argocd" as const,
        instanceId: INSTANCE_ID,
        kind: "AppProject",
        url,
        ...(org ? { repoOrg: org } : {}),
        ready: true,
      };
    }),
  );
}

/** Reverse index of resources on this cluster that an Argo CD app manages. */
function demoGitOpsOwnership() {
  return DEMO_APPS.filter((a) => !a.destCluster).flatMap((app) =>
    treeFor(app).map((n) => ({
      group: n.group,
      kind: n.kind,
      namespace: n.namespace,
      name: n.name,
      appName: app.name,
      appNamespace: ARGO_NS,
      appKind: "Application",
      provider: "argocd" as const,
      instanceId: INSTANCE_ID,
      syncStatus: app.sync,
      healthStatus: app.health,
      lastSyncedAt: ago(app.syncedMinutesAgo),
      lastSyncCommit: app.revision,
    })),
  );
}

/** Mirrors Manager.GetManagedClusters: local cluster first, then by name. */
function demoGitOpsClusters() {
  type Cluster = { name: string; server: string; provider: "argocd"; instanceId: string; appCount: number; healthy: number; degraded: number; outOfSync: number; isLocal: boolean };
  const byName = new Map<string, Cluster>();
  for (const app of DEMO_APPS) {
    const name = clusterName(app);
    let c = byName.get(name);
    if (!c) {
      c = { name, server: app.destServer, provider: "argocd", instanceId: INSTANCE_ID, appCount: 0, healthy: 0, degraded: 0, outOfSync: 0, isLocal: name === "in-cluster" };
      byName.set(name, c);
    }
    c.appCount++;
    if (app.health === "Healthy") c.healthy++;
    if (app.health === "Degraded") c.degraded++;
    if (app.sync === "OutOfSync") c.outOfSync++;
  }
  return [...byName.values()].sort((a, b) =>
    a.isLocal !== b.isLocal ? (a.isLocal ? -1 : 1) : a.name.localeCompare(b.name),
  );
}

/** Mirrors Manager.GetTopology: controller, app and cluster nodes. */
function demoGitOpsTopology() {
  const nodes: Array<Record<string, unknown>> = [
    { id: `ctrl:${INSTANCE_ID}`, kind: "controller", label: "Argo CD", provider: "argocd", instanceId: INSTANCE_ID, health: "Healthy", appCount: DEMO_APPS.length },
  ];
  const seen = new Set<string>();
  for (const app of DEMO_APPS) {
    nodes.push({
      id: `app:${ARGO_NS}/${app.name}`, kind: "app", label: app.name, provider: "argocd", instanceId: INSTANCE_ID,
      namespace: ARGO_NS, parentId: `ctrl:${INSTANCE_ID}`, health: app.health,
    });
    const cn = clusterName(app);
    if (!seen.has(cn)) {
      seen.add(cn);
      nodes.push({ id: `cluster:${cn}`, kind: "cluster", label: cn, appCount: DEMO_APPS.filter((a) => clusterName(a) === cn).length });
    }
  }
  return nodes;
}

/** Argo CD status.history, oldest first; the last entry is the live revision. */
function demoSyncHistory(app: DemoAppSpec) {
  const minutesAgo = [ARGO_FIRST_SYNC_MINUTES, 20160, 10080, 4320, app.syncedMinutesAgo].map((m) => Math.max(m, app.syncedMinutesAgo));
  const gitRevs = ["5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f80", "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d", "789bcd0e1f2a3b4c5d6e7f8091a2b3c4d5e6f7081", "def456a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d"];
  const last = minutesAgo.length - 1;
  return minutesAgo.map((minutes, i) => ({
    // A multi-source app records a revision per source, and no single one.
    ...(app.sources
      ? { revision: "", revisions: app.sources.map((src) => (src.chart || i === last ? src.revision : gitRevs[i]!)) }
      : { revision: i === last || app.chart ? app.revision : gitRevs[i]! }),
    deployedAt: ago(minutes),
    id: i + 1,
    source: app.repoURL,
    // Someone syncs an app without auto-sync by hand.
    initiatedBy: app.autoSync === false ? (i % 2 ? "admin@shopkube.io" : "maria.garcia@shopkube.io") : i === 2 ? "maria.garcia@shopkube.io" : "automated",
  }));
}


/** Kubernetes events on the Application object; type is lower-cased by the provider. */
function demoAppEvents(app: DemoAppSpec) {
  const short = app.revision.slice(0, 7);
  const events = [
    { type: "normal", reason: "OperationStarted", message: `Initiated automated sync to '${short}'`, timestamp: ago(app.syncedMinutesAgo + 1), component: "argocd-application-controller" },
    { type: "normal", reason: "OperationCompleted", message: `Sync operation to ${short} succeeded`, timestamp: ago(app.syncedMinutesAgo), component: "argocd-application-controller" },
  ];
  if (app.sync === "OutOfSync") {
    events.push({ type: "normal", reason: "ResourceUpdated", message: "Updated sync status: Synced -> OutOfSync", timestamp: ago(Math.max(1, app.syncedMinutesAgo - 30)), component: "argocd-application-controller" });
  }
  if (app.health !== "Healthy") {
    events.push({ type: "warning", reason: "ResourceUpdated", message: `Updated health status: Healthy -> ${app.health}`, timestamp: ago(Math.max(1, app.syncedMinutesAgo - 2)), component: "argocd-application-controller" });
  }
  return events.reverse();
}


const perAppRoutes: Array<readonly [string, () => unknown]> = DEMO_APPS.flatMap((app) => {
  const base = `/api/v1/gitops/providers/apps/${ARGO_NS}/${app.name}`;
  const list: Array<readonly [string, () => unknown]> = [
    [`${base}/tree`, () => envelope(treeFor(app))],
    [`${base}/events`, () => envelope(demoAppEvents(app))],
    [`${base}/history`, () => envelope(demoSyncHistory(app))],
    // Write operations (POST); the demo router matches on path only.
    [`${base}/sync`, () => envelope({ status: "Syncing", message: `Sync of ${app.name} started`, revision: app.revision })],
    [`${base}/refresh`, () => ({ message: "Application refresh triggered" })],
    [`${base}/terminate`, () => ({ message: "Sync operation terminated" })],
    [`${base}/rollback`, () => envelope({ status: "Syncing", message: `Rollback of ${app.name} started` })],
  ];
  return list;
});

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/gitops/providers", () => envelope(demoGitOpsProviders())],
  ["/api/v1/gitops/providers/apps", () => ({ data: DEMO_APPS.map(buildApp), total: DEMO_APPS.length })],
  ["/api/v1/gitops/providers/sources", () => envelope(demoGitOpsSources())],
  ["/api/v1/gitops/providers/ownership", () => { const refs = demoGitOpsOwnership(); return { data: refs, total: refs.length }; }],
  ["/api/v1/gitops/providers/clusters", () => { const c = demoGitOpsClusters(); return { data: c, total: c.length }; }],
  ["/api/v1/gitops/providers/topology", () => { const n = demoGitOpsTopology(); return { data: n, total: n.length }; }],
  ...perAppRoutes,
];
