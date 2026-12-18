// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The demo cluster's custom resources: the objects behind its CRDs, as
 * the API server lists them for /api/v1/objects (with the CRD's printer
 * columns when the list asks for its table) and returns them one at a
 * time. They agree with the demo's other pages: the Certificates page's
 * cert-manager certificates, the Argo CD applications, the Kyverno
 * policies. Kinds the demo has nothing of (HTTPRoutes, ScrapeConfigs…)
 * list empty, as on a cluster with the operator installed and unused.
 */
import { ApiError } from "@/lib/api";

import { demoCertificatesFor } from "./certificates";
import { demoArgoApplications, demoArgoProjects } from "./gitops";
import { ago } from "./helpers";
import { demoKyvernoResults } from "./policy";

/** The API groups the demo's operators add with CustomResourceDefinitions; metrics.k8s.io is an APIService. */
export const CRD_GROUPS = new Set(["monitoring.coreos.com", "cert-manager.io", "acme.cert-manager.io", "argoproj.io", "kyverno.io", "wgpolicyk8s.io", "snapshot.storage.k8s.io", "gateway.networking.k8s.io", "autoscaling.k8s.io"]);

/** Custom kinds the demo serves from its own generators instead (they have hand-written columns). */
const OWN_GENERATOR = new Set(["autoscaling.k8s.io/verticalpodautoscalers"]);

interface PrinterColumn { name: string; type: string; jsonPath: string; priority?: number; description?: string }

type Obj = { apiVersion?: string; kind?: string; metadata: { name: string; namespace?: string; uid?: string; creationTimestamp?: string; labels?: Record<string, string>; annotations?: Record<string, string> }; [field: string]: unknown };

const AGE: PrinterColumn = { name: "Age", type: "date", jsonPath: ".metadata.creationTimestamp" };
const ready = (type = "Ready"): PrinterColumn => ({ name: type, type: "string", jsonPath: `.status.conditions[?(@.type=="${type}")].status` });
const readyMessage: PrinterColumn = { name: "Status", type: "string", jsonPath: '.status.conditions[?(@.type=="Ready")].message', priority: 1 };

