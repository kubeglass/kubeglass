// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useMemo } from "react";

import { useProfile } from "@/contexts/CapabilityProfileContext";
import { useClusterInfo } from "@/hooks/kube-query/resource-hooks";
import { useMetricsSource } from "@/hooks/observability/useUsageHistory";
import type { NavContext } from "@/lib/navigation";

/** The access profile, cluster features and metrics source that decide which pages show. */
export function useNavContext(): NavContext {
  const profile = useProfile();
  const { data: cluster } = useClusterInfo();
  const { data: metrics } = useMetricsSource();
  return useMemo(() => ({ profile, cluster: cluster ?? undefined, metrics }), [profile, cluster, metrics]);
}
