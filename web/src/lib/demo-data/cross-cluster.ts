// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - cross-cluster diff, compare, drift and RBAC diff (POST routes).
 * Called from getDemoResponse with the request body. Shapes follow
 * internal/api/crosscluster_handlers.go: CrossClusterDiffResponse,
 * CrossClusterCompareResponse, CrossClusterDriftResponse and
 * CrossClusterRBACDiffResponse.
 *
 * Each cluster gets a small catalog of objects built from the same apps as
 * the current cluster (shopkube-prod-us-east-1). The other clusters run the
 * same manifests with overlays: staging has fewer replicas, a release
 * candidate of api-gateway and debug logging; eu-west lags one payment-service
 * release. shopkube-dev-local is unreachable.
 */
import { ApiError } from "@/lib/api";

const PROD = "shopkube-prod-us-east-1";
const STAGING = "shopkube-staging-us-east-1";
const EU = "shopkube-prod-eu-west-1";
const DEV = "shopkube-dev-local";
const UNREACHABLE: Record<string, string> = {
  [DEV]: "dial tcp 127.0.0.1:6443: connect: connection refused",
};

type Obj = Record<string, unknown>;

interface AppSpec {
  name: string;
  image: string;
  replicas: number;
  port: number;
}

/** Production apps in shopkube-prod-us-east-1 (DEPLOYMENT_SPECS / POD_SPECS in demo-data). */
const PROD_APPS: AppSpec[] = [
  { name: "api-gateway", image: "company/api-gateway:2.4.1", replicas: 3, port: 8080 },
  { name: "user-service", image: "company/user-service:1.8.0", replicas: 2, port: 3000 },
  { name: "order-processor", image: "company/order-processor:3.2.0", replicas: 1, port: 8081 },
  { name: "payment-service", image: "company/payment-service:1.3.2", replicas: 1, port: 9090 },
  { name: "notification-svc", image: "company/notification-svc:2.1.0", replicas: 1, port: 8082 },
  { name: "inventory-service", image: "company/inventory-service:1.5.3", replicas: 1, port: 8083 },
  { name: "email-worker", image: "company/email-worker:1.1.0", replicas: 1, port: 0 },
  { name: "search-api", image: "company/search-api:2.0.1", replicas: 1, port: 8084 },
];

/** Per-cluster overlays on top of PROD_APPS. */
const OVERLAYS: Record<string, { skip?: string[]; apps?: Record<string, Partial<AppSpec>>; logLevel: string; apiUrl: string }> = {
  [PROD]: { logLevel: "info", apiUrl: "https://api.example.com" },
  [STAGING]: {
    skip: ["inventory-service", "email-worker", "search-api"],
    apps: {
      "api-gateway": { image: "company/api-gateway:2.5.0-rc1", replicas: 1 },
      "user-service": { replicas: 1 },
    },
    logLevel: "debug",
    apiUrl: "https://api.staging.example.com",
  },
  [EU]: {
    skip: ["email-worker"],
    apps: {
      "api-gateway": { replicas: 2 },
      "payment-service": { image: "company/payment-service:1.3.1" },
    },
    logLevel: "info",
    apiUrl: "https://api.eu.example.com",
  },
};

function appsFor(ctx: string): AppSpec[] {
  const o = OVERLAYS[ctx];
  if (!o) return [];
  return PROD_APPS.filter((a) => !o.skip?.includes(a.name)).map((a) => ({ ...a, ...o.apps?.[a.name] }));
}

function deployment(a: AppSpec): Obj {
  const labels = { app: a.name };
  return {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: a.name, namespace: "production", labels },
    spec: {
      replicas: a.replicas,
      selector: { matchLabels: labels },
      strategy: { type: "RollingUpdate", rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } },
      template: {
        metadata: { labels },
        spec: {
          containers: [{
            name: a.name,
            image: a.image,
            ...(a.port ? { ports: [{ containerPort: a.port, protocol: "TCP" }] } : {}),
            resources: { requests: { cpu: "100m", memory: "128Mi" }, limits: { cpu: "500m", memory: "512Mi" } },
          }],
        },
      },
    },
  };
}

