// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** RBAC-aware permission checking hook with batch API calls and per-action helpers. */

import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useCallback } from "react";

import { retryUpTo } from "@/hooks/kube-query/polling";
import { t } from "@/i18n";
import { apiClient, isDemoMode } from "@/lib/api";
import { clusterMarksOf, marksFor, useClusterMarks, withReadOnly } from "@/lib/cluster-marks";
import { useAppStore } from "@/stores/appStore";
import type {
  APIEnvelope,
  KubeAction,
  PermissionCheck,
  PermissionResult,
  WhoAmIResponse,
} from "@/types";
import { KUBE_ACTION_MAP, kubeActionLabel, resolveAction } from "@/types/permissions";

import { askCanI } from "./can-i";

interface PermissionContext {
  /** Target namespace for the permission check. */
  namespace?: string;
  /** Specific resource name to check against. */
  name?: string;
  /** The cluster to check on, when it isn't the one the app shows (a dock tab's own). */
  cluster?: string;
}

interface UsePermissionsReturn {
  /** Check if a specific action is allowed. Returns true when loading (optimistic). */
  can: (action: KubeAction) => boolean;
  /** Check if ALL specified actions are allowed. */
  canAll: (...actions: KubeAction[]) => boolean;
  /** Check if ANY of the specified actions are allowed. */
  canAny: (...actions: KubeAction[]) => boolean;
  /** Get the tooltip text for a denied action (remediation hint). Returns undefined if allowed. */
  tooltip: (action: KubeAction) => string | undefined;
  /** Get the full permission result for an action. */
  result: (action: KubeAction) => PermissionResult | undefined;
  /** Whether the permission check is still loading. */
  loading: boolean;
  /** Whether the permission check encountered an error. */
  error: boolean;
  /** The raw results map for advanced use cases. */
  results: Map<string, PermissionResult>;
}

function buildCacheKey(
  actions: readonly KubeAction[],
  ctx: PermissionContext,
): string[] {
  // A sorted copy: the caller pairs its own order with its checks.
  return ["authz", "can-i", ...[...actions].sort(), ctx.namespace ?? "_", ctx.name ?? "_", ...(ctx.cluster ? [`cluster:${ctx.cluster}`] : [])];
}

function actionToCheck(action: KubeAction, ctx: PermissionContext): PermissionCheck {
  const base = KUBE_ACTION_MAP[action];
  return {
    ...base,
    namespace: ctx.namespace ?? "",
    name: ctx.name,
  };
}

/** The query for actions, which usePermissions and askPermission share: one answer, cached once. */
function permissionsQuery(known: readonly KubeAction[], ctx: PermissionContext) {
  const checks = known.map((a) => actionToCheck(a, ctx));
  return {
    queryKey: buildCacheKey(known, ctx),
    // A check the server couldn't run is no answer (askCanI throws), so
    // until it gets one the actions stay as they are while loading.
    queryFn: ({ signal }: { signal: AbortSignal }) => askCanI(checks, signal, ctx.cluster),
    staleTime: 30_000,       // Match backend cache TTL
    gcTime: 5 * 60_000,      // Keep in GC for 5 min
  };
}

/** Why a refused action is refused, as PermissionGate's tooltip says it: read-only mode, or the binding that would allow it. */
function refusalReason(r: PermissionResult, markedReadOnly: boolean): string | undefined {
  if (r.readOnly) return markedReadOnly ? t("permissionGate.markedReadOnly") : t("permissionGate.readOnly");
  return r.requiredBinding || r.reason || undefined;
}

/**
 * Build a stable key for identifying a permission result in the results map.
 */
function resultKey(r: {
  verb: string;
  resource: string;
  namespace?: string;
  group?: string;
  subresource?: string;
  name?: string;
}): string {
  return [r.verb, r.resource, r.subresource ?? "", r.namespace ?? "", r.group ?? "", r.name ?? ""].join(":");
}

