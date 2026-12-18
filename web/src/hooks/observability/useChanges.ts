// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useQuery } from "@tanstack/react-query";

import { whileSameList } from "@/hooks/kube-query/resource-hooks";
import { apiClient } from "@/lib/api";
import type { APIEnvelope } from "@/types/kubernetes";

/** One changed field (internal/changes.FieldChange). Old and New are absent for Secret values. */
export interface FieldChange {
  path: string;
  old?: string;
  new?: string;
}

/**
 * Where a change KubeGlass didn't see happen was read from: a Deployment's
 * ReplicaSets, a StatefulSet's or DaemonSet's ControllerRevisions, Helm's
 * release records, or an object's creation time and managed fields; or,
 * for one made through KubeGlass that it doesn't watch for (a pod deleted,
 * a release uninstalled), its audit log.
 */
export type ChangeSource = "replicasets" | "controllerrevisions" | "helm" | "metadata" | "audit";

/** A change (internal/changes.Change): one KubeGlass recorded, or one from the cluster's records (source). */
export interface ChangeEntry {
  id: number;
  time: string;
  action: "created" | "updated" | "deleted";
  group?: string;
  resource: string;
  kind: string;
  namespace?: string;
  name: string;
  uid?: string;
  /** The field manager that made it, e.g. "kubectl-edit", "helm". */
  manager?: string;
  /** Who made it, when it came through KubeGlass. */
  user?: string;
  fields?: FieldChange[];
  truncated?: boolean;
  /** An update whose fields aren't known: the cluster keeps when and by whom, not what it held before. */
  fieldsUnknown?: boolean;
  automatic?: boolean;
  /**
   * On an automatic change that stands for several updates by its field
   * manager within ten minutes: how many, and when the last was (time is
   * the first). Its fields go from before the first to after the last.
   */
  count?: number;
  until?: string;
  /** Absent for the changes KubeGlass recorded itself. */
  source?: ChangeSource;
  /** The time is worked out, not recorded: a rollback brought back an older revision. */
  timeEstimated?: boolean;
  /** The workload's or Helm release's revision the change made. */
  revision?: number;
  /** The revision a Helm rollback went back to. */
  rollbackTo?: number;
  /** The Helm release a deleted object was part of. */
  release?: string;
  /** What the cluster says about why: a revision's change cause, or Helm's note on a rollback or failure. */
  cause?: string;
  /** KubeGlass can undo it (POST …/revert). */
  revertible?: boolean;
  /** Why it can't be undone: "secret", "large", "expired", "unknown", "superseded", "helm", "deleted" or "folded". */
  noRevert?: string;
  /** It was undone through KubeGlass. */
  reverted?: boolean;
}

/**
 * A kind KubeGlass records changes to, or a kind of record it reads, in
 * some namespaces only (changes.Partly): its credentials for the cluster
 * may list it there and not across the cluster.
 */
export interface PartlyCovered {
  /** "deployments", "replicasets", "helmreleases"… */
  resource: string;
  /** The namespaces it is recorded or read in that you may list it in; with a namespace asked for, that one if it is one. */
  namespaces: string[] | null;
  /** Namespaces its credentials may list it in too that KubeGlass leaves out: the first of them, or the one asked for. */
  leftOut?: string[];
  /** How many namespaces it leaves out in all. */
  leftOutCount?: number;
}

/**
 * Whether the cluster's own records (rollouts, Helm releases, config
 * writes) were read into its history yet (changes.HistoryState), which
 * couldn't be, by resource ("replicasets", "helmreleases"…), in the
 * namespace asked for or anywhere, and which were read in some namespaces
 * only.
 */
export interface HistoryState {
  state?: "reading" | "done";
  unread?: string[];
  partlyRead?: PartlyCovered[];
}

/** GET /api/v1/changes (api.ChangesResponse). */
export interface ChangesData {
  changes: ChangeEntry[];
  total: number;
  /**
   * From when KubeGlass's record of the changes people and tools made is
   * complete: when it started recording, or the newest change it dropped to
   * make room. Changes from the cluster's records can be older.
   */
  since: string;
  /** From when its record of automatic changes is complete, when that is later than since. */
  automaticSince?: string;
  /**
   * Kinds KubeGlass records no changes to, in the namespace asked for or
   * anywhere: its credentials may not list them there, or (partlyRecorded
   * says so) the namespace is left out.
   */
  unrecorded?: string[];
  /** Kinds it records in some namespaces only. */
  partlyRecorded?: PartlyCovered[];
  /** Absent when nothing reads the cluster's own records. */
  history?: HistoryState;
}

export interface ChangesQuery {
  namespace?: string;
  resource?: string;
  name?: string;
  automatic?: boolean;
  limit?: number;
}

/** Kinds KubeGlass records changes for, by the lowercase kind in detail URLs. */
export const RECORDED_KINDS: Record<string, string> = {
  deployment: "deployments",
  statefulset: "statefulsets",
  daemonset: "daemonsets",
  cronjob: "cronjobs",
  service: "services",
  ingress: "ingresses",
  configmap: "configmaps",
  secret: "secrets",
  horizontalpodautoscaler: "horizontalpodautoscalers",
};

/**
 * The query key of GET /api/v1/changes?qs: what it asks about, then how,
 * so a list shows another one's changes while it loads only when they are
 * the same object's or namespace's (whileSameList with the first 4 parts).
 */
export function changesKey(namespace: string, resource: string | undefined, name: string | undefined, qs: string) {
  return ["changes", namespace, resource ?? "", name ?? "", qs] as const;
}

export function useChanges(query: ChangesQuery, opts?: { enabled?: boolean }) {
  const namespace = query.namespace && query.namespace !== "all" ? query.namespace : "";
  const params = new URLSearchParams();
  if (namespace) params.set("namespace", namespace);
  if (query.resource) params.set("resource", query.resource);
  if (query.name) params.set("name", query.name);
  if (query.automatic) params.set("automatic", "true");
  if (query.limit) params.set("limit", String(query.limit));
  const qs = params.toString();
  const queryKey = changesKey(namespace, query.resource, query.name, qs);
  return useQuery<ChangesData, Error>({
    queryKey,
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<APIEnvelope<ChangesData>>(`/api/v1/changes${qs ? `?${qs}` : ""}`, { signal });
      return res?.data ?? { changes: [], total: 0, since: "" };
    },
    enabled: opts?.enabled ?? true,
    refetchInterval: 10_000,
    // The same object's or namespace's, with automatic changes or a limit asked for or not.
    placeholderData: whileSameList<ChangesData>(queryKey, 4),
    // Served by KubeGlass itself, not the cluster, so it loads while the
    // cluster is unreachable (when the onlineManager pauses everything else).
    networkMode: "always",
  });
}