/** additionalPrinterColumns of the demo CRDs that have them, by CRD name, as the operators' own CRDs define them. */
export const DEMO_PRINTER_COLUMNS: Record<string, PrinterColumn[]> = {
  "certificates.cert-manager.io": [ready(), { name: "Secret", type: "string", jsonPath: ".spec.secretName" }, { name: "Issuer", type: "string", jsonPath: ".spec.issuerRef.name", priority: 1 }, readyMessage, AGE],
  "certificaterequests.cert-manager.io": [ready("Approved"), ready("Denied"), ready(), { name: "Issuer", type: "string", jsonPath: ".spec.issuerRef.name" }, { name: "Requester", type: "string", jsonPath: ".spec.username" }, readyMessage, AGE],
  "issuers.cert-manager.io": [ready(), readyMessage, AGE],
  "clusterissuers.cert-manager.io": [ready(), readyMessage, AGE],
  "orders.acme.cert-manager.io": [{ name: "State", type: "string", jsonPath: ".status.state" }, { name: "Issuer", type: "string", jsonPath: ".spec.issuerRef.name", priority: 1 }, { name: "Reason", type: "string", jsonPath: ".status.reason", priority: 1 }, AGE],
  "challenges.acme.cert-manager.io": [{ name: "State", type: "string", jsonPath: ".status.state" }, { name: "Domain", type: "string", jsonPath: ".spec.dnsName" }, { name: "Reason", type: "string", jsonPath: ".status.reason", priority: 1 }, AGE],
  "applications.argoproj.io": [{ name: "Sync Status", type: "string", jsonPath: ".status.sync.status" }, { name: "Health Status", type: "string", jsonPath: ".status.health.status" }, { name: "Revision", type: "string", jsonPath: ".status.sync.revision", priority: 10 }, { name: "Project", type: "string", jsonPath: ".spec.project", priority: 10 }],
  "prometheuses.monitoring.coreos.com": [{ name: "Version", type: "string", jsonPath: ".spec.version" }, { name: "Desired", type: "integer", jsonPath: ".spec.replicas" }, { name: "Ready", type: "integer", jsonPath: ".status.availableReplicas" }, ready("Reconciled"), ready("Available"), AGE],
  "alertmanagers.monitoring.coreos.com": [{ name: "Version", type: "string", jsonPath: ".spec.version" }, { name: "Replicas", type: "integer", jsonPath: ".spec.replicas" }, { name: "Ready", type: "integer", jsonPath: ".status.availableReplicas" }, ready("Reconciled"), ready("Available"), AGE],
  "clusterpolicies.kyverno.io": [{ name: "Admission", type: "boolean", jsonPath: ".spec.admission" }, { name: "Background", type: "boolean", jsonPath: ".spec.background" }, { name: "Validate Action", type: "string", jsonPath: ".spec.validationFailureAction" }, ready(), AGE, { name: "Message", type: "string", jsonPath: '.status.conditions[?(@.type=="Ready")].message', priority: 1 }],
  "policyreports.wgpolicyk8s.io": [{ name: "Kind", type: "string", jsonPath: ".scope.kind", priority: 1 }, { name: "Name", type: "string", jsonPath: ".scope.name", priority: 1 }, { name: "Pass", type: "integer", jsonPath: ".summary.pass" }, { name: "Fail", type: "integer", jsonPath: ".summary.fail" }, { name: "Warn", type: "integer", jsonPath: ".summary.warn" }, { name: "Error", type: "integer", jsonPath: ".summary.error" }, { name: "Skip", type: "integer", jsonPath: ".summary.skip" }, AGE],
  "volumesnapshotclasses.snapshot.storage.k8s.io": [{ name: "Driver", type: "string", jsonPath: ".driver" }, { name: "DeletionPolicy", type: "string", jsonPath: ".deletionPolicy" }, AGE],
  "volumesnapshots.snapshot.storage.k8s.io": [{ name: "ReadyToUse", type: "boolean", jsonPath: ".status.readyToUse" }, { name: "SourcePVC", type: "string", jsonPath: ".spec.source.persistentVolumeClaimName" }, { name: "RestoreSize", type: "string", jsonPath: ".status.restoreSize" }, { name: "SnapshotClass", type: "string", jsonPath: ".spec.volumeSnapshotClassName" }, { name: "SnapshotContent", type: "string", jsonPath: ".status.boundVolumeSnapshotContentName" }, { name: "CreationTime", type: "date", jsonPath: ".status.creationTime" }, AGE],
  "volumesnapshotcontents.snapshot.storage.k8s.io": [{ name: "ReadyToUse", type: "boolean", jsonPath: ".status.readyToUse" }, { name: "RestoreSize", type: "integer", jsonPath: ".status.restoreSize" }, { name: "DeletionPolicy", type: "string", jsonPath: ".spec.deletionPolicy" }, { name: "Driver", type: "string", jsonPath: ".spec.driver" }, { name: "VolumeSnapshot", type: "string", jsonPath: ".spec.volumeSnapshotRef.name" }, { name: "VolumeSnapshotNamespace", type: "string", jsonPath: ".spec.volumeSnapshotRef.namespace" }, AGE],
};

const condition = (type: string, status: "True" | "False", reason: string, message: string, minutes = 60) => ({ type, status, reason, message, lastTransitionTime: ago(minutes), observedGeneration: 1 });

type DemoCert = { name: string; namespace: string; source: string; status: string; statusReason?: string; dnsNames?: string[]; notBefore?: string; notAfter?: string; certManagerIssuerRef?: string; certManagerReady?: boolean; certificateName?: string; secretName?: string };

/** The cert-manager Certificates behind the Certificates page's cert-manager rows. */
function certManagerCerts(): { cert: DemoCert; name: string; issuer: { kind: string; name: string } }[] {
  const certs = demoCertificatesFor("").certificates as DemoCert[];
  return certs.filter((c) => c.source === "cert-manager" && c.certManagerIssuerRef).map((cert) => {
    const [kind = "ClusterIssuer", name = ""] = cert.certManagerIssuerRef!.split("/");
    return { cert, name: cert.certificateName ?? cert.name, issuer: { kind, name } };
  });
}

