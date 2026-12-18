// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - Helm chart repositories and chart search results.
 */
import { envelope } from "./helpers";

function demoHelmRepos() {
  return [
    { name: "bitnami", url: "https://charts.bitnami.com/bitnami" },
    { name: "ingress-nginx", url: "https://kubernetes.github.io/ingress-nginx" },
    { name: "jetstack", url: "https://charts.jetstack.io" },
    { name: "prometheus-community", url: "https://prometheus-community.github.io/helm-charts" },
    { name: "grafana", url: "https://grafana.github.io/helm-charts" },
  ];
}

/** Chart search results returned for `/api/v1/helm/repos/{name}/charts`. */
export function demoHelmCharts(repoName: string) {
  const charts: Record<string, Array<{ name: string; version: string; app_version: string; description: string }>> = {
    bitnami: [
      { name: "bitnami/postgresql", version: "16.4.3", app_version: "17.2.0", description: "PostgreSQL for transaction processing (OLTP) with replication and high availability" },
      { name: "bitnami/redis", version: "20.6.2", app_version: "7.4.2", description: "Redis - in-memory data store for caching, sessions, and pub/sub" },
      { name: "bitnami/nginx", version: "18.3.5", app_version: "1.27.3", description: "NGINX web server and reverse proxy" },
      { name: "bitnami/kafka", version: "31.2.0", app_version: "3.9.0", description: "Apache Kafka distributed event streaming platform" },
    ],
    "ingress-nginx": [
      { name: "ingress-nginx/ingress-nginx", version: "4.12.1", app_version: "1.12.1", description: "Ingress controller for Kubernetes using NGINX as a reverse proxy and load balancer" },
    ],
    jetstack: [
      { name: "jetstack/cert-manager", version: "1.16.3", app_version: "1.16.3", description: "Automate TLS certificate management in Kubernetes" },
    ],
    "prometheus-community": [
      { name: "prometheus-community/kube-prometheus-stack", version: "68.4.0", app_version: "0.79.2", description: "Kubernetes monitoring with Prometheus, Grafana, and AlertManager" },
      { name: "prometheus-community/prometheus", version: "27.3.0", app_version: "v3.2.1", description: "Prometheus monitoring system and time-series database" },
    ],
    grafana: [
      { name: "grafana/grafana", version: "10.1.4", app_version: "12.4.0", description: "Grafana - analytics, monitoring, and observability platform" },
      { name: "grafana/loki-stack", version: "2.10.2", app_version: "3.3.2", description: "Loki log aggregation system designed for Kubernetes" },
      { name: "grafana/tempo", version: "1.13.1", app_version: "2.7.1", description: "Grafana Tempo distributed tracing backend" },
    ],
  };
  return charts[repoName] ?? [];
}

/** GET /api/v1/helm/repos?chart=: the repositories whose charts include it. */
export function demoHelmReposWithChart(chart: string) {
  return demoHelmRepos().filter((r) => demoHelmCharts(r.name).some((c) => c.name === `${r.name}/${chart}`));
}

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/helm/repos", () => envelope(demoHelmRepos())],
];

// Chart versions, values and READMEs (GET /api/v1/helm/charts/*), and
// what installs and upgrades would make.

/** The demo repository at url, by name. */
function demoRepoName(url: string): string | undefined {
  return demoHelmRepos().find((r) => r.url.replace(/\/+$/, "") === url.replace(/\/+$/, ""))?.name;
}

function bump(version: string, by: number): string {
  const m = /^(v?)(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) return version;
  const patch = Number(m[4]) - by;
  return patch >= 0 ? `${m[1]}${m[2]}.${m[3]}.${patch}` : `${m[1]}${m[2]}.${Math.max(0, Number(m[3]) - 1)}.${9 + patch}`;
}

/**
 * GET /api/v1/helm/charts/versions: the catalog's version, a few older ones
 * and a pre-release. The latest came out 35 days ago and each older one nine
 * days before the next, so the releases installed from them (cert-manager's
 * 30 days ago, ingress-nginx's 21) came after.
 */
export function demoChartVersions(repoURL: string, chart: string): { version: string; appVersion: string; created?: string; prerelease?: boolean }[] | undefined {
  const repo = demoRepoName(repoURL);
  const latest = repo ? demoHelmCharts(repo).find((c) => c.name === `${repo}/${chart}`) : undefined;
  if (!latest) return undefined;
  const m = /^(v?)(\d+)\.(\d+)\./.exec(latest.version);
  const next = m ? `${m[1]}${m[2]}.${Number(m[3]) + 1}.0-rc.1` : `${latest.version}-rc.1`;
  return [
    { version: next, appVersion: latest.app_version, prerelease: true },
    ...[0, 1, 2, 3, 4].map((i) => ({
      version: bump(latest.version, i),
      appVersion: i === 0 ? latest.app_version : bump(latest.app_version.replace(/^v/, ""), i),
      created: `${new Date(Date.now() - (35 + i * 9) * 86_400_000).toISOString().slice(0, 19)}Z`,
    })),
  ];
}

