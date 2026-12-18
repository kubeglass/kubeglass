// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * useImages - Fetch the container images the pods use.
 */
import { useQuery } from "@tanstack/react-query";

import { kubeRetry, refreshEvery } from "@/hooks/kube-query/polling";
import { apiClient } from "@/lib/api";

export interface ImageInfo {
  image: string;
  registry: string;
  repository: string;
  tag: string;
  podCount: number;
  namespaces: string[];
  pullPolicy: string;
  hasDigest: boolean;
  isLatest: boolean;
  containers: number;
}

interface ImageSummary {
  totalImages: number;
  totalPods: number;
  latestCount: number;
  noDigestCount: number;
  uniqueRegistries: number;
}

interface ImageResponse {
  images: ImageInfo[];
  summary: ImageSummary;
  /** Namespaces whose pods the user may not list. */
  skippedNamespaces?: string[];
  /** Namespaces the user can see that weren't read, for a user who may not list pods across the cluster. */
  namespacesLeftOut?: number;
}

interface APIEnvelope<T> {
  data: T;
}

/**
 * The images of one namespace, or of every namespace: the ones the cluster
 * is limited to in settings when there are any (`allowed`), else all the
 * user can read.
 */
export function useImages(namespace?: string, allowed: string[] = []) {
  const ns = namespace && namespace !== "all" ? namespace : "";
  const scope = ns || allowed.join(",");
  return useQuery({
    queryKey: ["images", scope || "all"],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams();
      if (ns) params.set("namespace", ns);
      else if (allowed.length > 0) params.set("namespaces", allowed.join(","));
      const res = await apiClient.get<APIEnvelope<ImageResponse>>(
        `/api/v1/images?${params}`,
        { signal },
      );
      return res!.data;
    },
    staleTime: 60_000,
    // A refusal (403) isn't asked again, nor every two minutes (refreshEvery);
    // another failure is asked again once, and at each refresh.
    retry: kubeRetry,
    refetchInterval: refreshEvery(120_000),
  });
}
