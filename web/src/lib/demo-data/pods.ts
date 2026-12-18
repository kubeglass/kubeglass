// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The pods of the current demo cluster (shopkube-prod-us-east-1). The pod
 * list, dashboard counts, metrics, cost, rightsizing and image routes are all
 * worked out from this table so they agree with each other. Each pod is no
 * older than the node it runs on or the rollout that made it.
 */
import { demoCronJobName, demoCronLastRun } from "./cron";
import { DEMO_EPOCH, DEMO_KUBERNETES_VERSION } from "./helpers";

export interface DemoPodSpec {
  name: string;
  namespace: string;
  image: string;
  node: string;
  phase: "Running" | "Pending" | "Succeeded" | "Failed";
  ready: boolean;
  restartCount: number;
  waitingReason?: string;
  ageMinutes: number;
  labels?: Record<string, string>;
  ports?: { containerPort: number; protocol: string }[];
  /** Runs its container privileged, as debug pods often do. */
  privileged?: boolean;
  /** Containers injected beside its own (a service mesh's proxy, agents), all running and ready; native ones are init containers that keep running. */
  sidecars?: DemoContainer[];
  /** Init containers that ran before its own, all finished. */
  initContainers?: DemoContainer[];
}

export interface DemoContainer {
  name: string;
  image: string;
  /** A native sidecar: an init container with restartPolicy Always, started before the pod's own and running beside them. */
  native?: boolean;
}

const ISTIO_INIT: DemoContainer = { name: "istio-init", image: "docker.io/istio/proxyv2:1.24.2" };
const ISTIO_PROXY: DemoContainer = { name: "istio-proxy", image: "docker.io/istio/proxyv2:1.24.2" };

/** The weekly-report CronJob's Job that is running, and how long ago its pod started. */
const REPORT_JOB = demoCronJobName("weekly-report", DEMO_EPOCH);
const REPORT_POD_MINUTES = (DEMO_EPOCH - demoCronLastRun("weekly-report", DEMO_EPOCH)) / 60_000 - 0.05;

