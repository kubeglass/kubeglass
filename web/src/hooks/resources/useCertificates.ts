// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** TLS certificate hooks (Secrets + cert-manager CRDs). */

import { useQuery } from "@tanstack/react-query";

import { kubeRetry, refreshEvery } from "@/hooks/kube-query/polling";
import { apiClient } from "@/lib/api";

// Types

export interface CertInfo {
  name: string;
  namespace: string;
  source: "secret" | "cert-manager";
  dnsNames?: string[];
  commonName?: string;
  issuer?: string;
  /** Absent when unknown: a Secret that doesn't parse, a Certificate not issued yet. */
  notBefore?: string;
  notAfter?: string;
  daysRemaining: number;
  /** "issuing", "issue-failed" and "pending" are cert-manager Certificates not issued yet. */
  status: "valid" | "expiring-soon" | "expired" | "not-yet-valid" | "parse-error" | "issuing" | "issue-failed" | "pending";
  /** Why a cert-manager Certificate isn't ready, from its conditions. */
  statusReason?: string;
  serialNumber?: string;
  isCA: boolean;
  keyAlgorithm?: string;
  keySize?: number;
  certManagerIssuerRef?: string;
  certManagerReady?: boolean;
  /** The cert-manager Certificate that manages it. */
  certificateName?: string;
  /** The Secret a cert-manager Certificate writes. */
  secretName?: string;
  /** The certificate further up the chain in tls.crt that expires soonest, when before this one. */
  chainExpiresFirst?: { commonName: string; notAfter: string; expired: boolean };
}

interface CertSummary {
  total: number;
  valid: number;
  expiringSoon: number;
  expired: number;
  parseErrors: number;
  notYetValid?: number;
  /** cert-manager Certificates not issued yet. */
  issuing?: number;
  issueFailed?: number;
  pending?: number;
}

interface CertResponse {
  certificates: CertInfo[];
  summary: CertSummary;
  /**
   * Namespaces whose Secrets the user may not list; their cert-manager
   * Certificates are listed when certManager is "ok".
   */
  skippedNamespaces?: string[];
  /** The user may list Secrets in none of the namespaces asked about. */
  secretsRefused?: boolean;
  /** Whether cert-manager's Certificates were read: "ok", or why not. */
  certManager?: "ok" | "notInstalled" | "forbidden" | "unavailable";
  /**
   * Namespaces whose cert-manager Certificates the user may not list, when
   * certManager is "ok". Where their Secrets were refused too, nothing of
   * the namespace is listed.
   */
  certManagerSkippedNamespaces?: string[];
}

export interface CertFilters {
  namespace?: string;
  /** The namespaces to read when no namespace is picked: the cluster's allowed namespaces. */
  namespaces?: string[];
  status?: string;
}

// Query keys

const certKeys = {
  all: ["certificates"] as const,
  list: (filters?: CertFilters) =>
    [...certKeys.all, "list", filters ?? {}] as const,
};

// Hook

export function useCertificates(filters: CertFilters = {}) {
  return useQuery({
    queryKey: certKeys.list(filters),
    queryFn: async ({ signal }) => {
      const params: Record<string, string> = {};
      if (filters.namespace) params.namespace = filters.namespace;
      else if (filters.namespaces?.length) params.namespaces = filters.namespaces.join(",");
      if (filters.status) params.status = filters.status;

      const res = await apiClient.get<CertResponse>(
        "/api/v1/certificates",
        { params, signal },
      );
      return res;
    },
    // A refusal comes after the server read every namespace the user sees,
    // and asking again won't change it: once, and not on a timer
    // (refreshEvery); a failure is asked again once, and each minute.
    retry: kubeRetry,
    refetchInterval: refreshEvery(60_000),
    staleTime: 30_000,
  });
}
