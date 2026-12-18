// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// A failed revert, sync, project apply or silence showed two toasts: the
// app-wide "Something went wrong" and the caller's own message.
import { QueryClient, QueryClientProvider, useMutation, type UseMutationResult } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as ApiModule from "@/lib/api";

const { apiError, server } = vi.hoisted(() => ({ apiError: vi.fn(), server: { hold: false, answers: [] as (() => void)[] } }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { apiError, error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/api", async (orig) => {
  const api = await orig<typeof ApiModule>();
  // A conflict: no retry would change it. Held, it comes when the test says.
  const conflict = () => new api.ApiError(409, "Conflict", { error: "conflict", message: "changed since" });
  const refuse = () => (server.hold ? new Promise((_, reject) => server.answers.push(() => reject(conflict()))) : Promise.reject(conflict()));
  return { ...api, apiClient: { get: refuse, post: refuse, put: refuse, patch: refuse, delete: refuse } };
});

import { useApplyProject } from "@/hooks/cluster/useProjects";
import { useCreateSilence } from "@/hooks/observability/useAlertmanager";
import { useTriggerHealthScan } from "@/hooks/observability/useHealthScan";
import { usePromQueryMutation } from "@/hooks/observability/usePromQuery";
import { useCrossClusterCompare, useCrossClusterDiff, useCrossClusterRBACDiff, useDriftReport } from "@/hooks/operations/useCrossCluster";
import { useCreateDriftPolicy } from "@/hooks/operations/useDrift";
import { useGitOpsRefresh, useGitOpsRefreshApp, useGitOpsRollback, useGitOpsSync, useGitOpsTerminateSync } from "@/hooks/operations/useGitOpsProviders";
import { useAddHelmRepo } from "@/hooks/operations/useHelmCatalog";
import { useUpdateHelmRepos } from "@/hooks/operations/useHelmCharts";
import { useRevertChange } from "@/hooks/operations/useRevertChange";
import { useAbortRollout, usePromoteRollout, useRestartRollout, useRetryRollout } from "@/hooks/operations/useRolloutActions";
import { useCreateBinding, useCreateRole } from "@/hooks/security/useRBAC";
import { useSetClusterPrometheus } from "@/hooks/settings/useClusterServerSettings";
import { useSaveExtensions } from "@/hooks/useExtensions";
import { appMutationCache } from "@/lib/mutation-errors";

type AnyMutation = () => UseMutationResult<unknown, Error, never>;
const app = { namespace: "argocd", name: "shop" };

// Each one's callers say what failed: a toast of their own, or a message by the
// form. Last, whether the app-wide toast stays off once they have gone: they
// still say it (mutateAsync with a catch), or it only reads (a GitOps
// providers refresh, a Clusters › Compare, a PromQL query, a security-only
// scan), and its failure needs no word after its page is gone. A message by
// the form, or mutate's onError, goes with its page.
const reportedByCallers: [string, AnyMutation, unknown, boolean][] = [
  ["useRevertChange", useRevertChange as AnyMutation, { kind: "ConfigMap", namespace: "shop", name: "web", id: 1 }, false],
  ["useGitOpsRefresh", useGitOpsRefresh as AnyMutation, undefined, true],
  ["useGitOpsSync", useGitOpsSync as AnyMutation, app, true],
  ["useGitOpsRefreshApp", useGitOpsRefreshApp as AnyMutation, app, true],
  ["useGitOpsTerminateSync", useGitOpsTerminateSync as AnyMutation, app, true],
  ["useGitOpsRollback", useGitOpsRollback as AnyMutation, { ...app, revision: 2 }, true],
  ["useApplyProject", useApplyProject as AnyMutation, { plan: {}, dryRun: true }, false],
  ["useCreateSilence", useCreateSilence as AnyMutation, { matchers: [] }, false],
  ["useAddHelmRepo", useAddHelmRepo as AnyMutation, { name: "bitnami", url: "https://charts.bitnami.com/bitnami" }, false],
  ["useUpdateHelmRepos", useUpdateHelmRepos as AnyMutation, undefined, false],
  ["useCrossClusterCompare", useCrossClusterCompare as AnyMutation, { contexts: ["a", "b"], group: "apps", version: "v1", resource: "deployments" }, true],
  ["useDriftReport", useDriftReport as AnyMutation, { referenceContext: "a", targetContexts: ["b"], namespace: "shop" }, true],
  ["useCrossClusterRBACDiff", useCrossClusterRBACDiff as AnyMutation, { sourceContext: "a", targetContext: "b", subjectKind: "User", subjectName: "jane" }, true],
  ["useSaveExtensions", useSaveExtensions as AnyMutation, { content: "", baseHash: "" }, true],
  ["useSetClusterPrometheus", useSetClusterPrometheus as AnyMutation, { cluster: "prod", url: "http://prometheus:9090" }, false],
  // The drift dialog shows why under its form; the Rollouts menu's toasts come from mutate's onError.
  ["useCreateDriftPolicy", useCreateDriftPolicy as AnyMutation, { name: "prod-vs-staging", referenceContext: "prod", targetContexts: ["staging"] }, false],
  ["usePromoteRollout", usePromoteRollout as AnyMutation, { namespace: "shop", name: "web" }, false],
  ["useAbortRollout", useAbortRollout as AnyMutation, { namespace: "shop", name: "web" }, false],
  ["useRetryRollout", useRetryRollout as AnyMutation, { namespace: "shop", name: "web" }, false],
  ["useRestartRollout", useRestartRollout as AnyMutation, { namespace: "shop", name: "web" }, false],
  // Security › Access toasts from mutate's onError. Monitoring › Query, Security › Checks'
  // security-only scan and Clusters › Compare's object say it on the page, and only read.
  ["useCreateRole", useCreateRole as AnyMutation, { name: "reader", namespace: "shop", clusterScoped: false, rules: [] }, false],
  ["useCreateBinding", useCreateBinding as AnyMutation, { name: "read", namespace: "shop", clusterScoped: false, roleRef: { kind: "Role", name: "reader" }, subjects: [] }, false],
  ["usePromQueryMutation", usePromQueryMutation as AnyMutation, { query: "up", type: "instant" }, true],
  ["useTriggerHealthScan", useTriggerHealthScan as AnyMutation, { namespaces: ["shop"], categories: ["security"] }, true],
  ["useCrossClusterDiff", useCrossClusterDiff as AnyMutation, { sourceContext: "a", targetContext: "b", group: "apps", version: "v1", resource: "deployments", namespace: "shop", name: "web" }, true],
];

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ mutationCache: appMutationCache(), defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

async function fail(hook: AnyMutation, variables: unknown) {
  const { result } = renderHook(hook, { wrapper });
  await act(async () => {
    await result.current.mutateAsync(variables as never).catch(() => undefined);
  });
}

describe("failed mutations", () => {
  beforeEach(() => {
    apiError.mockReset();
    server.hold = false;
    server.answers = [];
  });

  it.each(reportedByCallers)("%s leaves the message to its callers", async (_name, hook, variables) => {
    await fail(hook, variables);
    expect(apiError).not.toHaveBeenCalled();
  });

  // The app-wide toast was all that said a revert failed after its page was left.
  it.each(reportedByCallers)("%s says what failed once its caller has gone", async (_name, hook, variables, quietOnceGone) => {
    server.hold = true;
    const { result, unmount } = renderHook(hook, { wrapper });
    act(() => result.current.mutate(variables as never));
    await act(async () => { await Promise.resolve(); });
    expect(server.answers.length).toBeGreaterThan(0);
    unmount();
    await act(async () => {
      for (const answer of server.answers) answer();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(apiError).toHaveBeenCalledTimes(quietOnceGone ? 0 : 1);
  });

  // ProjectDialog's plan of two requests, closed with Esc during the first:
  // the second mutateAsync came from an observer nothing listened to any more.
  it("says what failed when a caller that has gone starts one", async () => {
    server.hold = true;
    const { result, unmount } = renderHook(() => useApplyProject(), { wrapper });
    const apply = result.current;
    unmount();
    const done = apply.mutateAsync({ plan: {}, dryRun: true } as never).catch(() => undefined);
    await act(async () => {
      await Promise.resolve();
      for (const answer of server.answers) answer();
      await done;
    });
    expect(apiError).toHaveBeenCalledTimes(1);
  });

  it("leaves it to a caller that resets the mutation no more (a panel's Cancel)", async () => {
    server.hold = true;
    const { result } = renderHook(() => useRevertChange(), { wrapper });
    act(() => result.current.mutate({ kind: "ConfigMap", namespace: "shop", name: "web", id: 1 } as never));
    await act(async () => { await Promise.resolve(); });
    act(() => result.current.reset());
    await act(async () => {
      for (const answer of server.answers) answer();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(apiError).toHaveBeenCalledTimes(1);
  });

  // The Rollouts actions, the drift policies, Settings and others have no message of their own.
  it("say so in a toast where the caller doesn't", async () => {
    await fail(() => useMutation({ mutationFn: () => Promise.reject(new Error("down")) }) as never, undefined);
    expect(apiError).toHaveBeenCalledTimes(1);
    expect(apiError.mock.calls[0]![0]).toBe("Something went wrong");
  });
});