function certificates(): Obj[] {
  return certManagerCerts().map(({ cert, name, issuer }) => {
    const secretName = cert.secretName ?? cert.name;
    const conditions = cert.certManagerReady
      ? [condition("Ready", "True", "Ready", "Certificate is up to date and has not expired")]
      : cert.status === "issue-failed"
        ? [condition("Ready", "False", "Failed", cert.statusReason ?? ""), condition("Issuing", "False", "Failed", cert.statusReason ?? "", 45)]
        : [condition("Ready", "False", "DoesNotExist", cert.statusReason ?? "", 5), condition("Issuing", "True", "DoesNotExist", cert.statusReason ?? "", 5)];
    return {
      // The one still issuing was made when its Issuing event says.
      metadata: { name, namespace: cert.namespace, creationTimestamp: ago(cert.notBefore ? 130_000 : cert.status === "issuing" ? 5 : 50) },
      spec: { secretName, dnsNames: cert.dnsNames ?? [], issuerRef: { group: "cert-manager.io", ...issuer }, privateKey: { algorithm: "RSA", size: 2048, rotationPolicy: "Always" } },
      status: {
        conditions,
        ...(cert.notAfter && { notBefore: cert.notBefore, notAfter: cert.notAfter, renewalTime: new Date(Date.parse(cert.notAfter) - 30 * 86_400_000).toISOString(), revision: 3 }),
        ...(cert.status === "issue-failed" && { failedIssuanceAttempts: 4, lastFailureTime: ago(45) }),
      },
    };
  });
}

/** The order the Certificates page's failed certificate names in its message. */
const FAILED_ORDER = "payments-api-1-2738400";

function certificateRequests(): Obj[] {
  return certManagerCerts().map(({ cert, name, issuer }) => {
    const failed = cert.status === "issue-failed";
    const pending = cert.status === "issuing";
    return {
      metadata: { name: `${name}-1`, namespace: cert.namespace, creationTimestamp: ago(pending ? 5 : failed ? 45 : 130_000), annotations: { "cert-manager.io/certificate-name": name, "cert-manager.io/certificate-revision": "1" } },
      spec: { issuerRef: { group: "cert-manager.io", ...issuer }, usages: ["digital signature", "key encipherment"], username: "system:serviceaccount:cert-manager:cert-manager", request: "LS0tLS1CRUdJTiBDRVJUSUZJQ0FURSBSRVFVRVNULS0tLS0K" },
      status: {
        conditions: [
          condition("Approved", "True", "cert-manager.io", "Certificate request has been approved by cert-manager.io"),
          failed ? condition("Ready", "False", "Failed", `Failed to wait for order resource "${FAILED_ORDER}" to become ready: order is in "invalid" state`, 45)
            : pending ? condition("Ready", "False", "Pending", `Waiting on certificate issuance from order ${cert.namespace}/${name}-1-1830264: "pending"`, 5)
              : condition("Ready", "True", "Issued", "Certificate fetched from issuer successfully"),
        ],
        ...(failed && { failureTime: ago(45) }),
      },
    };
  });
}

function orders(): Obj[] {
  return certManagerCerts().map(({ cert, name, issuer }) => {
    const failed = cert.status === "issue-failed";
    const pending = cert.status === "issuing";
    return {
      metadata: { name: failed ? FAILED_ORDER : `${name}-1-1830264`, namespace: cert.namespace, creationTimestamp: ago(pending ? 5 : failed ? 45 : 130_000) },
      spec: { issuerRef: { group: "cert-manager.io", ...issuer }, dnsNames: cert.dnsNames ?? [], request: "LS0tLS1CRUdJTiBDRVJUSUZJQ0FURSBSRVFVRVNULS0tLS0K" },
      status: {
        state: failed ? "invalid" : pending ? "pending" : "valid",
        url: `https://acme-v02.api.letsencrypt.org/acme/order/1803573/${failed ? "2738400" : "1830264"}`,
        ...(failed && { reason: "403 urn:ietf:params:acme:error:unauthorized: Invalid response from http://pay.example.com/.well-known/acme-challenge/", failureTime: ago(45) }),
      },
    };
  });
}

