// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useQuery } from "@tanstack/react-query";

import { useClusterMarks } from "@/lib/cluster-marks";
import type { PermissionCheck, PermissionResult } from "@/types";

import { askCanI } from "./can-i";

/**
 * The answer to one permission check, such as create Deployments in shop,
 * for checks that don't have a named KubeAction: whether it is allowed and,
 * when not, the server's reason and the binding that would allow it.
 * Undefined while the answer loads; null skips the check. On a cluster
 * marked read-only only reads pass.
 */
export function useCanIResult(check: PermissionCheck | null): PermissionResult | undefined {
  const markedReadOnly = useClusterMarks().readOnly;
  const { data } = useQuery({
    queryKey: ["can-i", check?.verb, check?.group ?? "", check?.resource, check?.subresource ?? "", check?.namespace ?? "", check?.name ?? ""],
    // A check the server couldn't run is no answer: it stays undefined.
    queryFn: async ({ signal }): Promise<PermissionResult> => (await askCanI([check!], signal)).results[0] ?? { ...check!, allowed: false },
    enabled: !!check?.resource,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  if (!check) return undefined;
  if (markedReadOnly && check.verb !== "get" && check.verb !== "list" && check.verb !== "watch") return { ...check, allowed: false, readOnly: true };
  return data;
}

/** Whether the user may do one thing; see useCanIResult. */
export function useCanI(check: PermissionCheck | null): boolean | undefined {
  return useCanIResult(check)?.allowed;
}