function service(a: AppSpec): Obj {
  return {
    apiVersion: "v1",
    kind: "Service",
    metadata: { name: a.name, namespace: "production", labels: { app: a.name } },
    spec: {
      type: a.name === "api-gateway" ? "LoadBalancer" : "ClusterIP",
      selector: { app: a.name },
      ports: [{ name: "http", port: a.name === "api-gateway" ? 80 : a.port, targetPort: a.port, protocol: "TCP" }],
    },
  };
}

function configMaps(ctx: string): Obj[] {
  const o = OVERLAYS[ctx];
  if (!o) return [];
  return [
    {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: "api-gateway-config", namespace: "production" },
      data: { "config.yaml": `server:\n  port: 8080\n  timeout: 30s\nlog_level: ${o.logLevel}`, API_URL: o.apiUrl },
    },
    {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: "user-service-config", namespace: "production" },
      data: { "application.properties": "spring.datasource.url=jdbc:postgresql://postgres:5432/users\nspring.redis.host=redis" },
    },
  ];
}

/** Objects of a resource type (plural name) in a cluster. */
function listObjects(ctx: string, resource: string, namespace?: string): Obj[] {
  let items: Obj[];
  switch (resource) {
    case "deployments": items = appsFor(ctx).map(deployment); break;
    case "services": items = appsFor(ctx).filter((a) => a.port).map(service); break;
    case "configmaps": items = configMaps(ctx); break;
    default: items = [];
  }
  return namespace ? items.filter((i) => (i.metadata as Obj).namespace === namespace) : items;
}

// Diff engine (a small port of compareObjects in crosscluster_handlers.go)

interface FieldDifference { path: string; type: "added" | "removed" | "changed"; sourceValue?: unknown; targetValue?: unknown }

const IDENTITY_KEYS: Record<string, string> = {
  "spec.template.spec.containers": "name",
  "spec.template.spec.containers.env": "name",
  "spec.template.spec.containers.ports": "containerPort",
  "spec.ports": "port",
};

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const join = (prefix: string, key: string) => (prefix ? `${prefix}.${key}` : key);
const stripIndexes = (path: string) => path.replace(/\[[^\]]*\]/g, "");

function compareValues(src: unknown, tgt: unknown, path: string): FieldDifference[] {
  if (isObj(src) && isObj(tgt)) return compareObjects(src, tgt, path);
  if (Array.isArray(src) && Array.isArray(tgt)) {
    const id = IDENTITY_KEYS[stripIndexes(path)];
    const diffs: FieldDifference[] = [];
    if (id) {
      const key = (v: unknown) => String(isObj(v) ? v[id] : v);
      const tIndex = new Map(tgt.map((v) => [key(v), v]));
      const sKeys = new Set(src.map(key));
      for (const s of src) {
        const p = `${path}[${id}=${key(s)}]`;
        if (!tIndex.has(key(s))) diffs.push({ path: p, type: "removed", sourceValue: s });
        else diffs.push(...compareValues(s, tIndex.get(key(s)), p));
      }
      for (const t of tgt) if (!sKeys.has(key(t))) diffs.push({ path: `${path}[${id}=${key(t)}]`, type: "added", targetValue: t });
      return diffs;
    }
    const n = Math.max(src.length, tgt.length);
    for (let i = 0; i < n; i++) {
      const p = `${path}[${i}]`;
      if (i >= tgt.length) diffs.push({ path: p, type: "removed", sourceValue: src[i] });
      else if (i >= src.length) diffs.push({ path: p, type: "added", targetValue: tgt[i] });
      else diffs.push(...compareValues(src[i], tgt[i], p));
    }
    return diffs;
  }
  return JSON.stringify(src) === JSON.stringify(tgt) ? [] : [{ path, type: "changed", sourceValue: src, targetValue: tgt }];
}