export const POD_SPECS: DemoPodSpec[] = [
  // production namespace
  { name: "api-gateway-7b9f4c6d8-xq2lm", namespace: "production", image: "company/api-gateway:2.4.1", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 30, labels: { app: "api-gateway", version: "v2.4.1" }, ports: [{ containerPort: 8080, protocol: "TCP" }] },
  { name: "api-gateway-7b9f4c6d8-kp7mn", namespace: "production", image: "company/api-gateway:2.4.1", node: "node-2.us-east-1b", phase: "Running", ready: true, restartCount: 0, ageMinutes: 29, labels: { app: "api-gateway", version: "v2.4.1" }, ports: [{ containerPort: 8080, protocol: "TCP" }] },
  { name: "api-gateway-7b9f4c6d8-rz8vw", namespace: "production", image: "company/api-gateway:2.4.1", node: "node-3.us-east-1c", phase: "Running", ready: true, restartCount: 0, ageMinutes: 28, labels: { app: "api-gateway", version: "v2.4.1" }, ports: [{ containerPort: 8080, protocol: "TCP" }] },
  { name: "user-service-5d4f7b8c9-abc12", namespace: "production", image: "company/user-service:1.8.0", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 1, ageMinutes: 10080, labels: { app: "user-service", version: "v1.8.0" }, ports: [{ containerPort: 3000, protocol: "TCP" }] },
  { name: "user-service-5d4f7b8c9-d7f4k", namespace: "production", image: "company/user-service:1.8.0", node: "node-2.us-east-1b", phase: "Running", ready: true, restartCount: 0, ageMinutes: 10080, labels: { app: "user-service", version: "v1.8.0" }, ports: [{ containerPort: 3000, protocol: "TCP" }] },
  { name: "order-processor-6e5a8b7c3-gh567", namespace: "production", image: "company/order-processor:3.2.0", node: "node-3.us-east-1c", phase: "Running", ready: true, restartCount: 0, ageMinutes: 2880, labels: { app: "order-processor", version: "v3.2.0" }, ports: [{ containerPort: 8081, protocol: "TCP" }],
    // A pod with many containers, as meshes and agents make them.
    initContainers: [ISTIO_INIT, { name: "vault-agent-init", image: "hashicorp/vault:1.18.3" }],
    sidecars: [
      ISTIO_PROXY,
      { name: "vault-agent", image: "hashicorp/vault:1.18.3" },
      { name: "otel-collector", image: "otel/opentelemetry-collector-contrib:0.116.0" },
      { name: "fluent-bit", image: "cr.fluentbit.io/fluent/fluent-bit:3.2.4" },
      { name: "pgbouncer", image: "bitnami/pgbouncer:1.23.1" },
      { name: "statsd-exporter", image: "prom/statsd-exporter:v0.28.0" },
      { name: "config-reloader", image: "ghcr.io/jimmidyson/configmap-reload:v0.14.0" },
    ] },
  { name: "payment-service-4c3b2a1d0-j9kxn", namespace: "production", image: "company/payment-service:1.3.2", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 7200, labels: { app: "payment-service", version: "v1.3.2" }, ports: [{ containerPort: 9090, protocol: "TCP" }], initContainers: [ISTIO_INIT], sidecars: [{ ...ISTIO_PROXY, native: true }] },
  { name: "notification-svc-8f7e6d5c4-kl012", namespace: "production", image: "company/notification-svc:2.1.0", node: "node-2.us-east-1b", phase: "Running", ready: false, restartCount: 14, waitingReason: "CrashLoopBackOff", ageMinutes: 50, labels: { app: "notification-svc", version: "v2.1.0" }, ports: [{ containerPort: 8082, protocol: "TCP" }] },
  { name: "postgres-primary-0", namespace: "production", image: "postgres:17.2-alpine", node: "node-3.us-east-1c", phase: "Running", ready: true, restartCount: 0, ageMinutes: 43200, labels: { app: "postgres", role: "primary" }, ports: [{ containerPort: 5432, protocol: "TCP" }] },
  { name: "redis-master-0", namespace: "production", image: "redis:7.4.2-alpine", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 43200, labels: { app: "redis", role: "master" }, ports: [{ containerPort: 6379, protocol: "TCP" }] },
  // staging namespace
  { name: "api-gateway-canary-8c7d6e5f4-mn4q5", namespace: "staging", image: "company/api-gateway:2.5.0-rc1", node: "node-2.us-east-1b", phase: "Running", ready: true, restartCount: 2, ageMinutes: 360, labels: { app: "api-gateway", version: "v2.5.0-rc1" }, ports: [{ containerPort: 8080, protocol: "TCP" }] },
  { name: "frontend-preview-9a8b7c6d5-q6p7m", namespace: "staging", image: "company/frontend:3.0.0-beta.2", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 120, labels: { app: "frontend", version: "v3.0.0-beta.2" }, ports: [{ containerPort: 3000, protocol: "TCP" }] },
  { name: "ml-pipeline-runner-qr901", namespace: "staging", image: "company/ml-pipeline:0.9.1", node: "node-3.us-east-1c", phase: "Pending", ready: false, restartCount: 0, waitingReason: "ImagePullBackOff", ageMinutes: 45, labels: { app: "ml-pipeline" } },
  { name: `${REPORT_JOB}-x7k2p`, namespace: "staging", image: "company/report-generator:1.4.0", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: REPORT_POD_MINUTES, labels: { app: "report-generator", "batch.kubernetes.io/job-name": REPORT_JOB } },
  // kube-system namespace
  { name: "coredns-5d78c9869d-st2x4", namespace: "kube-system", image: "registry.k8s.io/coredns/coredns:v1.12.0", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 86400, labels: { "k8s-app": "kube-dns" }, ports: [{ containerPort: 53, protocol: "UDP" }] },
  { name: "coredns-5d78c9869d-vb5n7", namespace: "kube-system", image: "registry.k8s.io/coredns/coredns:v1.12.0", node: "node-2.us-east-1b", phase: "Running", ready: true, restartCount: 0, ageMinutes: 86400, labels: { "k8s-app": "kube-dns" }, ports: [{ containerPort: 53, protocol: "UDP" }] },
  { name: "kube-proxy-wx8c9", namespace: "kube-system", image: `registry.k8s.io/kube-proxy:${DEMO_KUBERNETES_VERSION}`, node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 86400, labels: { "k8s-app": "kube-proxy" } },
  { name: "kube-proxy-zq2l6", namespace: "kube-system", image: `registry.k8s.io/kube-proxy:${DEMO_KUBERNETES_VERSION}`, node: "node-2.us-east-1b", phase: "Running", ready: true, restartCount: 0, ageMinutes: 86400, labels: { "k8s-app": "kube-proxy" } },
  { name: "kube-proxy-b4s5d", namespace: "kube-system", image: `registry.k8s.io/kube-proxy:${DEMO_KUBERNETES_VERSION}`, node: "node-3.us-east-1c", phase: "Running", ready: true, restartCount: 0, ageMinutes: 43225, labels: { "k8s-app": "kube-proxy" } },
  { name: "fluent-bit-cq7xv", namespace: "kube-system", image: "cr.fluentbit.io/fluent/fluent-bit:3.2.4", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 43200, labels: { app: "fluent-bit" }, ports: [{ containerPort: 2020, protocol: "TCP" }] },
  { name: "fluent-bit-hn4dz", namespace: "kube-system", image: "cr.fluentbit.io/fluent/fluent-bit:3.2.4", node: "node-2.us-east-1b", phase: "Running", ready: true, restartCount: 0, ageMinutes: 43200, labels: { app: "fluent-bit" }, ports: [{ containerPort: 2020, protocol: "TCP" }] },
  { name: "fluent-bit-wp82m", namespace: "kube-system", image: "cr.fluentbit.io/fluent/fluent-bit:3.2.4", node: "node-3.us-east-1c", phase: "Running", ready: true, restartCount: 0, ageMinutes: 43200, labels: { app: "fluent-bit" }, ports: [{ containerPort: 2020, protocol: "TCP" }] },
  { name: "metrics-server-6bc94d7f8-cd678", namespace: "kube-system", image: "registry.k8s.io/metrics-server/metrics-server:v0.7.2", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 43200, labels: { "k8s-app": "metrics-server" }, ports: [{ containerPort: 10250, protocol: "TCP" }] },
  // monitoring namespace
  { name: "prometheus-server-0", namespace: "monitoring", image: "prom/prometheus:v3.2.1", node: "node-3.us-east-1c", phase: "Running", ready: true, restartCount: 0, ageMinutes: 20160, labels: { app: "prometheus", component: "server" }, ports: [{ containerPort: 9090, protocol: "TCP" }] },
  { name: "grafana-7f8a9b0c1-fq9tk", namespace: "monitoring", image: "grafana/grafana:12.4.0", node: "node-2.us-east-1b", phase: "Running", ready: true, restartCount: 0, ageMinutes: 189, labels: { app: "grafana" }, ports: [{ containerPort: 3000, protocol: "TCP" }] },
  { name: "alertmanager-0", namespace: "monitoring", image: "prom/alertmanager:v0.28.1", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 20160, labels: { app: "alertmanager" }, ports: [{ containerPort: 9093, protocol: "TCP" }] },
  { name: "node-exporter-gh2r4", namespace: "monitoring", image: "prom/node-exporter:v1.9.0", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 20160, labels: { app: "node-exporter" }, ports: [{ containerPort: 9100, protocol: "TCP" }] },
  { name: "node-exporter-j5k6w", namespace: "monitoring", image: "prom/node-exporter:v1.9.0", node: "node-2.us-east-1b", phase: "Running", ready: true, restartCount: 0, ageMinutes: 20160, labels: { app: "node-exporter" }, ports: [{ containerPort: 9100, protocol: "TCP" }] },
  { name: "node-exporter-kl8h9", namespace: "monitoring", image: "prom/node-exporter:v1.9.0", node: "node-3.us-east-1c", phase: "Running", ready: true, restartCount: 0, ageMinutes: 20160, labels: { app: "node-exporter" }, ports: [{ containerPort: 9100, protocol: "TCP" }] },
  // ingress-nginx
  { name: "ingress-nginx-controller-8d9e0f1a2-m2nhv", namespace: "ingress-nginx", image: "registry.k8s.io/ingress-nginx/controller:v1.12.0", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 30240, labels: { "app.kubernetes.io/name": "ingress-nginx", "app.kubernetes.io/component": "controller" }, ports: [{ containerPort: 80, protocol: "TCP" }, { containerPort: 443, protocol: "TCP" }] },
  // default namespace
  { name: "debug-pod-manual", namespace: "default", image: "busybox:1.36", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 60, labels: { purpose: "debug" }, privileged: true },
  // A completed job pod: the migration that ran before the api-gateway rollout.
  { name: "db-migration-fz7kq-p4s5n", namespace: "production", image: "company/db-migrate:1.2.0", node: "node-2.us-east-1b", phase: "Succeeded", ready: false, restartCount: 0, ageMinutes: 36, labels: { app: "db-migration", "job-name": "db-migration-fz7kq" } },
  // dev namespace - feature branch microservices
  { name: "catalog-service-9c8d7e6f5-bx2c4", namespace: "dev", image: "company/catalog-service:0.4.0-feat-search", node: "node-2.us-east-1b", phase: "Running", ready: true, restartCount: 0, ageMinutes: 180, labels: { app: "catalog-service", branch: "feat-search" }, ports: [{ containerPort: 8080, protocol: "TCP" }] },
  { name: "recommendation-engine-7a6b5c4d3-cd456", namespace: "dev", image: "company/recommendation-engine:0.2.1", node: "node-3.us-east-1c", phase: "Running", ready: true, restartCount: 3, ageMinutes: 238, labels: { app: "recommendation-engine" }, ports: [{ containerPort: 8085, protocol: "TCP" }] },
  { name: "search-indexer-3e4f5a6b7-f7h8z", namespace: "dev", image: "company/search-indexer:0.1.0-alpha", node: "node-1.us-east-1a", phase: "Pending", ready: false, restartCount: 0, waitingReason: "ContainerCreating", ageMinutes: 5, labels: { app: "search-indexer" }, ports: [{ containerPort: 9200, protocol: "TCP" }] },
  // cert-manager namespace
  { name: "cert-manager-5f6a7b8c9-gh2tl", namespace: "cert-manager", image: "quay.io/jetstack/cert-manager-controller:v1.16.3", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 43200, labels: { app: "cert-manager", "app.kubernetes.io/component": "controller" }, ports: [{ containerPort: 9402, protocol: "TCP" }] },
  { name: "cert-manager-webhook-6d7e8f9a0-j4k5s", namespace: "cert-manager", image: "quay.io/jetstack/cert-manager-webhook:v1.16.3", node: "node-2.us-east-1b", phase: "Running", ready: true, restartCount: 0, ageMinutes: 43200, labels: { app: "cert-manager", "app.kubernetes.io/component": "webhook" }, ports: [{ containerPort: 10250, protocol: "TCP" }] },
  { name: "cert-manager-cainjector-8a9b0c1d2-kl678", namespace: "cert-manager", image: "quay.io/jetstack/cert-manager-cainjector:v1.16.3", node: "node-3.us-east-1c", phase: "Running", ready: true, restartCount: 0, ageMinutes: 43200, labels: { app: "cert-manager", "app.kubernetes.io/component": "cainjector" } },
  // argocd namespace
  { name: "argocd-server-4b5c6d7e8-mn9bz", namespace: "argocd", image: "quay.io/argoproj/argocd:v2.14.2", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 15120, labels: { "app.kubernetes.io/name": "argocd-server" }, ports: [{ containerPort: 8080, protocol: "TCP" }, { containerPort: 8443, protocol: "TCP" }] },
  { name: "argocd-application-controller-0", namespace: "argocd", image: "quay.io/argoproj/argocd:v2.14.2", node: "node-2.us-east-1b", phase: "Running", ready: true, restartCount: 0, ageMinutes: 15120, labels: { "app.kubernetes.io/name": "argocd-application-controller" } },
  { name: "argocd-repo-server-3c4d5e6f7-p2q4c", namespace: "argocd", image: "quay.io/argoproj/argocd:v2.14.2", node: "node-3.us-east-1c", phase: "Running", ready: true, restartCount: 0, ageMinutes: 15120, labels: { "app.kubernetes.io/name": "argocd-repo-server" }, ports: [{ containerPort: 8081, protocol: "TCP" }] },
  { name: "argocd-redis-0", namespace: "argocd", image: "redis:7.4.2-alpine", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 15120, labels: { "app.kubernetes.io/name": "argocd-redis" }, ports: [{ containerPort: 6379, protocol: "TCP" }] },
  // kyverno namespace (Helm release "kyverno")
  { name: "kyverno-admission-controller-6b8d9f7c5-vw456", namespace: "kyverno", image: "ghcr.io/kyverno/kyverno:v1.13.2", node: "node-3.us-east-1c", phase: "Running", ready: true, restartCount: 0, ageMinutes: 25920, labels: { "app.kubernetes.io/name": "kyverno", "app.kubernetes.io/component": "admission-controller" }, ports: [{ containerPort: 9443, protocol: "TCP" }] },
  { name: "kyverno-background-controller-5c7d8e9f6-x8z7r", namespace: "kyverno", image: "ghcr.io/kyverno/background-controller:v1.13.2", node: "node-2.us-east-1b", phase: "Running", ready: true, restartCount: 0, ageMinutes: 25920, labels: { "app.kubernetes.io/name": "kyverno", "app.kubernetes.io/component": "background-controller" } },
  // production - additional microservices
  { name: "inventory-service-2a3b4c5d6-qr567", namespace: "production", image: "company/inventory-service:1.5.3", node: "node-3.us-east-1c", phase: "Running", ready: true, restartCount: 0, ageMinutes: 5040, labels: { app: "inventory-service", version: "v1.5.3" }, ports: [{ containerPort: 8083, protocol: "TCP" }] },
  { name: "email-worker-7e8f9a0b1-st8m9", namespace: "production", image: "company/email-worker:1.1.0", node: "node-2.us-east-1b", phase: "Running", ready: true, restartCount: 0, ageMinutes: 14400, labels: { app: "email-worker", version: "v1.1.0" } },
  { name: "search-api-5c6d7e8f9-v2w4d", namespace: "production", image: "company/search-api:2.0.1", node: "node-1.us-east-1a", phase: "Running", ready: true, restartCount: 0, ageMinutes: 2160, labels: { app: "search-api", version: "v2.0.1" }, ports: [{ containerPort: 8084, protocol: "TCP" }] },
];
