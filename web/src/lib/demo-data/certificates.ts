// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - TLS Certificates (cert-manager + Secret-based).
 */

/** Certificate status as the server derives it from notAfter (expiring-soon is 30 days or less). */
function certStatus(daysRemaining: number): "valid" | "expiring-soon" | "expired" {
  if (daysRemaining < 0) return "expired";
  return daysRemaining <= 30 ? "expiring-soon" : "valid";
}

/** Same ordering as certSortKey in internal/api/cert_handlers.go. */
function sortKey(c: { status: string; daysRemaining: number }): number {
  switch (c.status) {
    case "expired": return -10000 + c.daysRemaining;
    case "issue-failed": return -5000;
    case "expiring-soon": return c.daysRemaining;
    case "issuing": case "pending": return 5000;
    case "parse-error": return 100000;
    default: return 10000 + c.daysRemaining;
  }
}

/**
 * A cert-manager Certificate whose Secret doesn't exist yet. The server
 * names it after the Certificate and takes the status from its conditions.
 */
function notIssued(
  name: string, namespace: string, opts: { secretName: string; dnsNames: string[]; issuerRef: string; status: "issuing" | "issue-failed"; reason: string },
) {
  return {
    name,
    namespace,
    source: "cert-manager",
    dnsNames: opts.dnsNames,
    daysRemaining: 0,
    status: opts.status,
    statusReason: opts.reason,
    isCA: false,
    certManagerIssuerRef: opts.issuerRef,
    certManagerReady: false,
    certificateName: name,
    secretName: opts.secretName,
  };
}

function demoCertificates(params: URLSearchParams) {
  const now = Date.now();
  const day = 86_400_000;
  const parsed = (
    name: string, namespace: string, opts: {
      dnsNames: string[]; commonName: string; issuer: string; issuedDaysAgo: number; daysRemaining: number;
      serialNumber: string; isCA?: boolean; keyAlgorithm: string; keySize: number; certManagerIssuerRef?: string; certificateName?: string;
    },
  ) => ({
    name,
    namespace,
    source: opts.certManagerIssuerRef ? "cert-manager" : "secret",
    dnsNames: opts.dnsNames.length > 0 ? opts.dnsNames : undefined,
    commonName: opts.commonName,
    issuer: opts.issuer,
    notBefore: new Date(now - opts.issuedDaysAgo * day).toISOString(),
    notAfter: new Date(now + opts.daysRemaining * day + 3_600_000).toISOString(),
    daysRemaining: opts.daysRemaining,
    status: certStatus(opts.daysRemaining),
    serialNumber: opts.serialNumber,
    isCA: opts.isCA ?? false,
    keyAlgorithm: opts.keyAlgorithm,
    keySize: opts.keySize,
    ...(opts.certManagerIssuerRef ? { certManagerIssuerRef: opts.certManagerIssuerRef, certManagerReady: true, certificateName: opts.certificateName } : {}),
  });

  // Names match the TLS Secrets in demo-data.ts. The Let's Encrypt certificates are issued by "R11", the
  // intermediate that signs them, while cert-manager reports the ClusterIssuer.
  const certs = [
    parsed("api-gateway-tls", "production", { dnsNames: ["api.example.com"], commonName: "api.example.com", issuer: "R11", issuedDaysAgo: 80, daysRemaining: 9, serialNumber: "03a1b2c3d4e5f6789a0b1c2d3e4f5a6b7c8d", keyAlgorithm: "RSA", keySize: 2048, certManagerIssuerRef: "ClusterIssuer/letsencrypt-prod", certificateName: "api-gateway" }),
    parsed("staging-ingress-tls", "staging", { dnsNames: ["staging.example.com"], commonName: "staging.example.com", issuer: "(STAGING) Ersatz Edamame E1", issuedDaysAgo: 86, daysRemaining: 3, serialNumber: "fa0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a", keyAlgorithm: "RSA", keySize: 2048, certManagerIssuerRef: "ClusterIssuer/letsencrypt-staging", certificateName: "staging-ingress" }),
    parsed("cert-manager-ca-key-pair", "cert-manager", { dnsNames: [], commonName: "ShopKube Internal CA", issuer: "ShopKube Internal CA", issuedDaysAgo: 365, daysRemaining: 3285, serialNumber: "01", isCA: true, keyAlgorithm: "RSA", keySize: 4096 }),
    parsed("cert-manager-webhook-ca", "cert-manager", { dnsNames: ["cert-manager-webhook", "cert-manager-webhook.cert-manager", "cert-manager-webhook.cert-manager.svc"], commonName: "cert-manager-webhook-ca", issuer: "cert-manager-webhook-ca", issuedDaysAgo: 30, daysRemaining: 335, serialNumber: "5d1e2f3a4b5c6d7e", isCA: true, keyAlgorithm: "ECDSA", keySize: 384 }),
    parsed("old-staging-cert", "staging", { dnsNames: ["old.staging.example.com"], commonName: "old.staging.example.com", issuer: "(STAGING) Ersatz Edamame E1", issuedDaysAgo: 94, daysRemaining: -4, serialNumber: "fa7e5f6789a0b1c2d3e4f5a6b7c8d9e0f1a2", keyAlgorithm: "RSA", keySize: 2048 }),
    // A Secret of type kubernetes.io/tls whose tls.crt is not valid PEM. The
    // server leaves the dates out.
    { name: "legacy-partner-tls", namespace: "default", source: "secret", daysRemaining: 0, status: "parse-error", isCA: false },
    notIssued("payments-api", "production", {
      secretName: "payments-api-tls", dnsNames: ["pay.example.com"], issuerRef: "ClusterIssuer/letsencrypt-prod", status: "issue-failed",
      reason: "The certificate request has failed to complete and will be retried: Failed to wait for order resource \"payments-api-1-2738400\" to become ready: order is in \"invalid\" state: 403 urn:ietf:params:acme:error:unauthorized: Invalid response from http://pay.example.com/.well-known/acme-challenge/",
    }),
    notIssued("grafana", "monitoring", {
      secretName: "grafana-tls", dnsNames: ["grafana.example.com"], issuerRef: "ClusterIssuer/letsencrypt-prod", status: "issuing",
      reason: "Issuing certificate as Secret does not exist",
    }),
  ]
    .filter((c) => {
      const status = params.get("status");
      const ns = params.get("namespace");
      const namespaces = params.get("namespaces")?.split(",");
      return (!status || c.status === status) && (!ns || c.namespace === ns) && (!namespaces || namespaces.includes(c.namespace));
    })
    .sort((a, b) => sortKey(a) - sortKey(b));

  const summary = {
    total: certs.length,
    valid: certs.filter((c) => c.status === "valid").length,
    expiringSoon: certs.filter((c) => c.status === "expiring-soon").length,
    expired: certs.filter((c) => c.status === "expired").length,
    parseErrors: certs.filter((c) => c.status === "parse-error").length,
    notYetValid: certs.filter((c) => c.status === "not-yet-valid").length,
    issuing: certs.filter((c) => c.status === "issuing").length,
    issueFailed: certs.filter((c) => c.status === "issue-failed").length,
    pending: certs.filter((c) => c.status === "pending").length,
  };

  // The demo user reads Secrets and cert-manager's Certificates everywhere.
  return { certificates: certs, summary, certManager: "ok" };
}

/** The certificates the server returns for a request's query (namespace, namespaces, status). */
export function demoCertificatesFor(query: string) {
  return demoCertificates(new URLSearchParams(query));
}

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/certificates", () => demoCertificates(new URLSearchParams())],
];