function challenges(): Obj[] {
  return certManagerCerts().filter(({ cert }) => cert.status === "issue-failed" || cert.status === "issuing").map(({ cert, name, issuer }) => {
    const failed = cert.status === "issue-failed";
    return {
      metadata: { name: `${failed ? FAILED_ORDER : `${name}-1-1830264`}-1590137123`, namespace: cert.namespace, creationTimestamp: ago(failed ? 45 : 5) },
      spec: { dnsName: cert.dnsNames?.[0] ?? "", type: "HTTP-01", issuerRef: { group: "cert-manager.io", ...issuer }, solver: { http01: { ingress: { ingressClassName: "nginx" } } } },
      status: failed
        ? { state: "invalid", processing: false, presented: false, reason: "Error accepting authorization: acme: authorization error for pay.example.com: 403 urn:ietf:params:acme:error:unauthorized: Invalid response from http://pay.example.com/.well-known/acme-challenge/" }
        : { state: "pending", processing: true, presented: true, reason: "Waiting for HTTP-01 challenge propagation: wrong status code '404', expected '200'" },
    };
  });
}

function clusterIssuers(): Obj[] {
  const acme = (name: string, server: string) => ({
    metadata: { name, creationTimestamp: ago(200_000) },
    spec: { acme: { email: "platform@example.com", server, privateKeySecretRef: { name: `${name}-account-key` }, solvers: [{ http01: { ingress: { ingressClassName: "nginx" } } }] } },
    status: { acme: { uri: `${server.replace("/directory", "")}/acme/acct/1803573`, lastRegisteredEmail: "platform@example.com" }, conditions: [condition("Ready", "True", "ACMEAccountRegistered", "The ACME account was registered with the ACME server", 200_000)] },
  });
  return [acme("letsencrypt-prod", "https://acme-v02.api.letsencrypt.org/directory"), acme("letsencrypt-staging", "https://acme-staging-v02.api.letsencrypt.org/directory")];
}

function issuers(): Obj[] {
  return [{
    metadata: { name: "internal-ca", namespace: "cert-manager", creationTimestamp: ago(200_000) },
    spec: { ca: { secretName: "cert-manager-ca-key-pair" } },
    status: { conditions: [condition("Ready", "True", "KeyPairVerified", "Signing CA verified", 200_000)] },
  }];
}

function prometheuses(): Obj[] {
  return [{
    metadata: { name: "prometheus", namespace: "monitoring", creationTimestamp: ago(20160), labels: { "app.kubernetes.io/managed-by": "Helm", release: "prometheus" } },
    spec: { version: "v3.2.1", replicas: 1, retention: "15d", serviceMonitorSelector: { matchLabels: { release: "prometheus" } }, ruleSelector: { matchLabels: { release: "prometheus" } }, storage: { volumeClaimTemplate: { spec: { storageClassName: "gp3", resources: { requests: { storage: "100Gi" } } } } } },
    status: { replicas: 1, availableReplicas: 1, updatedReplicas: 1, unavailableReplicas: 0, paused: false, conditions: [condition("Available", "True", "", "", 20000), condition("Reconciled", "True", "", "", 30)] },
  }];
}

function alertmanagers(): Obj[] {
  return [{
    metadata: { name: "alertmanager", namespace: "monitoring", creationTimestamp: ago(20160), labels: { "app.kubernetes.io/managed-by": "Helm", release: "prometheus" } },
    spec: { version: "v0.28.1", replicas: 1, retention: "120h" },
    status: { replicas: 1, availableReplicas: 1, updatedReplicas: 1, unavailableReplicas: 0, paused: false, conditions: [condition("Available", "True", "", "", 20000), condition("Reconciled", "True", "", "", 30)] },
  }];
}

function serviceMonitors(): Obj[] {
  const monitor = (name: string, namespace: string, port: string) => ({
    metadata: { name, namespace, creationTimestamp: ago(20000), labels: { release: "prometheus" } },
    spec: { selector: { matchLabels: { app: name } }, endpoints: [{ port, interval: "30s", path: "/metrics" }] },
  });
  return [monitor("api-gateway", "production", "http"), monitor("order-processor", "production", "metrics"), monitor("payment-service", "production", "metrics"), monitor("node-exporter", "monitoring", "metrics")];
}

