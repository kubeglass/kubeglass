// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Undoing a recorded change (internal/changes.Revert): a dry run that says
 * what would happen, then the revert, as the signed-in user.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { ChangeEntry } from "@/hooks/observability/useChanges";
import { apiClient, ApiError, P } from "@/lib/api";
import type { APIEnvelope } from "@/types/kubernetes";

type Obj = Record<string, unknown> & { metadata?: { name?: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string> } };

/** POST …/revert (api.RevertResponse). */
export interface RevertResult {
  /** The object as it is; null for one the change deleted. */
  before: Obj | null;
  /** The object once the change is undone. */
  after: Obj;
  dryRun: boolean;
}

function revertPath(c: Pick<ChangeEntry, "id" | "group" | "resource" | "namespace" | "name">, dryRun: boolean): string {
  const q = new URLSearchParams({ change: String(c.id) });
  if (c.group) q.set("group", c.group);
  if (dryRun) q.set("dryRun", "true");
  return `/api/v1/namespaces/${P(c.namespace)}/${P(c.resource)}/${P(c.name)}/revert?${q}`;
}

/** Fields that changed again since, from a 409 changed_since. */
export function changedSincePaths(err: unknown): string[] | undefined {
  if (!(err instanceof ApiError) || err.status !== 409) return undefined;
  const body = err.body as { error?: string; paths?: unknown } | undefined;
  return body?.error === "changed_since" && Array.isArray(body.paths) ? body.paths.filter((p): p is string => typeof p === "string") : undefined;
}

/** What reverting c would do, checked by the API server without saving. */
export function useRevertPreview(c: ChangeEntry | undefined, enabled: boolean) {
  return useQuery<RevertResult, Error>({
    // Not under "changes": reverting refreshes those, and this one would then say the change is already undone.
    queryKey: ["revert-preview", c?.id],
    queryFn: async () => {
      const res = await apiClient.post<APIEnvelope<RevertResult>>(revertPath(c!, true));
      if (!res?.data) throw new Error("empty response");
      return res.data;
    },
    enabled: enabled && !!c,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
}

/** Reverts a change, then refreshes what it touches. */
export function useRevertChange() {
  const queryClient = useQueryClient();
  return useMutation<RevertResult, Error, ChangeEntry>({
    // Its callers say what failed while they're on screen (lib/mutation-errors).
    meta: { handlesOwnErrors: "while-shown" },
    mutationFn: async (c) => {
      const res = await apiClient.post<APIEnvelope<RevertResult>>(revertPath(c, false));
      if (!res?.data) throw new Error("empty response");
      return res.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["changes"] });
      void queryClient.invalidateQueries({ queryKey: ["problems"] });
      void queryClient.invalidateQueries({ queryKey: ["timeline"] });
    },
  });
}
