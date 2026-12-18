// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * React Query mutations for Argo Rollout lifecycle actions:
 * promote, abort, retry, restart. Their callers say when one fails, in
 * mutate's onError, while they are on screen; after that the app's toast
 * does (lib/mutation-errors).
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";

import { apiClient, P } from "@/lib/api";

import { rolloutKeys } from "./useRollouts";

export function usePromoteRollout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ namespace, name, full }: { namespace: string; name: string; full?: boolean }) =>
      apiClient.post(`/api/v1/rollouts/${P(namespace)}/${P(name)}/promote`, { full: full ?? false }),
    meta: { handlesOwnErrors: "while-shown" },
    onSuccess: () => qc.invalidateQueries({ queryKey: rolloutKeys.all }),
  });
}

export function useAbortRollout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ namespace, name }: { namespace: string; name: string }) =>
      apiClient.post(`/api/v1/rollouts/${P(namespace)}/${P(name)}/abort`),
    meta: { handlesOwnErrors: "while-shown" },
    onSuccess: () => qc.invalidateQueries({ queryKey: rolloutKeys.all }),
  });
}

export function useRetryRollout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ namespace, name }: { namespace: string; name: string }) =>
      apiClient.post(`/api/v1/rollouts/${P(namespace)}/${P(name)}/retry`),
    meta: { handlesOwnErrors: "while-shown" },
    onSuccess: () => qc.invalidateQueries({ queryKey: rolloutKeys.all }),
  });
}

export function useRestartRollout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ namespace, name }: { namespace: string; name: string }) =>
      apiClient.post(`/api/v1/rollouts/${P(namespace)}/${P(name)}/restart`),
    meta: { handlesOwnErrors: "while-shown" },
    onSuccess: () => qc.invalidateQueries({ queryKey: rolloutKeys.all }),
  });
}
