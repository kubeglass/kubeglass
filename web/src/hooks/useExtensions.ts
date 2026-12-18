// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { useLocation } from "react-router";

import { parseResourcePath, RESOURCES_PATH } from "@/kinds/paths";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { apiClient } from "@/lib/api";
import type { ExtensionProblem, Extensions, ExtensionsFile, Scene } from "@/lib/extensions";
import { useAppStore } from "@/stores/appStore";
import type { APIEnvelope } from "@/types/kubernetes";

/** The extensions file as the server has it now (GET /api/v1/extensions). */
export function useExtensions() {
  return useQuery<Extensions>({
    queryKey: ["extensions"],
    queryFn: async ({ signal }) => (await apiClient.get<APIEnvelope<Extensions>>("/api/v1/extensions", { signal }))?.data ?? { path: "", found: false },
    staleTime: 30_000,
    refetchInterval: 60_000,
    // Served by KubeGlass, not the cluster.
    networkMode: "always",
  });
}

/** Why the file can't be saved here (api.extensionsSave*). */
export type SaveBlocked = "admin" | "readOnly" | "notWritable";

/** GET /api/v1/extensions/file: the file's text, for the editor. */
export interface ExtensionsText {
  path: string;
  found: boolean;
  content: string;
  /** Names this version; "" without a file. */
  hash: string;
  notWritable?: string;
  canSave: boolean;
  saveBlocked?: SaveBlocked;
  canImport: boolean;
  inCluster: boolean;
}

export function useExtensionsFile(enabled = true) {
  return useQuery<ExtensionsText>({
    queryKey: ["extensions", "file"],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<ExtensionsText>>("/api/v1/extensions/file", { signal });
      if (!res?.data) throw new Error("No extensions file");
      return res.data;
    },
    enabled,
    staleTime: 5_000,
    // Changes on disk show up while the editor is open.
    refetchInterval: 10_000,
    networkMode: "always",
  });
}

/** POST /api/v1/extensions/validate: what text would add, and its mistakes. */
export interface Validated {
  problems: ExtensionProblem[];
  file: ExtensionsFile;
}

/** Checks text as the server reads it, keeping the last answer while the next one comes. */
export function useValidateExtensions(text: string | undefined) {
  return useQuery<Validated>({
    queryKey: ["extensions", "validate", text],
    queryFn: async ({ signal }) => {
      const res = await apiClient.post<APIEnvelope<Validated>>("/api/v1/extensions/validate", { content: text }, { signal });
      return res?.data ?? { problems: [], file: {} };
    },
    enabled: text !== undefined,
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    networkMode: "always",
  });
}

/** PUT /api/v1/extensions/file. */
export interface SaveRequest {
  content: string;
  baseHash: string;
  force?: boolean;
}

export interface Saved {
  loaded: Extensions;
  /** Names the version saved. */
  hash: string;
  backup?: string;
}

/** Saves the file; the UI picks up what it adds at once. */
export function useSaveExtensions() {
  const queryClient = useQueryClient();
  return useMutation({
    // Its callers say what failed, also once they've gone (mutateAsync with a catch).
    meta: { handlesOwnErrors: true },
    mutationFn: async (req: SaveRequest) => (await apiClient.put<APIEnvelope<Saved>>("/api/v1/extensions/file", req))?.data,
    onSuccess: (saved, req) => {
      if (!saved) return;
      queryClient.setQueryData(["extensions"], saved.loaded);
      // The editor shows what was saved at once, not the old text until the next read.
      queryClient.setQueryData<ExtensionsText>(["extensions", "file"], (old) => (old ? { ...old, found: true, content: req.content, hash: saved.hash } : old));
      void queryClient.invalidateQueries({ queryKey: ["extensions"] });
    },
  });
}

/** One of k9s's files (extensions.K9sFile). */
export interface K9sFile {
  name: string;
  path: string;
  found: boolean;
  problem?: string;
}

/** A k9s entry and what it became (extensions.K9sEntry). */
export interface K9sEntry {
  source: string;
  name: string;
  status: "maps" | "changed" | "skipped" | "exists";
  notes?: string[];
  result?: string;
}

/** GET /api/v1/extensions/k9s. */
export interface K9sPreview {
  dir: string;
  looked: string[];
  files: K9sFile[];
  entries: K9sEntry[];
  content: string;
  baseHash: string;
}

export function useK9sImport(enabled: boolean) {
  return useQuery<K9sPreview>({
    queryKey: ["extensions", "k9s"],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<K9sPreview>>("/api/v1/extensions/k9s", { signal });
      if (!res?.data) throw new Error("No k9s preview");
      return res.data;
    },
    enabled,
    staleTime: 0,
    gcTime: 0,
    networkMode: "always",
  });
}

/**
 * The page as links and hotkeys see it: the cluster, the namespace of the
 * object open or the one picked, and the kind of the list or object open.
 */
export function usePageScene(): Scene {
  const context = useAppStore((s) => s.currentContext);
  const picked = useAppStore((s) => s.currentNamespace);
  const { pathname } = useLocation();
  const registry = useKindRegistry();
  return useMemo(() => {
    const addr = pathname.startsWith(`${RESOURCES_PATH}/`) ? parseResourcePath(pathname.slice(RESOURCES_PATH.length + 1)) : undefined;
    const kind = addr ? registry.resolve(addr.kindName) : undefined;
    const namespace = addr?.namespace ?? (picked && picked !== "all" ? picked : "");
    return { context, namespace, kind };
  }, [context, picked, pathname, registry]);
}
