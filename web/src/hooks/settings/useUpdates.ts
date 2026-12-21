// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useWhoAmI } from "@/hooks/security/usePermissions";
import { apiClient } from "@/lib/api";
import { isDemoMode } from "@/lib/demoMode";
import type { APIEnvelope } from "@/types/kubernetes";

/** How this copy of KubeGlass was installed (internal/updates). */
export type InstallMethod = "homebrew" | "helm" | "docker" | "kubernetes" | "deb" | "rpm" | "apk" | "binary";

/** How to install a version the way this copy was installed (internal/updates.Install). */
export interface UpdateInstall {
  method: InstallMethod;
  /** Shell commands that install it, in order. */
  commands?: string[];
  /** The version's container image, for docker and kubernetes. */
  image?: string;
  /** The version's file for this system, for packages and binaries. */
  file?: string;
  downloadUrl?: string;
  releaseUrl?: string;
  docsUrl: string;
}

/** Why the last check failed (internal/updates). */
export type UpdateError = "unreachable" | "status" | "bad_response";

/** GET /api/v1/updates (internal/updates.Status). */
export interface UpdateStatus {
  /** Whether checks are on (the update_check setting). */
  enabled: boolean;
  /** Whether this build is a release; only a release checks. */
  release: boolean;
  /** The running version, as "1.0.1". */
  current: string;
  /** The newest release, once a check worked. */
  latest?: string;
  /** Whether latest is newer than current. */
  available: boolean;
  publishedAt?: string;
  notesUrl?: string;
  /** When the last check ended, whether or not it worked. */
  checkedAt?: string;
  error?: UpdateError;
  errorDetail?: string;
  install: UpdateInstall;
}

export const UPDATES_KEY = ["updates"] as const;

/** An hour: the server asks GitHub once a day, so asking the server more often costs nothing. */
const REFRESH_MS = 60 * 60_000;

/**
 * Whether a newer KubeGlass is out. Only admins can act on it, and the
 * server answers only them, so for anyone else, and in the demo, nothing is
 * asked and data stays undefined.
 */
export function useUpdateStatus() {
  const admin = useWhoAmI().data?.isAdmin === true;
  return useQuery({
    queryKey: UPDATES_KEY,
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<UpdateStatus>>("/api/v1/updates", { signal });
      return res?.data ?? null;
    },
    enabled: admin && !isDemoMode(),
    staleTime: REFRESH_MS,
    refetchInterval: REFRESH_MS,
    refetchOnWindowFocus: false,
    retry: 1,
    // Served by KubeGlass itself, so it loads while a cluster is unreachable.
    networkMode: "always",
  });
}

/** The newer release, when there is one; undefined otherwise. */
export function useAvailableUpdate(): UpdateStatus | undefined {
  const { data } = useUpdateStatus();
  return data?.available && data.latest ? data : undefined;
}

/** Ask GitHub now (Settings › About › Check now); the server spaces these a few seconds apart. */
export function useCheckForUpdates() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const res = await apiClient.post<APIEnvelope<UpdateStatus>>("/api/v1/updates/check");
      return res?.data ?? null;
    },
    onSuccess: (status) => {
      if (status) qc.setQueryData(UPDATES_KEY, status);
    },
  });
}