function prometheusRules(): Obj[] {
  const rules = (name: string, group: string, list: { alert: string; expr: string; for: string; severity: string; summary: string }[]) => ({
    metadata: { name, namespace: "monitoring", creationTimestamp: ago(20160), labels: { release: "prometheus" } },
    spec: { groups: [{ name: group, rules: list.map((r) => ({ alert: r.alert, expr: r.expr, for: r.for, labels: { severity: r.severity }, annotations: { summary: r.summary } })) }] },
  });
  return [
    rules("prometheus-kubernetes-apps", "kubernetes-apps", [
      { alert: "KubePodCrashLooping", expr: 'max_over_time(kube_pod_container_status_waiting_reason{reason="CrashLoopBackOff"}[5m]) >= 1', for: "15m", severity: "critical", summary: "Pod is crash looping." },
      { alert: "KubePodNotReady", expr: 'sum by (namespace, pod) (kube_pod_status_phase{phase=~"Pending|Unknown|Failed"}) > 0', for: "15m", severity: "warning", summary: "Pod has been in a non-ready state for more than 15 minutes." },
    ]),
    rules("prometheus-kubernetes-storage", "kubernetes-storage", [
      { alert: "KubePersistentVolumeFillingUp", expr: "kubelet_volume_stats_available_bytes / kubelet_volume_stats_capacity_bytes < 0.15", for: "1h", severity: "warning", summary: "PersistentVolume is filling up." },
    ]),
    rules("prometheus-kubernetes-resources", "kubernetes-resources", [
      { alert: "CPUThrottlingHigh", expr: "sum(increase(container_cpu_cfs_throttled_periods_total[5m])) by (container, pod, namespace) / sum(increase(container_cpu_cfs_periods_total[5m])) by (container, pod, namespace) > 0.25", for: "15m", severity: "info", summary: "Processes experience elevated CPU throttling." },
    ]),
  ];
}

/** One ClusterPolicy per policy the demo's Kyverno results name. */
function clusterPolicies(): Obj[] {
  const byPolicy = new Map<string, ReturnType<typeof demoKyvernoResults>>();
  for (const r of demoKyvernoResults()) byPolicy.set(r.policy, [...(byPolicy.get(r.policy) ?? []), r]);
  return [...byPolicy].map(([name, results]) => {
    const first = results[0]!;
    return {
      metadata: { name, creationTimestamp: ago(25920), annotations: { "policies.kyverno.io/category": first.category, ...(first.severity && { "policies.kyverno.io/severity": first.severity }) } },
      spec: {
        admission: true,
        background: true,
        validationFailureAction: first.action === "deny" ? "Enforce" : "Audit",
        rules: [...new Set(results.map((r) => r.rule))].map((rule) => ({ name: rule, match: { any: [{ resources: { kinds: [...new Set(results.map((r) => r.resourceKind))] } }] }, validate: { message: first.message.replace(/^validation error: /, "").split(". rule")[0] } })),
      },
      status: { conditions: [condition("Ready", "True", "Succeeded", "Ready", 25000)], rulecount: { validate: 1, generate: 0, mutate: 0, verifyimages: 0 } },
    };
  });
}

/** One PolicyReport per namespace with results, as Kyverno's reports controller writes them. */
function policyReports(): Obj[] {
  const byNs = new Map<string, ReturnType<typeof demoKyvernoResults>>();
  for (const r of demoKyvernoResults()) if (r.resourceNamespace) byNs.set(r.resourceNamespace, [...(byNs.get(r.resourceNamespace) ?? []), r]);
  return [...byNs].map(([namespace, results]) => ({
    metadata: { name: `polr-ns-${namespace}`, namespace, creationTimestamp: ago(1440), labels: { "app.kubernetes.io/managed-by": "kyverno" } },
    results: results.map((r) => ({ policy: r.policy, rule: r.rule, result: r.action === "warn" ? "warn" : "fail", message: r.message, severity: r.severity || undefined, category: r.category, resources: [{ kind: r.resourceKind, name: r.resourceName, namespace }] })),
    summary: { pass: 14, fail: results.filter((r) => r.action !== "warn").length, warn: results.filter((r) => r.action === "warn").length, error: 0, skip: 0 },
  }));
}

