// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Runtime settings hooks.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { UPDATES_KEY } from "@/hooks/settings/useUpdates";
import { apiClient } from "@/lib/api";
import type { APIEnvelope } from "@/types/core";
import type {
  SettingsResponse,
  SettingsUpdateRequest,
} from "@/types/settings";

const settingsKeys = {
  all: ["settings"] as const,
  settings: () => [...settingsKeys.all, "current"] as const,
};

/** Fetch the current effective settings. */
export function useSettings() {
  return useQuery({
    queryKey: settingsKeys.settings(),
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<SettingsResponse>>(
        "/api/v1/settings",
        { signal },
      );
      return res?.data ?? null;
    },
    staleTime: 30_000,
    refetchInterval: 60_000,
    // Served by KubeGlass itself, not the cluster, so it loads while the
    // cluster is unreachable (when the onlineManager pauses everything else).
    networkMode: "always",
  });
}

/** Partially update settings with optimistic UI. */
export function useUpdateSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (patch: SettingsUpdateRequest) => {
      const res = await apiClient.put<APIEnvelope<SettingsResponse>>(
        "/api/v1/settings",
        patch,
      );
      return res?.data ?? null;
    },
    onMutate: async (patch) => {
      await qc.cancelQueries({ queryKey: settingsKeys.settings() });
      const previous = qc.getQueryData<SettingsResponse | null>(
        settingsKeys.settings(),
      );

      // Optimistically update matching setting entries.
      qc.setQueryData<SettingsResponse | null>(
        settingsKeys.settings(),
        (old) => {
          if (!old) return old;
          return {
            ...old,
            settings: old.settings.map((entry) => {
              const patchValue = (patch as Record<string, unknown>)[entry.key];
              if (patchValue !== undefined) {
                return { ...entry, value: patchValue as string | number | boolean, source: "override" };
              }
              return entry;
            }),
          };
        },
      );

      return { previous };
    },
    onError: (_err, _patch, context) => {
      if (context?.previous !== undefined) {
        qc.setQueryData(settingsKeys.settings(), context.previous);
      }
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: settingsKeys.settings() });
      // update_check turns the update notice on or off.
      void qc.invalidateQueries({ queryKey: UPDATES_KEY });
    },
  });
}

/** Reset a single admin setting to its env/default value. */
export function useResetSetting() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (key: string) => {
      const res = await apiClient.put<APIEnvelope<SettingsResponse>>(
        "/api/v1/settings",
        { reset: [key] },
      );
      return res?.data ?? null;
    },
    onMutate: async (key) => {
      await qc.cancelQueries({ queryKey: settingsKeys.settings() });
      const previous = qc.getQueryData<SettingsResponse | null>(
        settingsKeys.settings(),
      );

      // Optimistically revert the setting to its default value / source.
      qc.setQueryData<SettingsResponse | null>(
        settingsKeys.settings(),
        (old) => {
          if (!old) return old;
          return {
            ...old,
            settings: old.settings.map((entry) =>
              entry.key === key
                ? { ...entry, value: entry.default, source: "default" }
                : entry,
            ),
          };
        },
      );

      return { previous };
    },
    onError: (_err, _key, context) => {
      if (context?.previous !== undefined) {
        qc.setQueryData(settingsKeys.settings(), context.previous);
      }
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: settingsKeys.settings() });
      // update_check turns the update notice on or off.
      void qc.invalidateQueries({ queryKey: UPDATES_KEY });
    },
  });
}
