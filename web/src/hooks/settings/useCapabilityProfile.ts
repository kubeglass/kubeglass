// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Builds an RBAC-derived {@link CapabilityProfile} from sentinel access reviews,
 * user identity, and cluster info to drive adaptive UI behavior.
 */

import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { retryUpTo } from "@/hooks/kube-query/polling";
import { useClusterInfo } from "@/hooks/kube-query/resource-hooks";
import { askCanI } from "@/hooks/security/can-i";
import { useWhoAmI } from "@/hooks/security/usePermissions";
import { useClusterMarks, withReadOnly } from "@/lib/cluster-marks";
import { useAppStore } from "@/stores/appStore";
import {
  buildProfile,
  buildSentinelChecks,
  type CapabilityProfile,
  LOADING_PROFILE,
  sentinelResultKey,
} from "@/types/capability-profile";

/** Re-probe interval for background RBAC re-evaluation (5 min). */
const REPROBE_INTERVAL = 5 * 60_000;

/** How soon a probe the server couldn't answer is asked again. */
const RETRY_INTERVAL = 15_000;

/** Stale time matching the backend authz cache TTL (30s). */
const STALE_TIME = 30_000;

/**
 * Hook that computes a {@link CapabilityProfile} from RBAC probes.
 *
 * Returns a stable profile object that re-evaluates when the namespace
 * or cluster context changes, on a background timer (5 min), or on
 * manual refresh.
 */
export function useCapabilityProfile(): CapabilityProfile {
  const currentNamespace = useAppStore((s) => s.currentNamespace);
  const currentContext = useAppStore((s) => s.currentContext);
  const markedReadOnly = useClusterMarks().readOnly;

  // Resolve the effective namespace for sentinel checks.
  // "all" means cluster-wide - use empty string for SAR.
  const effectiveNamespace = currentNamespace === "all" ? "default" : currentNamespace;

  // Build sentinel checks for the current namespace
  const sentinelChecks = useMemo(
    () => buildSentinelChecks(effectiveNamespace),
    [effectiveNamespace],
  );

  // 1. Probe RBAC sentinel checks
  const { data: probeData, isPending: probeLoading, isError: probeError } = useQuery({
    queryKey: ["capability-profile", "probe", currentContext, effectiveNamespace],
    // Demo mode allows everything; a check the server couldn't run is no
    // answer, so the probe fails and asks again soon (refetchInterval).
    queryFn: ({ signal }) => askCanI(sentinelChecks, signal),
    staleTime: STALE_TIME,
    gcTime: 10 * 60_000,
    refetchInterval: (query) => (query.state.status === "error" ? RETRY_INTERVAL : REPROBE_INTERVAL),
    refetchOnWindowFocus: true,
    retry: retryUpTo(2),
  });

  // 2. Fetch user identity
  const { data: whoami, isPending: whoamiLoading, isError: whoamiError } = useWhoAmI();

  // 3. Fetch cluster capabilities
  const { data: clusterInfo, isPending: clusterLoading } = useClusterInfo();

  // Build the profile from all three data sources. isPending, not
  // isLoading: while the cluster is unreachable these queries are paused,
  // and a paused query without data is not "loading" but is not known
  // either, so the profile must not fall back to minimal access.
  return useMemo(() => {
    const loading = probeLoading || whoamiLoading || clusterLoading;

    if (loading || !probeData || !whoami) {
      return {
        ...LOADING_PROFILE,
        // No data and no error means the queries have not started yet (the
        // first render). Report that as loading, not as "no permissions".
        loading: loading || (!probeError && !whoamiError),
        error: probeError,
        clusterCapabilities: clusterInfo ?? null,
      };
    }

    // Build allowed map from probe results
    const allowedMap = new Map<string, boolean>();
    for (const r of markedReadOnly ? withReadOnly(probeData.results) : probeData.results) {
      const key = sentinelResultKey({
        verb: r.verb,
        resource: r.resource,
        namespace: r.namespace,
        group: r.group,
        subresource: (r as { subresource?: string }).subresource,
      });
      allowedMap.set(key, r.allowed);
    }

    return buildProfile(whoami, allowedMap, clusterInfo ?? null, effectiveNamespace);
  }, [probeData, whoami, clusterInfo, probeLoading, whoamiLoading, clusterLoading, probeError, whoamiError, effectiveNamespace, markedReadOnly]);
}
