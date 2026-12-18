// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * usePodEnv - Fetch resolved environment variables for a pod container.
 */
import { useQuery } from "@tanstack/react-query";

import { apiClient } from "@/lib/api";

export interface ResolvedEnvVar {
  name: string;
  value: string;
  source: "inline" | "configmap" | "secret" | "fieldRef" | "resourceFieldRef" | "envFrom";
  sourceDetail: string;
  masked: boolean;
  /** A value the container doesn't get: overriddenBy's source, a later envFrom source or an env entry, replaces it. */
  overridden?: boolean;
  overriddenBy?: string;
  /** An optional reference whose ConfigMap, Secret or key isn't there: the kubelet skips it, so it sets nothing. */
  unset?: boolean;
}

interface ResolvedEnvResponse {
  podName: string;
  containerName: string;
  env: ResolvedEnvVar[];
}

interface APIEnvelope<T> {
  data: T;
}

export function usePodEnv(namespace: string, podName: string, container = "") {
  return useQuery<ResolvedEnvResponse>({
    queryKey: ["pod-env", namespace, podName, container],
    queryFn: async ({ signal }) => {
      const params = container ? `?container=${encodeURIComponent(container)}` : "";
      const res = await apiClient.get<APIEnvelope<ResolvedEnvResponse>>(
        `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(podName)}/env${params}`,
        { signal },
      );
      return res!.data;
    },
    enabled: !!namespace && !!podName,
    staleTime: 30_000,
  });
}