function snapshotClasses(): Obj[] {
  return [{ metadata: { name: "ebs-csi-snapclass", creationTimestamp: ago(86400), annotations: { "snapshot.storage.kubernetes.io/is-default-class": "true" } }, driver: "ebs.csi.aws.com", deletionPolicy: "Retain" }];
}

/** Last night's snapshot of the postgres volume, and the content behind it. */
const SNAPSHOT = { name: "postgres-data-nightly", namespace: "production", content: "snapcontent-6b1f0c2e-91d4-4a77-b8f3-2a0de5c1f7a9", minutes: 600 };

function volumeSnapshots(): Obj[] {
  return [{
    metadata: { name: SNAPSHOT.name, namespace: SNAPSHOT.namespace, creationTimestamp: ago(SNAPSHOT.minutes) },
    spec: { volumeSnapshotClassName: "ebs-csi-snapclass", source: { persistentVolumeClaimName: "postgres-data" } },
    status: { readyToUse: true, restoreSize: "50Gi", boundVolumeSnapshotContentName: SNAPSHOT.content, creationTime: ago(SNAPSHOT.minutes) },
  }];
}

function volumeSnapshotContents(): Obj[] {
  return [{
    metadata: { name: SNAPSHOT.content, creationTimestamp: ago(SNAPSHOT.minutes) },
    spec: { driver: "ebs.csi.aws.com", deletionPolicy: "Retain", volumeSnapshotClassName: "ebs-csi-snapclass", source: { volumeHandle: "vol-0a1b2c3d4e5f60718" }, volumeSnapshotRef: { kind: "VolumeSnapshot", name: SNAPSHOT.name, namespace: SNAPSHOT.namespace } },
    status: { readyToUse: true, restoreSize: 53_687_091_200, snapshotHandle: "snap-0f9e8d7c6b5a43210", creationTime: Date.parse(ago(SNAPSHOT.minutes)) * 1_000_000 },
  }];
}

interface CustomKind { apiVersion: string; kind: string; items: () => Obj[] }

const KINDS: Record<string, CustomKind> = {
  "cert-manager.io/certificates": { apiVersion: "cert-manager.io/v1", kind: "Certificate", items: certificates },
  "cert-manager.io/certificaterequests": { apiVersion: "cert-manager.io/v1", kind: "CertificateRequest", items: certificateRequests },
  "cert-manager.io/issuers": { apiVersion: "cert-manager.io/v1", kind: "Issuer", items: issuers },
  "cert-manager.io/clusterissuers": { apiVersion: "cert-manager.io/v1", kind: "ClusterIssuer", items: clusterIssuers },
  "acme.cert-manager.io/orders": { apiVersion: "acme.cert-manager.io/v1", kind: "Order", items: orders },
  "acme.cert-manager.io/challenges": { apiVersion: "acme.cert-manager.io/v1", kind: "Challenge", items: challenges },
  "argoproj.io/applications": { apiVersion: "argoproj.io/v1alpha1", kind: "Application", items: demoArgoApplications },
  "argoproj.io/appprojects": { apiVersion: "argoproj.io/v1alpha1", kind: "AppProject", items: demoArgoProjects },
  "monitoring.coreos.com/prometheuses": { apiVersion: "monitoring.coreos.com/v1", kind: "Prometheus", items: prometheuses },
  "monitoring.coreos.com/alertmanagers": { apiVersion: "monitoring.coreos.com/v1", kind: "Alertmanager", items: alertmanagers },
  "monitoring.coreos.com/servicemonitors": { apiVersion: "monitoring.coreos.com/v1", kind: "ServiceMonitor", items: serviceMonitors },
  "monitoring.coreos.com/prometheusrules": { apiVersion: "monitoring.coreos.com/v1", kind: "PrometheusRule", items: prometheusRules },
  "kyverno.io/clusterpolicies": { apiVersion: "kyverno.io/v1", kind: "ClusterPolicy", items: clusterPolicies },
  "wgpolicyk8s.io/policyreports": { apiVersion: "wgpolicyk8s.io/v1alpha2", kind: "PolicyReport", items: policyReports },
  "snapshot.storage.k8s.io/volumesnapshotclasses": { apiVersion: "snapshot.storage.k8s.io/v1", kind: "VolumeSnapshotClass", items: snapshotClasses },
  "snapshot.storage.k8s.io/volumesnapshots": { apiVersion: "snapshot.storage.k8s.io/v1", kind: "VolumeSnapshot", items: volumeSnapshots },
  "snapshot.storage.k8s.io/volumesnapshotcontents": { apiVersion: "snapshot.storage.k8s.io/v1", kind: "VolumeSnapshotContent", items: volumeSnapshotContents },
};