/** GET /api/v1/helm/charts/values: a values.yaml with comments, as charts write them. */
export function demoChartValues(chart: string, version: string) {
  if (chart === "ingress-nginx") {
    return { version, values: `## ingress-nginx configuration
controller:
  # -- Number of controller pods
  replicaCount: 1
  image:
    registry: registry.k8s.io
    image: ingress-nginx/controller
  service:
    # -- LoadBalancer, NodePort or ClusterIP
    type: LoadBalancer
  metrics:
    # -- Expose Prometheus metrics on port 10254
    enabled: false
  resources:
    requests:
      cpu: 100m
      memory: 90Mi
` };
  }
  return { version, values: `# Default values for ${chart}.
replicaCount: 1

image:
  repository: ghcr.io/example/${chart}
  # -- Overrides the image tag; the chart's appVersion by default
  tag: ""
  pullPolicy: IfNotPresent

service:
  type: ClusterIP
  port: 80

# -- CPU and memory for the pods
resources: {}
#  limits:
#    cpu: 100m
#    memory: 128Mi

metrics:
  enabled: false
` };
}

/** GET /api/v1/helm/charts/readme. */
export function demoChartReadme(chart: string, version: string) {
  return { version, name: "README.md", readme: `# ${chart}

${chart} ${version} for Kubernetes, packaged as a Helm chart.

## Installing the chart

\`\`\`console
helm install my-${chart} ${chart}/${chart} --namespace ${chart} --create-namespace
\`\`\`

## Configuration

| Key | Default | Description |
|-----|---------|-------------|
| replicaCount | 1 | Number of pods |
| service.type | ClusterIP | How the service is exposed |
| metrics.enabled | false | Expose Prometheus metrics |

### Upgrading

Read the changelog before upgrading across minor versions.
` };
}

/** GET /api/v1/helm/charts/latest?chart=name@version: each demo repository with the chart. */
export function demoChartLatest(refs: string[]) {
  return refs.flatMap((ref) => {
    const [chart = "", version = ""] = ref.split("@");
    return demoHelmRepos().flatMap((r) => {
      const versions = demoChartVersions(r.url, chart);
      const stable = versions?.find((v) => !v.prerelease);
      if (!versions || !stable) return [];
      const same = (a: string, b: string) => a.replace(/^v/, "") === b.replace(/^v/, "");
      return [{
        chart, version, repo: r.name, repoURL: r.url,
        latest: stable.version, latestAppVersion: stable.appVersion,
        latestPrerelease: versions[0]?.prerelease ? versions[0].version : undefined,
        hasVersion: versions.some((v) => same(v.version, version)),
        indexUpdated: `${new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 19)  }Z`,
      }];
    });
  });
}

/** What a demo chart renders: a ServiceAccount, a Service, a Deployment and a test hook. */
export function demoRenderedChart(release: string, namespace: string, chart: string, version: string, replicas: number) {
  return {
    manifest: `---
# Source: ${chart}/templates/serviceaccount.yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ${release}
  namespace: ${namespace}
---
# Source: ${chart}/templates/service.yaml
apiVersion: v1
kind: Service
metadata:
  name: ${release}
  namespace: ${namespace}
  labels:
    helm.sh/chart: ${chart}-${version}
spec:
  type: ClusterIP
  ports:
    - port: 80
---
# Source: ${chart}/templates/deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${release}
  namespace: ${namespace}
  labels:
    helm.sh/chart: ${chart}-${version}
spec:
  replicas: ${replicas}
  selector:
    matchLabels:
      app.kubernetes.io/instance: ${release}
`,
    hooks: [{ path: `${chart}/templates/tests/test-connection.yaml`, events: ["test"], manifest: `apiVersion: v1
kind: Pod
metadata:
  name: ${release}-test-connection
  namespace: ${namespace}
  annotations:
    helm.sh/hook: test
spec:
  containers:
    - name: wget
      image: busybox
      args: ["wget", "${release}:80"]
  restartPolicy: Never
` }],
  };
}

/** GET /api/v1/helm/operations/{id}: a finished operation's steps. */
export function demoHelmOperation(id: string) {
  const at = new Date().toISOString();
  return { id, done: true, events: [
    { time: at, step: "chart" },
    { time: at, step: "update", count: 2 },
    { time: at, step: "wait", count: 2 },
    { time: at, step: "ready" },
  ] };
}
