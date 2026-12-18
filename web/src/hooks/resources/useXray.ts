// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Xray dependency tree hooks.
 */

import { useQuery } from "@tanstack/react-query";

import { apiClient } from "@/lib/api";
import type { APIEnvelope } from "@/types/core";

// Types

export interface XrayNode {
  kind: string;
  name: string;
  namespace?: string;
  status: "ok" | "warning" | "error" | "unknown" | "inactive";
  relationship: string;
  children?: XrayNode[];
}

// Query keys

const xrayKeys = {
  all: ["xray"] as const,
  resource: (resource: string, group: string | undefined, name: string, namespace?: string) =>
    [...xrayKeys.all, resource, group ?? "", namespace ?? "_cluster", name] as const,
};

// Hook

/**
 * The tree of objects related to one. group is its resource's API group
 * ("" for the core group): the server builds a built-in resource's tree
 * only for that group, so a custom resource of the same plural (Knative's
 * services) gets itself alone, not the core Service of its name.
 */
export function useXray(resource: string, name: string, namespace?: string, group?: string) {
  return useQuery({
    queryKey: xrayKeys.resource(resource, group, name, namespace),
    queryFn: async ({ signal }) => {
      const base = namespace
        ? `/api/v1/xray/namespaces/${encodeURIComponent(namespace)}/${encodeURIComponent(resource)}/${encodeURIComponent(name)}`
        : `/api/v1/xray/${encodeURIComponent(resource)}/${encodeURIComponent(name)}`;
      const path = group === undefined ? base : `${base}?group=${encodeURIComponent(group)}`;
      const res = await apiClient.get<APIEnvelope<XrayNode>>(path, { signal });
      return res?.data ?? null;
    },
    enabled: !!resource && !!name,
    staleTime: 30_000,
  });
}
