// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The cluster's projects (lib/projects.ts), found in the namespace list,
 * and the request that changes which namespaces a project has.
 *
 * The list is used whenever the API server allows it, allowed namespaces
 * set or not, so a project has every one of its namespaces. Someone who
 * may read only some namespaces can't list them (403): there each of the
 * allowed namespaces is asked for by name. A RoleBinding in a namespace
 * lets its subjects get that namespace, since the API server treats the
 * namespace object as in itself, so its labels come. The projects are
 * then those of the namespaces read, and scope says so.
 */
import { useMutation, useQueries, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";

import { kubeRetry, usePollInterval } from "@/hooks/kube-query/polling";
import { useAllowedNamespaces } from "@/hooks/kube-query/resource-hooks";
import type { KubeObject } from "@/kinds/types";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { useObjects } from "@/kinds/useObjects";
import { apiClient, ApiError, P } from "@/lib/api";
import { slimKubeObject } from "@/lib/kube-objects";
import { mergeNamedNamespaces, type NamedNamespaces, type NamespaceRead, type Project, type ProjectApplyRequest, type ProjectApplyResponse, projectsFrom } from "@/lib/projects";
import { useAppStore } from "@/stores/appStore";
import type { APIEnvelope } from "@/types/kubernetes";

const NONE: string[] = [];

/** The cache entries of namespaces asked for by name. */
const NAMED_KEY = "project-namespace";

/** What the namespace list said last: listed, refused (403), or failed otherwise; undefined while it is on its way. */
type ListOutcome = "listed" | "refused" | "failed";

interface ListAnswer<D> {
  data: D | undefined;
  error: Error | null;
  /** When the data last came. */
  updatedAt: number;
}

const NO_ANSWER = { data: undefined, error: null, updatedAt: 0 };

/**
 * Whose namespaces the list holds: the cluster, undefined until the server
 * has confirmed it, and who KubeGlass acts as.
 */
interface Scope {
  cluster: string | undefined;
  actAs: string;
}

const sameScope = (a: Scope, b: Scope) => a.cluster === b.cluster && a.actAs === b.actAs;

/**
 * Whether the scope went to another cluster or identity. The server
 * confirming the cluster isn't that: until then requests name no cluster
 * and go to the session's (lib/cluster-marks: tabContext), which the
 * confirmation names, so what was read meanwhile is that cluster's. A page
 * opened at its address reads the list before then, and nothing asks it
 * again: the demo's list never answers anew.
 */
const movedOn = (from: Scope, to: Scope) => from.actAs !== to.actAs || (from.cluster !== undefined && from.cluster !== to.cluster);
const sameAnswer = <D,>(a: ListAnswer<D>, b: ListAnswer<D>) => a.data === b.data && a.error === b.error && a.updatedAt === b.updatedAt;

/**
 * The list's answer in this scope (the cluster and who KubeGlass acts as).
 * When the scope changes the list still holds the last scope's answer
 * until the app resets it, so until it answers anew (other data, another
 * error, or data again) it is no answer, and nothing of the last scope is
 * shown, not for one render.
 */
function useAnswerInScope<D, L extends ListAnswer<D>>(list: L, scope: Scope): L | typeof NO_ANSWER {
  const [held, setHeld] = useState<{ scope: Scope; stale?: ListAnswer<D> }>({ scope });
  if (!sameScope(held.scope, scope)) {
    if (!movedOn(held.scope, scope)) {
      // Only confirmed: what was held back still is, and what was read stands.
      setHeld({ scope, stale: held.stale });
      return held.stale && sameAnswer(held.stale, list) ? NO_ANSWER : list;
    }
    setHeld({ scope, stale: { data: list.data, error: list.error, updatedAt: list.updatedAt } });
    return NO_ANSWER;
  }
  if (held.stale && sameAnswer(held.stale, list)) return NO_ANSWER;
  if (held.stale) setHeld({ scope });
  return list;
}

/**
 * The list's last outcome in this scope, kept while it is asked again
 * (TanStack puts a query that never had data back to pending, with no
 * error): undefined only until the first answer in this scope. A refusal
 * stays one through a failure (a 5xx, a timeout) until a list comes: the
 * namespaces read one at a time say what failed.
 */
function useSettledOutcome(outcome: ListOutcome | undefined, scope: Scope): ListOutcome | undefined {
  const [last, setLast] = useState<{ scope: Scope; outcome: ListOutcome | undefined }>({ scope, outcome });
  if (movedOn(last.scope, scope)) {
    setLast({ scope, outcome: undefined });
    return undefined;
  }
  const next = outcome === undefined || (outcome === "failed" && last.outcome === "refused") ? last.outcome : outcome;
  if (next !== last.outcome || !sameScope(last.scope, scope)) setLast({ scope, outcome: next });
  return next;
}

/** The error of the list's last failure in this scope, kept while it is asked again. */
function useLastError(error: Error | null, scope: Scope): Error | null {
  const [last, setLast] = useState<{ scope: Scope; error: Error | null }>({ scope, error });
  if (movedOn(last.scope, scope)) {
    setLast({ scope, error: null });
    return null;
  }
  if ((error && error !== last.error) || !sameScope(last.scope, scope)) setLast({ scope, error: error ?? last.error });
  return error ?? last.error;
}

/**
 * The namespaces asked for one at a time, each kept current at the user's
 * refresh speed. Every answer is kept while it is asked again, a refusal
 * or a namespace that is gone too, so none is on its way again each poll.
 */
function useNamedNamespaces(names: readonly string[]): NamedNamespaces<KubeObject> & { updatedAt: number; refetch: () => void } {
  const poll = usePollInterval(30_000);
  const key = names.join("\n");
  const combine = useCallback((results: UseQueryResult<NamespaceRead<KubeObject>>[]) => {
    const list = key ? key.split("\n") : [];
    const merged = mergeNamedNamespaces(list, results);
    return {
      ...merged,
      updatedAt: Math.max(0, ...results.map((r) => r.dataUpdatedAt)),
      // Every one is asked again: the user may have been let in, a namespace made.
      refetch: () => results.forEach((r) => void r.refetch()),
    };
  }, [key]);
  return useQueries({
    queries: names.map((name) => ({
      queryKey: [NAMED_KEY, name],
      queryFn: async ({ signal, client, queryKey }): Promise<NamespaceRead<KubeObject>> => {
        try {
          const res = await apiClient.get<APIEnvelope<KubeObject>>(`/api/v1/namespaces/${P(name)}`, { signal });
          return res?.data ? { namespace: slimKubeObject(res.data) } : { status: 404 };
        } catch (err) {
          if (err instanceof ApiError && (err.status === 403 || err.status === 404)) return { status: err.status };
          // Canceled, or answered before: the query keeps that answer, as a namespace read stays read while the cluster doesn't answer.
          if (signal.aborted || client.getQueryData(queryKey) !== undefined) throw err;
          return { error: err instanceof Error ? err : new Error(String(err)) };
        }
      },
      refetchInterval: poll,
      staleTime: 15_000,
      retry: kubeRetry,
    })),
    combine,
  });
}

/**
 * Where the projects come from when the user may not list namespaces: the
 * namespaces under Settings › Clusters › Allowed namespaces, read one at a
 * time. named is empty when none are named there, so no project can be
 * found. A project may have more namespaces than these.
 */
export interface ProjectsScope {
  /** The cluster's allowed namespaces. */
  named: string[];
  /** Those read, whose projects are shown. */
  read: string[];
  /** Those the user may not read, so their projects aren't known. */
  refused: string[];
  /** Those the cluster doesn't have. */
  missing: string[];
  /** Those that couldn't be read for another reason. */
  failed: string[];
}

/**
 * Every namespace, with its labels, and the projects they make; with
 * scope, those of the allowed namespaces the user may read. isLoading
 * holds until every one of those was read or failed.
 */
const KEEP_REFUSAL = { keepRefusal: true } as const;

export function useProjects() {
  const registry = useKindRegistry();
  const kind = useMemo(() => registry.resolve("namespaces"), [registry]);
  const allowed = useAllowedNamespaces();
  // Every Projects page lists the namespaces: a refusal is asked once per cluster and identity.
  const objects = useObjects(kind, KEEP_REFUSAL);
  const cluster = useAppStore((s) => (s.contextConfirmed ? s.currentContext : undefined));
  const actAs = useAppStore((s) => (s.impersonation ? `${s.impersonation.user}\n${s.impersonation.groups.join(",")}` : ""));
  const listScope = useMemo<Scope>(() => ({ cluster, actAs }), [cluster, actAs]);
  const list = useAnswerInScope(objects, listScope);
  // A list asking again after it failed is pending with no error: it is still what it was, refused or failed.
  const outcome: ListOutcome | undefined = list.error instanceof ApiError && list.error.status === 403 ? "refused" : list.error ? "failed" : list.data ? "listed" : undefined;
  const settled = useSettledOutcome(outcome, listScope);
  const lastError = useLastError(list.error, listScope);
  // Only a refusal: a list that failed otherwise is an error, as before.
  const refused = settled === "refused";
  const named = useNamedNamespaces(refused ? allowed : NONE);
  const listed = useMemo(() => list.data?.rows.map((r) => r.obj) ?? [], [list.data]);
  const namespaces = refused ? named.read : listed;
  const projects = useMemo(() => projectsFrom(namespaces), [namespaces]);
  const scope = useMemo<ProjectsScope | undefined>(() => (refused ? {
    named: allowed,
    read: named.read.map((ns) => ns.metadata.name),
    refused: named.refused,
    missing: named.missing,
    failed: named.failed,
  } : undefined), [refused, allowed, named.read, named.refused, named.missing, named.failed]);
  if (!refused) {
    const error = settled === "failed" ? lastError : null;
    return { projects, namespaces, scope, isLoading: settled === undefined && (objects.isLoading || list !== objects), error, updatedAt: objects.updatedAt, refetch: objects.refetch };
  }
  // Every one failed (not refused, nor gone): nothing to show but the error.
  const error = allowed.length > 0 && named.failed.length === allowed.length ? named.error : null;
  return { projects, namespaces, scope, isLoading: named.loading.length > 0, error, updatedAt: named.updatedAt, refetch: named.refetch };
}

/** One project by name; undefined until the namespaces are in, or when none carry it. */
export function useProject(name: string): ReturnType<typeof useProjects> & { project?: Project } {
  const all = useProjects();
  const project = useMemo(() => all.projects.find((p) => p.name === name), [all.projects, name]);
  return { ...all, project };
}

/** POST /api/v1/projects/apply; a dry run only checks. */
export function useApplyProject() {
  const queryClient = useQueryClient();
  return useMutation({
    // Its callers say what failed while they're on screen (lib/mutation-errors).
    meta: { handlesOwnErrors: "while-shown" },
    mutationFn: async ({ plan, dryRun }: { plan: ProjectApplyRequest; dryRun: boolean }) => {
      try {
        return (await apiClient.post<APIEnvelope<ProjectApplyResponse>>(`/api/v1/projects/apply${dryRun ? "?dryRun=true" : ""}`, plan))?.data;
      } catch (err) {
        // 422: every namespace failed, and the body says why for each.
        const body = err instanceof ApiError && err.status === 422 ? (err.body as { data?: ProjectApplyResponse }).data : undefined;
        if (body?.results) return body;
        throw err;
      }
    },
    onSuccess: (_data, { dryRun }) => {
      if (dryRun) return;
      void queryClient.invalidateQueries({ queryKey: ["objects", "", "namespaces"] });
      void queryClient.invalidateQueries({ queryKey: [NAMED_KEY] });
    },
  });
}