function compareObjects(src: Obj, tgt: Obj, prefix = ""): FieldDifference[] {
  const diffs: FieldDifference[] = [];
  for (const key of Object.keys(src).sort()) {
    const p = join(prefix, key);
    if (!(key in tgt)) diffs.push({ path: p, type: "removed", sourceValue: src[key] });
    else diffs.push(...compareValues(src[key], tgt[key], p));
  }
  for (const key of Object.keys(tgt).sort()) {
    if (!(key in src)) diffs.push({ path: join(prefix, key), type: "added", targetValue: tgt[key] });
  }
  return diffs;
}

const CRITICAL_PATHS = ["spec.replicas", "spec.template.spec.containers", "spec.template.spec.initContainers", "spec.ports", "spec.rules", "spec.tls", "data", "stringData"];
const WARNING_PATHS = ["metadata.labels", "metadata.annotations", "spec.selector"];

function classify(diffs: FieldDifference[]): "critical" | "warning" | "info" {
  if (diffs.some((d) => CRITICAL_PATHS.some((p) => d.path.startsWith(p)))) return "critical";
  if (diffs.some((d) => WARNING_PATHS.some((p) => d.path.startsWith(p)))) return "warning";
  return "info";
}

const summarize = (diffs: FieldDifference[]) => ({
  added: diffs.filter((d) => d.type === "added").length,
  removed: diffs.filter((d) => d.type === "removed").length,
  changed: diffs.filter((d) => d.type === "changed").length,
  total: diffs.length,
});

const gvrKey = (r: { group?: string; version?: string; resource?: string }) =>
  r.group ? `${r.group}/${r.version}/${r.resource}` : `${r.version}/${r.resource}`;

function unreachable(ctx: string): never {
  throw new Error(`failed to connect to cluster "${ctx}": ${UNREACHABLE[ctx]}`);
}

// Route handlers

interface DiffBody { sourceContext?: string; targetContext?: string; group?: string; version?: string; resource?: string; namespace?: string; name?: string }

function diff(body: DiffBody) {
  const source = body.sourceContext || PROD;
  const target = body.targetContext || STAGING;
  const resource = body.resource || "deployments";
  const namespace = body.namespace || "production";
  const name = body.name || "api-gateway";
  for (const ctx of [source, target]) if (UNREACHABLE[ctx]) unreachable(ctx);
  const find = (ctx: string) => listObjects(ctx, resource, namespace).find((o) => (o.metadata as Obj).name === name);
  const src = find(source);
  const tgt = find(target);
  // As the server answers an object one side or both lack.
  const what = `${resource}/${name}`;
  if (!src && !tgt) throw new ApiError(404, "Not Found", { error: "not_found", message: `${what} is in neither "${source}" nor "${target}"` });
  if (!src) throw new ApiError(404, "Not Found", { error: "not_found_in_source", message: `${what} is only in "${target}": "${source}" has none of that name` });
  if (!tgt) throw new ApiError(404, "Not Found", { error: "not_found_in_target", message: `${what} is only in "${source}": "${target}" has none of that name` });
  const differences = compareObjects(src, tgt);
  return {
    sourceContext: source,
    targetContext: target,
    resource,
    namespace,
    name,
    differences,
    sourceRaw: src,
    targetRaw: tgt,
    summary: summarize(differences),
  };
}

interface CompareBody { contexts?: string[]; resource?: string; namespace?: string }

function compare(body: CompareBody) {
  const contexts = body.contexts?.length ? body.contexts : [PROD, STAGING, EU];
  const resource = body.resource || "deployments";
  const results: Record<string, { items: Obj[]; error?: string; itemCount: number }> = {};
  for (const ctx of contexts) {
    if (UNREACHABLE[ctx]) {
      results[ctx] = { items: [], error: `failed to connect: ${UNREACHABLE[ctx]}`, itemCount: 0 };
      continue;
    }
    const items = listObjects(ctx, resource, body.namespace || undefined);
    results[ctx] = { items, itemCount: items.length };
  }
  return {
    results,
    resource,
    completedClusters: contexts.filter((c) => !UNREACHABLE[c]).length,
    totalClusters: contexts.length,
  };
}

