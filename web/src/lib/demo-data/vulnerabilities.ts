// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - Image Vulnerabilities (Trivy Operator CVE findings). Each is a
 * published advisory, with the score and the affected and fixed versions NVD
 * or the project's own advisory gives.
 */
import { DEMO_PODS } from "./top-resources";

/** Container name as demo-data.ts derives it: the last image path segment without the tag. */
function containerName(image: string): string {
  return (image.split("/").pop() ?? "").split(":")[0] ?? "";
}

const VULN_SPECS: { vulnerabilityID: string; severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW"; title: string; resource: string; installedVersion: string; fixedVersion?: string; score: number; image: string; namespace: string; workloadName: string; workloadKind: string }[] = [
  // CRITICAL
  { vulnerabilityID: "CVE-2025-1974", severity: "CRITICAL", title: "Ingress-NGINX admission controller remote code execution", resource: "k8s.io/ingress-nginx", installedVersion: "1.12.0", fixedVersion: "1.12.1", score: 9.8, image: "registry.k8s.io/ingress-nginx/controller:v1.12.0", namespace: "ingress-nginx", workloadName: "ingress-nginx-controller", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2023-38545", severity: "CRITICAL", title: "curl SOCKS5 heap buffer overflow", resource: "curl", installedVersion: "8.3.0", fixedVersion: "8.4.0", score: 9.8, image: "company/api-gateway:2.4.1", namespace: "production", workloadName: "api-gateway", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2025-24813", severity: "CRITICAL", title: "Apache Tomcat partial PUT remote code execution", resource: "org.apache.tomcat.embed:tomcat-embed-core", installedVersion: "10.1.18", fixedVersion: "10.1.35", score: 9.8, image: "company/order-processor:3.2.0", namespace: "production", workloadName: "order-processor", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2024-56171", severity: "CRITICAL", title: "libxml2 use-after-free in XML Schema identity constraints", resource: "libxml2", installedVersion: "2.11.6", fixedVersion: "2.12.10", score: 9.8, image: "company/notification-svc:2.1.0", namespace: "production", workloadName: "notification-svc", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2025-29927", severity: "CRITICAL", title: "Next.js middleware authorization bypass", resource: "next", installedVersion: "14.1.0", fixedVersion: "14.2.25", score: 9.1, image: "company/user-service:1.8.0", namespace: "production", workloadName: "user-service", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2024-5535", severity: "CRITICAL", title: "OpenSSL SSL_select_next_proto buffer overread", resource: "openssl", installedVersion: "3.1.4", fixedVersion: "3.1.7", score: 9.1, image: "company/frontend:3.0.0-beta.2", namespace: "staging", workloadName: "frontend-preview", workloadKind: "Deployment" },
  // HIGH
  { vulnerabilityID: "CVE-2025-1097", severity: "HIGH", title: "Ingress-NGINX configuration injection via the auth-tls-match-cn annotation", resource: "k8s.io/ingress-nginx", installedVersion: "1.12.0", fixedVersion: "1.12.1", score: 8.8, image: "registry.k8s.io/ingress-nginx/controller:v1.12.0", namespace: "ingress-nginx", workloadName: "ingress-nginx-controller", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2023-22102", severity: "HIGH", title: "MySQL Connector/J takeover", resource: "com.mysql:mysql-connector-j", installedVersion: "8.0.33", fixedVersion: "8.2.0", score: 8.3, image: "company/order-processor:3.2.0", namespace: "production", workloadName: "order-processor", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2024-27983", severity: "HIGH", title: "Node.js HTTP/2 server crash on CONTINUATION frames", resource: "node", installedVersion: "20.11.0", fixedVersion: "20.12.1", score: 8.2, image: "company/user-service:1.8.0", namespace: "production", workloadName: "user-service", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2025-1094", severity: "HIGH", title: "PostgreSQL libpq quoting allows SQL injection through psql", resource: "libpq", installedVersion: "17.2", fixedVersion: "17.3", score: 8.1, image: "postgres:17.2-alpine", namespace: "production", workloadName: "postgres-primary", workloadKind: "StatefulSet" },
  { vulnerabilityID: "CVE-2024-25062", severity: "HIGH", title: "libxml2 use-after-free in xmlValidatePopElement", resource: "libxml2", installedVersion: "2.11.6", fixedVersion: "2.11.7", score: 7.5, image: "company/notification-svc:2.1.0", namespace: "production", workloadName: "notification-svc", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2024-6119", severity: "HIGH", title: "OpenSSL denial of service in X.509 name checks", resource: "openssl", installedVersion: "3.1.4", fixedVersion: "3.1.7", score: 7.5, image: "company/frontend:3.0.0-beta.2", namespace: "staging", workloadName: "frontend-preview", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2025-22869", severity: "HIGH", title: "golang.org/x/crypto/ssh denial of service from a slow key exchange", resource: "golang.org/x/crypto", installedVersion: "0.17.0", fixedVersion: "0.35.0", score: 7.5, image: "company/api-gateway:2.4.1", namespace: "production", workloadName: "api-gateway", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2025-21614", severity: "HIGH", title: "go-git denial of service from crafted server replies", resource: "github.com/go-git/go-git/v5", installedVersion: "5.11.0", fixedVersion: "5.13.0", score: 7.5, image: "company/api-gateway:2.4.1", namespace: "production", workloadName: "api-gateway", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2025-21605", severity: "HIGH", title: "Redis output buffers grow without limit for unauthenticated clients", resource: "redis", installedVersion: "7.4.2", fixedVersion: "7.4.3", score: 7.5, image: "redis:7.4.2-alpine", namespace: "production", workloadName: "redis-master", workloadKind: "StatefulSet" },
  { vulnerabilityID: "CVE-2025-47950", severity: "HIGH", title: "CoreDNS DNS-over-QUIC memory exhaustion", resource: "github.com/coredns/coredns", installedVersion: "1.12.0", fixedVersion: "1.12.2", score: 7.5, image: "registry.k8s.io/coredns/coredns:v1.12.0", namespace: "kube-system", workloadName: "coredns", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2024-12797", severity: "HIGH", title: "OpenSSL clients using raw public keys may not notice an unauthenticated server", resource: "openssl", installedVersion: "3.3.2", fixedVersion: "3.3.3", score: 7.4, image: "redis:7.4.2-alpine", namespace: "production", workloadName: "redis-master", workloadKind: "StatefulSet" },
  // MEDIUM
  { vulnerabilityID: "CVE-2023-46218", severity: "MEDIUM", title: "curl cookie domain check bypass with mixed case", resource: "curl", installedVersion: "8.3.0", fixedVersion: "8.5.0", score: 6.5, image: "company/api-gateway:2.4.1", namespace: "production", workloadName: "api-gateway", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2026-106472", severity: "MEDIUM", title: "Grafana Prometheus data source server-side request forgery", resource: "grafana", installedVersion: "12.4.0", fixedVersion: "12.4.15", score: 6.3, image: "grafana/grafana:12.4.0", namespace: "monitoring", workloadName: "grafana", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2025-4207", severity: "MEDIUM", title: "PostgreSQL GB18030 encoding validation buffer over-read", resource: "postgresql", installedVersion: "17.2", fixedVersion: "17.5", score: 5.9, image: "postgres:17.2-alpine", namespace: "production", workloadName: "postgres-primary", workloadKind: "StatefulSet" },
  { vulnerabilityID: "CVE-2023-46219", severity: "MEDIUM", title: "curl HSTS data lost with an overlong file name", resource: "curl", installedVersion: "8.4.0", fixedVersion: "8.5.0", score: 5.3, image: "company/notification-svc:2.1.0", namespace: "production", workloadName: "notification-svc", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2024-45338", severity: "MEDIUM", title: "golang.org/x/net/html non-linear parsing", resource: "golang.org/x/net", installedVersion: "0.20.0", fixedVersion: "0.33.0", score: 5.3, image: "company/payment-service:1.3.2", namespace: "production", workloadName: "payment-service", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2023-36617", severity: "MEDIUM", title: "Ruby URI parser ReDoS", resource: "uri", installedVersion: "0.12.1", fixedVersion: "0.12.2", score: 5.3, image: "company/notification-svc:2.1.0", namespace: "production", workloadName: "notification-svc", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2026-62299", severity: "MEDIUM", title: "CoreDNS rewrite plugin nil-pointer panic", resource: "github.com/coredns/coredns", installedVersion: "1.12.0", fixedVersion: "1.14.5", score: 5.3, image: "registry.k8s.io/coredns/coredns:v1.12.0", namespace: "kube-system", workloadName: "coredns", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2025-24513", severity: "MEDIUM", title: "Ingress-NGINX auth secret file path traversal", resource: "k8s.io/ingress-nginx", installedVersion: "1.12.0", fixedVersion: "1.12.1", score: 4.8, image: "registry.k8s.io/ingress-nginx/controller:v1.12.0", namespace: "ingress-nginx", workloadName: "ingress-nginx-controller", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2025-22866", severity: "MEDIUM", title: "Go P-256 timing side channel on ppc64le", resource: "stdlib", installedVersion: "1.22.0", fixedVersion: "1.22.12", score: 4.0, image: "company/payment-service:1.3.2", namespace: "production", workloadName: "payment-service", workloadKind: "Deployment" },
  // LOW
  { vulnerabilityID: "CVE-2011-3374", severity: "LOW", title: "apt-key does not check keys against the master keyring", resource: "apt", installedVersion: "2.6.1", fixedVersion: undefined, score: 3.7, image: "company/notification-svc:2.1.0", namespace: "production", workloadName: "notification-svc", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2023-38546", severity: "LOW", title: "libcurl cookie injection from a duplicated handle", resource: "curl", installedVersion: "8.3.0", fixedVersion: "8.4.0", score: 3.7, image: "company/api-gateway:2.4.1", namespace: "production", workloadName: "api-gateway", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2026-62994", severity: "LOW", title: "CoreDNS k8s_external zone transfer panic", resource: "github.com/coredns/coredns", installedVersion: "1.12.0", fixedVersion: "1.14.5", score: 3.7, image: "registry.k8s.io/coredns/coredns:v1.12.0", namespace: "kube-system", workloadName: "coredns", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2024-56433", severity: "LOW", title: "shadow's default subordinate UID range can clash with network users", resource: "login", installedVersion: "1:4.13+dfsg1-1+deb12u2", fixedVersion: undefined, score: 3.6, image: "company/user-service:1.8.0", namespace: "production", workloadName: "user-service", workloadKind: "Deployment" },
  { vulnerabilityID: "CVE-2025-0167", severity: "LOW", title: "curl netrc password sent to a redirected host", resource: "curl", installedVersion: "8.4.0", fixedVersion: "8.12.0", score: 3.4, image: "company/notification-svc:2.1.0", namespace: "production", workloadName: "notification-svc", workloadKind: "Deployment" },
];

/**
 * VulnerabilityReports in namespace (every one without it): one per
 * workload container, those with findings and those that scanned clean,
 * counted by the images of the demo's pods.
 */
function reportCount(namespace: string): number {
  const inScope = (ns: string) => !namespace || ns === namespace;
  const withFindings = new Set(VULN_SPECS.filter((v) => inScope(v.namespace)).map((v) => `${v.workloadKind}/${v.workloadName}/${containerName(v.image)}`));
  const vulnerable = new Set(VULN_SPECS.map((v) => `${v.namespace}/${v.image}`));
  const clean = new Set(DEMO_PODS.filter((p) => inScope(p.namespace) && !vulnerable.has(`${p.namespace}/${p.image}`)).map((p) => `${p.namespace}/${p.image}`));
  return withFindings.size + clean.size;
}

function demoVulnerabilities(params: URLSearchParams) {
  const rank = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 } as const;
  const severity = params.get("severity")?.toUpperCase();
  const fixableOnly = params.get("fixable") === "true";
  const namespace = params.get("namespace") ?? "";
  // The server sorts by severity, then by CVSS score (highest first).
  const sorted = [...VULN_SPECS].sort((a, b) => rank[a.severity] - rank[b.severity] || b.score - a.score);
  const vulnerabilities = sorted.filter((v) => (!severity || v.severity === severity) && (!fixableOnly || v.fixedVersion) && (!namespace || v.namespace === namespace)).map((v) => ({
    vulnerabilityID: v.vulnerabilityID,
    severity: v.severity,
    title: v.title,
    description: `${v.title}. Affects ${v.resource} in ${v.image}. ${v.fixedVersion ? `Upgrade to ${v.fixedVersion} to remediate.` : "No fix available yet."}`,
    resource: v.resource,
    installedVersion: v.installedVersion,
    fixedVersion: v.fixedVersion,
    score: v.score,
    primaryLink: `https://nvd.nist.gov/vuln/detail/${v.vulnerabilityID}`,
    image: v.image,
    namespace: v.namespace,
    workloadName: v.workloadName,
    workloadKind: v.workloadKind,
    // Trivy Operator writes one VulnerabilityReport per workload container.
    reportName: `${v.workloadKind.toLowerCase()}-${v.workloadName}-${containerName(v.image)}`,
  }));

  // Like the server, every count describes the filtered findings.
  const summary = {
    total: vulnerabilities.length,
    bySeverity: vulnerabilities.reduce<Record<string, number>>((acc, v) => {
      acc[v.severity] = (acc[v.severity] ?? 0) + 1;
      return acc;
    }, {}),
    fixable: vulnerabilities.filter((v) => v.fixedVersion).length,
    uniqueImages: new Set(vulnerabilities.map((v) => v.image)).size,
    uniqueCVEs: new Set(vulnerabilities.map((v) => v.vulnerabilityID)).size,
    // The server counts every VulnerabilityReport, including the ones with no findings.
    reportCount: reportCount(namespace),
  };

  // The search looks at what the server's does, after the counts.
  const words = (params.get("q") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const matched = vulnerabilities.filter((v) => {
    const text = [v.vulnerabilityID, v.title, v.resource, v.installedVersion, v.image, v.namespace, v.workloadKind, v.workloadName].join("\n").toLowerCase();
    return words.every((w) => text.includes(w));
  });

  return { vulnerabilities: matched.slice(0, 500), summary, matched: matched.length, scanner: "ok" };
}

/** The findings the server returns for a request's query (severity, fixable, namespace, q). */
export function demoVulnerabilitiesFor(query: string) {
  return demoVulnerabilities(new URLSearchParams(query));
}

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/vulnerabilities", () => demoVulnerabilities(new URLSearchParams())],
];