/** Whether group/resource is one of the demo's custom kinds this module answers for. */
export function isDemoCustomKind(group: string, resource: string): boolean {
  return CRD_GROUPS.has(group) && !OWN_GENERATOR.has(`${group}/${resource}`);
}

const cache = new Map<string, Obj[]>();

/** The objects of a custom kind, with apiVersion, kind and a uid each; built once. */
function objectsOf(group: string, resource: string): Obj[] {
  const key = `${group}/${resource}`;
  let list = cache.get(key);
  if (!list) {
    const k = KINDS[key];
    list = (k?.items() ?? []).map((o, i) => ({ apiVersion: k?.apiVersion, kind: k?.kind, ...o, metadata: { ...o.metadata, uid: `demo-cr-${resource}-${o.metadata.namespace ?? ""}-${o.metadata.name}-${i}` } }));
    cache.set(key, list);
  }
  return list;
}

/** A JSONPath of a printer column (.a.b, [0], [?(@.type=="Ready")]) read from obj. */
export function readJsonPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const m of path.matchAll(/\.([\w-]+)|\[(\d+)\]|\[\?\(@\.(\w+)\s*==\s*["']([^"']*)["']\)\]/g)) {
    if (cur === null || typeof cur !== "object") return undefined;
    if (m[1] !== undefined) cur = (cur as Record<string, unknown>)[m[1]];
    else if (m[2] !== undefined) cur = Array.isArray(cur) ? cur[Number(m[2])] : undefined;
    else cur = Array.isArray(cur) ? cur.find((x: unknown) => typeof x === "object" && x !== null && (x as Record<string, unknown>)[m[3]!] === m[4]) : undefined;
  }
  return cur;
}

/** "5d", "3h", "12m": how the API server's tables show dates. */
function tableAge(iso: unknown): string {
  const ms = Date.now() - (typeof iso === "string" ? Date.parse(iso) : NaN);
  if (!Number.isFinite(ms)) return "";
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h`;
  return `${Math.floor(m / 1440)}d`;
}

/** /api/v1/objects for a demo custom kind: its objects in namespace, and its table when asked for. */
export function demoCustomList(group: string, resource: string, namespace: string, table: boolean) {
  const data = objectsOf(group, resource).filter((o) => !namespace || o.metadata.namespace === namespace);
  if (!table) return { data, summaries: {} };
  const printer = DEMO_PRINTER_COLUMNS[`${resource}.${group}`] ?? [AGE];
  const columns = [{ name: "Name", type: "string", format: "name", jsonPath: ".metadata.name" }, ...printer];
  const cells: Record<string, unknown[]> = {};
  for (const o of data) {
    cells[o.metadata.uid!] = columns.map((c) => {
      const v = readJsonPath(o, c.jsonPath);
      return c.type === "date" ? tableAge(v) : v ?? null;
    });
  }
  return { data, summaries: {}, columns: columns.map(({ jsonPath: _p, ...c }) => c), cells };
}

/** One demo custom object, or the API server's 404. */
export function demoCustomObject(group: string, resource: string, namespace: string, name: string) {
  const found = objectsOf(group, resource).find((o) => o.metadata.name === name && (o.metadata.namespace ?? "") === namespace);
  if (!found) throw new ApiError(404, "Not Found", { error: "not_found", message: `${resource}.${group} "${name}" not found` });
  return { data: found, meta: {} };
}