/**
 * React hook that checks RBAC permissions for a set of Kubernetes actions.
 *
 * Batches all checks into a single API call (POST /api/v1/authz/can-i),
 * cached with a 30s stale time matching the backend TTL. Returns `true`
 * optimistically while loading to avoid flash-of-disabled-buttons.
 * Demo mode skips the call and returns all-allowed immediately.
 * Denied permissions include human-readable tooltip text.
 *
 * @param actions - Array of KubeAction strings to check
 * @param ctx - Namespace and optional resource name for the checks
 * @returns Permission checking utilities
 */
export function usePermissions(
  actions: KubeAction[],
  ctx: PermissionContext = {},
): UsePermissionsReturn {
  const known = [...new Set(actions.map(resolveAction).filter((a) => a !== undefined))];
  const checks = known.map((a) => actionToCheck(a, ctx));

  const markedReadOnly = useClusterMarks(ctx.cluster).readOnly;
  const { data, isLoading, isError } = useQuery({
    ...permissionsQuery(known, ctx),
    refetchOnWindowFocus: false,
    retry: retryUpTo(1),
    // Disable the query if there are no actions to check
    enabled: checks.length > 0,
  });

  // Build a lookup map from the results
  const resultsMap = new Map<string, PermissionResult>();
  if (data?.results) {
    for (const r of markedReadOnly ? withReadOnly(data.results) : data.results) {
      resultsMap.set(resultKey(r), r);
    }
  }

  // Map each action to its result key for fast lookup
  const actionKeyMap = new Map<KubeAction, string>();
  for (let i = 0; i < known.length; i++) {
    const action = known[i];
    const check = checks[i];
    if (!action || !check) continue;
    actionKeyMap.set(action, resultKey(check));
  }
  const keyFor = (action: KubeAction): string | undefined => {
    const resolved = resolveAction(action);
    return resolved ? actionKeyMap.get(resolved) : undefined;
  };

  const can = (action: KubeAction): boolean => {
    const key = keyFor(action);
    // Nothing to check: the server still enforces RBAC when the action runs.
    if (!key) return true;
    // On a cluster marked read-only, before the answer is in too.
    const verb = KUBE_ACTION_MAP[resolveAction(action)!].verb;
    if (markedReadOnly && verb !== "get" && verb !== "list" && verb !== "watch") return false;
    // For destructive actions, default to false while loading (pessimistic)
    // For read/non-destructive actions, default to true to prevent flash-of-disabled-buttons
    const destructiveSuffixes = [":delete", ":drain", ":cordon", ":uncordon"];
    if (isLoading || !data) {
      return !destructiveSuffixes.some(suffix => action.endsWith(suffix));
    }
    const r = resultsMap.get(key);
    return r?.allowed ?? true;
  };

  const canAll = (...acts: KubeAction[]): boolean => acts.every((a) => can(a));
  const canAny = (...acts: KubeAction[]): boolean => acts.some((a) => can(a));

  const tooltip = (action: KubeAction): string | undefined => {
    if (isLoading || !data) return undefined;
    const key = keyFor(action);
    if (!key) return undefined;
    const r = resultsMap.get(key);
    if (!r || r.allowed) return undefined;
    const reason = refusalReason(r, markedReadOnly);
    if (r.readOnly) return reason;

    const lines = [t("permissionGate.permissionDenied", { label: kubeActionLabel(action) })];
    if (reason) lines.push("", reason);
    return lines.join("\n");
  };

  const result = (action: KubeAction): PermissionResult | undefined => {
    const key = keyFor(action);
    if (!key) return undefined;
    return resultsMap.get(key);
  };

  return {
    can,
    canAll,
    canAny,
    tooltip,
    result,
    loading: isLoading,
    error: isError,
    results: resultsMap,
  };
}

/** What askPermission answers: allowed, or refused and why. */
export interface PermissionAnswer {
  allowed: boolean;
  /** For a refusal: the words PermissionGate's tooltip has for it. */
  title?: string;
  reason?: string;
}

/** How long a key waits for a permission answer still on its way; the gate shows the button meanwhile. */
const ANSWER_WAIT_MS = 2000;

/**
 * Whether the user may do action, for a key or a menu item to follow what
 * the action's PermissionGate shows: the same query, so the same cached
 * answer, and when it is no, the same reason. It waits a little for an
 * answer that is still loading. When the server couldn't check, or takes
 * longer, the answer is yes, as the gate's is: the API server still refuses
 * what RBAC doesn't allow.
 */
