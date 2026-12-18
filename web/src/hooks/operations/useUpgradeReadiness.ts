// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** What stands between the cluster and the next Kubernetes minor (GET /api/v1/upgrade/readiness). */
import { useQuery } from "@tanstack/react-query";

import { apiClient } from "@/lib/api";
import { asArray } from "@/lib/collections";
import { POLL_INTERVALS } from "@/lib/constants";
import type { APIEnvelope } from "@/types/core";

export interface NodeVersionInfo {
  name: string;
  kubeletVersion: string;
  osImage: string;
  arch: string;
  containerRuntime: string;
  /** Control plane minor minus kubelet minor; negative means the kubelet is ahead, which isn't supported. */
  skew: number;
  skewOK: boolean;
  /** Still within the supported skew once the control plane is on the target version. */
  skewOKAfterUpgrade?: boolean;
}

export interface DeprecatedAPIInfo {
  group: string;
  version: string;
  resource: string;
  kind?: string;
  preferredVersion?: string;
  deprecatedIn?: string;
  removedIn?: string;
  /** What to use instead, e.g. "flowcontrol.apiserver.k8s.io/v1". */
  replacement?: string;
  /** Removed in or before the target version. */
  removedByTarget?: boolean;
  /** Clients still ask for it (from the API server's metrics); absent when that isn't known. */
  requested?: boolean;
  /** A CRD's own deprecated version. */
  custom?: boolean;
  /** The CRD's deprecation warning. */
  warning?: string;
}

export interface ReadinessCheck {
  id: string;
  title: string;
  status: "pass" | "warn" | "fail" | "info";
  /** In English, for anything the UI has no words for. */
  detail: string;
  /** The detail sentence by sentence, as codes the UI words in its language (api.Phrase). */
  detailParts?: DetailPart[];
}

/** A sentence of a check's detail: a code and its values; a list of names is `names` and `more`. */
export interface DetailPart {
  code: string;
  params?: Record<string, string>;
}

export interface UpgradeReadinessReport {
  controlPlaneVersion: string;
  latestStable: string;
  upgradeAvailable: boolean;
  /** The next minor, e.g. "1.36". */
  targetVersion?: string;
  /** Whether "requested" could be read from the API server's metrics. */
  usageKnown?: boolean;
  nodes: NodeVersionInfo[];
  deprecatedApis: DeprecatedAPIInfo[];
  checks: ReadinessCheck[];
}

export function normalizeUpgradeReadinessReport(report: Partial<UpgradeReadinessReport> | null | undefined): UpgradeReadinessReport {
  return {
    controlPlaneVersion: report?.controlPlaneVersion ?? "unknown",
    latestStable: report?.latestStable ?? "unknown",
    upgradeAvailable: report?.upgradeAvailable ?? false,
    targetVersion: report?.targetVersion,
    usageKnown: report?.usageKnown,
    nodes: asArray(report?.nodes),
    deprecatedApis: asArray(report?.deprecatedApis),
    checks: asArray(report?.checks),
  };
}

export function useUpgradeReadiness(opts?: { enabled?: boolean }) {
  return useQuery<UpgradeReadinessReport, Error>({
    enabled: opts?.enabled ?? true,
    queryKey: ["upgrade-readiness"],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<UpgradeReadinessReport>>("/api/v1/upgrade/readiness", { signal });
      if (!res?.data) throw new Error("No upgrade readiness data");
      return normalizeUpgradeReadinessReport(res.data);
    },
    staleTime: POLL_INTERVALS.GLACIAL,
    refetchInterval: POLL_INTERVALS.GLACIAL,
  });
}
