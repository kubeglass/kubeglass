// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The Access page's questions and actions: who the cluster takes you for,
 * what a subject may do, who may do something, and creating a role or
 * binding.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { kubeRetry, refreshEvery } from "@/hooks/kube-query/polling";
import { apiClient, P } from "@/lib/api";
import type { APIEnvelope } from "@/types/core";
import type { AccessMatrixResponse, ClusterIdentity, OwnAccessResponse, SubjectKind, WhoCanAnswer, WhoCanResponse } from "@/types/rbac";

export interface PolicyRule {
  apiGroups: string[];
  resources: string[];
  verbs: string[];
  resourceNames?: string[];
}

/** POST /api/v1/rbac/roles (api.CreateRoleRequest). */
export interface CreateRoleRequest {
  name: string;
  namespace?: string;
  clusterScoped: boolean;
  rules: PolicyRule[];
  labels?: Record<string, string>;
}

/** POST /api/v1/rbac/bindings (api.CreateBindingRequest). */
export interface CreateBindingRequest {
  name: string;
  namespace?: string;
  clusterScoped: boolean;
  roleRef: { kind: "Role" | "ClusterRole"; name: string };
  subjects: { kind: SubjectKind; name: string; namespace?: string }[];
}

/** A user, group or service account to look up. */
export interface SubjectQuery {
  kind: SubjectKind;
  name: string;
  /** A service account's namespace. */
  namespace?: string;
  /** Groups the subject is in, whose bindings count too. */
  groups?: readonly string[];
}

/** Who the session's cluster takes the signed-in user for. */
export function useClusterIdentity() {
  return useQuery<ClusterIdentity | undefined, Error>({
    queryKey: ["rbac", "identity"],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<ClusterIdentity>>("/api/v1/authz/identity", { signal });
      return res?.data;
    },
    staleTime: 5 * 60_000,
  });
}

/** The name the matrix endpoint takes: a service account is system:serviceaccount:<ns>:<name>. */
function subjectPathName(s: Pick<SubjectQuery, "kind" | "name" | "namespace">): string {
  return s.kind === "ServiceAccount" && s.namespace ? `system:serviceaccount:${s.namespace}:${s.name}` : s.name;
}

/**
 * What a subject may do, from the cluster's bindings; in one namespace when
 * given. It refreshes every 30 seconds, also after a refresh fails, and
 * stops only for a 4xx with nothing to show, such as a refusal (403)
 * (refreshEvery). A 4xx isn't retried (kubeRetry).
 */
export function useAccessMatrix(subject: SubjectQuery | undefined, namespace?: string) {
  const params = new URLSearchParams();
  if (subject && subject.kind !== "ServiceAccount") params.set("kind", subject.kind);
  for (const g of subject?.groups ?? []) params.append("group", g);
  if (namespace) params.set("namespace", namespace);
  const query = params.toString();
  return useQuery<AccessMatrixResponse | undefined, Error>({
    queryKey: ["rbac", "matrix", subject?.kind, subject?.namespace, subject?.name, query],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<AccessMatrixResponse>>(
        `/api/v1/rbac/matrix/${P(subjectPathName(subject!))}${query ? `?${query}` : ""}`,
        { signal },
      );
      return res?.data;
    },
    enabled: !!subject?.name,
    retry: kubeRetry,
    refetchInterval: refreshEvery(30_000),
  });
}

/** What you may do in namespace, as the API server's rules review says: for when you may not read the bindings. */
export function useOwnAccess(namespace: string | undefined, enabled: boolean) {
  return useQuery<OwnAccessResponse | undefined, Error>({
    queryKey: ["rbac", "own", namespace],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<OwnAccessResponse>>(`/api/v1/authz/rules?${new URLSearchParams({ namespace: namespace! })}`, { signal });
      return res?.data;
    },
    enabled: enabled && !!namespace,
    retry: kubeRetry,
    staleTime: 30_000,
  });
}

/** The subjects that may do verb on resource, in a namespace or anywhere. */
export function useWhoCan(verb: string, resource: string, namespace?: string, enabled = true) {
  const params = new URLSearchParams({ verb, resource });
  if (namespace) params.set("namespace", namespace);
  return useQuery<WhoCanAnswer, Error>({
    queryKey: ["rbac", "who-can", verb, resource, namespace ?? ""],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<WhoCanResponse>(`/api/v1/rbac/who-can-access?${params}`, { signal });
      return {
        entries: res?.data ?? [], refused: res?.refused, unread: res?.unread, group: res?.group,
        notServed: res?.notServed, servedAs: res?.servedAs, discoveryUnavailable: res?.discoveryUnavailable, namedRulesIgnored: res?.namedRulesIgnored,
      };
    },
    enabled: enabled && !!verb && !!resource,
    retry: kubeRetry,
    staleTime: 60_000,
  });
}

export function useCreateRole() {
  const qc = useQueryClient();
  return useMutation({
    // Security › Access says what failed while it's on screen (lib/mutation-errors).
    meta: { handlesOwnErrors: "while-shown" },
    mutationFn: (req: CreateRoleRequest) => apiClient.post("/api/v1/rbac/roles", req),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["rbac"] }),
  });
}

export function useCreateBinding() {
  const qc = useQueryClient();
  return useMutation({
    // Security › Access says what failed while it's on screen (lib/mutation-errors).
    meta: { handlesOwnErrors: "while-shown" },
    mutationFn: (req: CreateBindingRequest) => apiClient.post("/api/v1/rbac/bindings", req),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["rbac"] }),
  });
}