interface DriftBody { referenceContext?: string; targetContexts?: string[]; resources?: Array<{ group?: string; version?: string; resource?: string }>; namespaces?: string[] }

function drift(body: DriftBody) {
  const reference = body.referenceContext || PROD;
  const targets = body.targetContexts?.length ? body.targetContexts : [STAGING, EU];
  const resources = body.resources?.length ? body.resources : [{ group: "apps", version: "v1", resource: "deployments" }];
  if (UNREACHABLE[reference]) unreachable(reference);
  const inNamespaces = (o: Obj) => !body.namespaces?.length || body.namespaces.includes((o.metadata as { namespace?: string }).namespace ?? "");
  const driftItems: Array<{ resource: string; name: string; namespace?: string; severity: string; sourceCluster: string; targetCluster: string; differences: FieldDifference[]; missingInTarget?: boolean }> = [];
  const errors: Array<{ cluster: string; reason: string; message: string }> = [];
  for (const target of targets) {
    if (target === reference) continue;
    if (UNREACHABLE[target]) {
      // As the server: a cluster that doesn't answer is named, not skipped.
      errors.push({ cluster: target, reason: "no_answer", message: UNREACHABLE[target] });
      continue;
    }
    for (const r of resources) {
      const ref = listObjects(reference, r.resource ?? "").filter(inNamespaces);
      const refIndex = new Map(ref.map((o) => [`${String((o.metadata as Obj).namespace)}/${String((o.metadata as Obj).name)}`, o]));
      const seen = new Set<string>();
      for (const t of listObjects(target, r.resource ?? "").filter(inNamespaces)) {
        const meta = t.metadata as Obj;
        const key = `${String(meta.namespace)}/${String(meta.name)}`;
        seen.add(key);
        const s = refIndex.get(key);
        if (!s) continue;
        const differences = compareObjects(s, t);
        if (!differences.length) continue;
        driftItems.push({
          resource: gvrKey(r),
          name: String(meta.name),
          namespace: String(meta.namespace),
          severity: classify(differences),
          sourceCluster: reference,
          targetCluster: target,
          differences,
        });
      }
      // The reference's objects the target lacks, but those a controller owns.
      for (const [key, o] of refIndex) {
        const meta = o.metadata as { name?: string; namespace?: string; ownerReferences?: Array<{ controller?: boolean }> };
        if (seen.has(key) || meta.ownerReferences?.some((ref) => ref.controller)) continue;
        driftItems.push({
          resource: gvrKey(r),
          name: meta.name ?? "",
          namespace: meta.namespace,
          severity: "critical",
          sourceCluster: reference,
          targetCluster: target,
          differences: [],
          missingInTarget: true,
        });
      }
    }
  }
  return {
    referenceContext: reference,
    driftItems,
    errors,
    summary: {
      critical: driftItems.filter((d) => d.severity === "critical").length,
      warning: driftItems.filter((d) => d.severity === "warning").length,
      info: driftItems.filter((d) => d.severity === "info").length,
      totalResources: new Set(driftItems.map((d) => `${d.resource}/${d.namespace ?? ""}/${d.name}`)).size,
      totalClusters: targets.length,
    },
  };
}

interface Permission { roleName: string; roleKind: string; namespace?: string; apiGroups: string[]; resources: string[]; verbs: string[] }

