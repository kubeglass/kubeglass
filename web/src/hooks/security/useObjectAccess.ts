// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useQuery } from "@tanstack/react-query";

import { retryUpTo } from "@/hooks/kube-query/polling";
import { useClusterMarks, withReadOnly } from "@/lib/cluster-marks";
import type { PermissionCheck, PermissionResult } from "@/types";

import { askCanI } from "./can-i";

/** The object a page shows, as the permission checks name it. */
export interface AccessTarget {
  /** API group, "" for the core group. */
  group: string;
  /** Plural resource, as in the API path. */
  resource: string;
  /** "" for cluster-scoped objects. */
  namespace: string;
  name: string;
  /** Its pods' logs can be read: a pod, or a workload whose logs the page merges. */
  logs: boolean;
  /** A shell can be opened in it: a pod. */
  exec: boolean;
  /** Another cluster than the tab's, for a dock tab that shows one. */
  cluster?: string;
}

/** What the user may do with one object; see useObjectAccess. */
export interface ObjectAccess {
  logs: boolean;
  exec: boolean;
  edit: boolean;
  delete: boolean;
  /** The server's answer to a refused delete, with what would allow it; readOnly on a cluster marked so. */
  deleteRefusal?: PermissionResult;
  /** The server answered; false while the answer loads or when it couldn't check. */
  known: boolean;
}

const OPEN: ObjectAccess = { logs: true, exec: true, edit: true, delete: true, known: false };

/**
 * What the user may do with one object: read its pods' logs, open a shell
 * in it and change it. It asks about the object's own namespace, not the
 * namespace picker's, since links, search and the Overview open objects
 * anywhere. While the answer loads, or when the server couldn't check, the
 * answer is yes: the API server still refuses what RBAC doesn't allow, and
 * a hidden Logs tab the user may open is worse than a plain refusal. On a
 * cluster marked read-only, shells, edits and deletes are off. Edit and
 * delete are asked of the object's own resource and group, so they hold for
 * every kind, custom resources too.
 */
export function useObjectAccess(target: AccessTarget | undefined): ObjectAccess {
  const markedReadOnly = useClusterMarks(target?.cluster).readOnly;
  const checks: PermissionCheck[] = [];
  if (target) {
    const { group, resource, namespace, name } = target;
    if (target.logs) checks.push({ verb: "get", resource: "pods", subresource: "log", namespace, group: "" });
    // A shell runs in this pod, so ask about it by name: a Role can name pods.
    if (target.exec) checks.push({ verb: "create", resource: "pods", subresource: "exec", namespace, name, group: "" });
    // The YAML tab and the values editor save with a patch of what changed, as kubectl edit does.
    checks.push({ verb: "patch", resource, namespace, name, group });
    checks.push({ verb: "delete", resource, namespace, name, group });
  }
  const { data } = useQuery({
    queryKey: ["object-access", target?.cluster ?? "", ...checks.map((c) => [c.verb, c.group, c.resource, c.subresource ?? "", c.namespace, c.name ?? ""].join(":"))],
    queryFn: ({ signal }) => askCanI(checks, signal, target?.cluster),
    enabled: !!target?.resource,
    staleTime: 30_000,
    // Until it gets an answer the page shows everything; ask again soon.
    refetchInterval: (query) => (query.state.status === "error" ? 15_000 : false),
    retry: retryUpTo(2),
  });

  if (!data) return markedReadOnly ? { ...OPEN, exec: false, edit: false, delete: false } : OPEN;
  const results = markedReadOnly ? withReadOnly(data.results) : data.results;
  const resultOf = (verb: string, subresource = "") => results.find((r) => r.verb === verb && (r.subresource ?? "") === subresource);
  const allowed = (verb: string, subresource = "") => resultOf(verb, subresource)?.allowed ?? true;
  const del = resultOf("delete");
  return {
    logs: allowed("get", "log"),
    exec: allowed("create", "exec"),
    edit: allowed("patch"),
    delete: del?.allowed ?? true,
    deleteRefusal: del && !del.allowed ? del : undefined,
    known: true,
  };
}