export async function askPermission(queryClient: QueryClient, action: KubeAction, ctx: PermissionContext = {}): Promise<PermissionAnswer> {
  const known = resolveAction(action);
  if (!known) return { allowed: true };
  const markedReadOnly = clusterMarksOf(ctx.cluster).readOnly;
  const verb = KUBE_ACTION_MAP[known].verb;
  const refused = (r: PermissionResult): PermissionAnswer => {
    const reason = refusalReason(r, markedReadOnly);
    return r.readOnly ? { allowed: false, title: reason } : { allowed: false, title: t("permissionGate.noPermissionFor", { action: kubeActionLabel(known) }), reason };
  };
  // On a cluster marked read-only, before the answer is in too.
  if (markedReadOnly && verb !== "get" && verb !== "list" && verb !== "watch") return refused({ ...actionToCheck(known, ctx), allowed: false, readOnly: true });
  let results: PermissionResult[] | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A key waits for this answer, so no retries: no answer lets it go.
    const answer = queryClient.query({ ...permissionsQuery([known], ctx), retry: false }).then((d) => d.results);
    const late = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, ANSWER_WAIT_MS); });
    results = await Promise.race([answer, late]);
  } catch {
    return { allowed: true };
  } finally {
    clearTimeout(timer);
  }
  if (!results) return { allowed: true };
  const r = results.find((x) => resultKey(x) === resultKey(actionToCheck(known, ctx)));
  return r && !r.allowed ? refused(r) : { allowed: true };
}

/**
 * Whether KubeGlass makes no changes, opens no shells and forwards no ports
 * here: the server runs read-only (--read-only), or the user marked this
 * cluster read-only.
 */
export function useReadOnly(): boolean {
  const server = useWhoAmI().data?.readOnly === true;
  return useClusterMarks().readOnly || server;
}

/** useReadOnly for any cluster (the current one without a name), for lists that show several. */
export function useReadOnlyOf(): (cluster?: string) => boolean {
  const server = useWhoAmI().data?.readOnly === true;
  const current = useAppStore((s) => s.currentContext);
  // Tests stub the store without marks.
  const marks = useAppStore((s) => s.clusterMarks);
  return useCallback((cluster?: string) => {
    const name = cluster || current;
    return server || marksFor(name, marks?.[name]).readOnly;
  }, [server, current, marks]);
}

/**
 * Why no shell may open on the current cluster (KubeGlass or the cluster is
 * read-only, as for the Shell tab), or undefined when shells may open.
 */
export function useShellsOffReason(): string | undefined {
  const server = useWhoAmI().data?.readOnly === true;
  const marked = useClusterMarks().readOnly;
  const cluster = useAppStore((s) => s.currentContext);
  if (server) return t("terminal.msg.readOnlyServer");
  if (marked) return t("terminal.msg.readOnlyMarked", { cluster });
  return undefined;
}

/** Whether the server allows node shells. RBAC still decides who may open one. */
export function useNodeShellEnabled(): boolean {
  return useWhoAmI().data?.nodeShell === true;
}

/**
 * Hook to fetch the current user's identity information.
 *
 * @returns The current user's identity, groups, and auth mode.
 */
export function useWhoAmI() {
  return useQuery({
    queryKey: ["authz", "whoami"],
    queryFn: async () => {
      if (isDemoMode()) {
        return {
          user: "demo-user",
          groups: ["system:authenticated"],
          authMode: "demo",
          // The admin's pages (the Audit log, Drift) show what the demo holds, as the Helm catalog does.
          isAdmin: true,
          nodeShell: true,
          // Sample data has no pods to forward to.
          portForward: false,
        };
      }
      const resp = await apiClient.get<APIEnvelope<WhoAmIResponse>>(
        "/api/v1/authz/whoami",
      );
      return resp?.data ?? { user: "", groups: [], authMode: "" };
    },
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    retry: retryUpTo(1),
    // Served by KubeGlass itself, not the cluster, so it loads while the
    // cluster is unreachable (when the onlineManager pauses everything else).
    networkMode: "always",
  });
}