const POD_READER: Permission = { roleName: "pod-reader", roleKind: "Role", namespace: "production", apiGroups: [""], resources: ["pods", "pods/log"], verbs: ["get", "list", "watch"] };
const DEPLOY_MANAGER: Permission = { roleName: "deployment-manager", roleKind: "Role", namespace: "production", apiGroups: ["apps"], resources: ["deployments", "replicasets"], verbs: ["get", "list", "watch", "update", "patch"] };
const CONFIGMAP_EDITOR: Permission = { roleName: "configmap-editor", roleKind: "Role", namespace: "staging", apiGroups: [""], resources: ["configmaps"], verbs: ["get", "list", "watch", "create", "update", "delete"] };
const CLUSTER_ADMIN: Permission = { roleName: "cluster-admin", roleKind: "ClusterRole", apiGroups: ["*"], resources: ["*"], verbs: ["*"] };

/** Permissions by "Kind/name" subject, per cluster. Prod matches the RoleBindings in demo-data.ts. */
const RBAC: Record<string, Record<string, Permission[]>> = {
  [PROD]: {
    "User/developer@example.com": [POD_READER],
    "ServiceAccount/ci-bot": [DEPLOY_MANAGER],
    "Group/qa-team": [CONFIGMAP_EDITOR],
    "User/admin@example.com": [CLUSTER_ADMIN],
  },
  [STAGING]: {
    // Developers may deploy to staging.
    "User/developer@example.com": [POD_READER, DEPLOY_MANAGER],
    "ServiceAccount/ci-bot": [DEPLOY_MANAGER],
    "Group/qa-team": [CONFIGMAP_EDITOR, POD_READER],
    "User/admin@example.com": [CLUSTER_ADMIN],
  },
  [EU]: {
    "User/developer@example.com": [{ ...POD_READER, resources: ["pods"] }],
    "ServiceAccount/ci-bot": [{ ...DEPLOY_MANAGER, verbs: ["get", "list", "watch", "update"] }],
    "User/admin@example.com": [CLUSTER_ADMIN],
  },
};

const permKey = (p: Permission) =>
  [p.roleKind, p.roleName, p.namespace ?? "", [...p.apiGroups].sort().join(","), [...p.resources].sort().join(","), [...p.verbs].sort().join(",")].join(":");

interface RBACBody { sourceContext?: string; targetContext?: string; subjectKind?: string; subjectName?: string; namespace?: string }

function rbacDiff(body: RBACBody) {
  const source = body.sourceContext || PROD;
  const target = body.targetContext || STAGING;
  const subjectKind = body.subjectKind || "User";
  const subjectName = body.subjectName || "developer@example.com";
  for (const ctx of [source, target]) if (UNREACHABLE[ctx]) unreachable(ctx);
  const perms = (ctx: string) =>
    (RBAC[ctx]?.[`${subjectKind}/${subjectName}`] ?? []).filter((p) => !body.namespace || !p.namespace || p.namespace === body.namespace);
  const sourcePermissions = perms(source);
  const targetPermissions = perms(target);
  const sKeys = new Set(sourcePermissions.map(permKey));
  const tKeys = new Set(targetPermissions.map(permKey));
  const onlyInSource = sourcePermissions.filter((p) => !tKeys.has(permKey(p)));
  const onlyInTarget = targetPermissions.filter((p) => !sKeys.has(permKey(p)));
  return {
    sourceContext: source,
    targetContext: target,
    subjectKind,
    subjectName,
    sourcePermissions,
    targetPermissions,
    onlyInSource,
    onlyInTarget,
    summary: {
      totalSource: sourcePermissions.length,
      totalTarget: targetPermissions.length,
      onlyInSourceCount: onlyInSource.length,
      onlyInTargetCount: onlyInTarget.length,
    },
  };
}

/** Return the response body (without envelope) for a cross-cluster POST, or undefined. */
export function demoCrossCluster(path: string, body: unknown): unknown {
  const b = (typeof body === "string" ? JSON.parse(body) : body ?? {}) as Record<string, never>;
  switch (path) {
    case "/api/v1/cross-cluster/diff":
      return diff(b);
    case "/api/v1/cross-cluster/compare":
      return compare(b);
    case "/api/v1/cross-cluster/drift":
      return drift(b);
    case "/api/v1/cross-cluster/rbac-diff":
      return rbacDiff(b);
    default:
      return undefined;
  }
}
