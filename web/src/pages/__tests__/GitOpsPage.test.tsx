// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { GitOpsApplication, GitOpsProviderInfo } from "@/types/gitops-providers";

const syncMutateAsync = vi.fn();
const refreshMutateAsync = vi.fn();
const terminateMutateAsync = vi.fn();
const rollbackMutateAsync = vi.fn();
const page: { providers: GitOpsProviderInfo[]; apps: GitOpsApplication[] } = { providers: [], apps: [] };
const none = { data: [], isLoading: false };
const noneListed = { data: { items: [], failed: [] }, isLoading: false };

vi.mock("@/hooks/operations/useGitOpsProviders", () => ({
  useGitOpsProviders: () => ({ data: page.providers, isLoading: false, isError: false }),
  useGitOpsApplications: () => ({ data: { items: page.apps, failed: [] }, isLoading: false }),
  useGitOpsRefresh: () => ({ mutate: vi.fn(), isPending: false }),
  useGitOpsAppTree: () => none,
  useGitOpsAppEvents: () => none,
  useGitOpsManagedClusters: () => noneListed,
  useGitOpsSources: () => noneListed,
  useGitOpsTopology: () => noneListed,
  failedIn: () => [],
  useGitOpsSync: () => ({ mutateAsync: syncMutateAsync, isPending: false }),
  useGitOpsRefreshApp: () => ({ mutateAsync: refreshMutateAsync, isPending: false }),
  useGitOpsTerminateSync: () => ({ mutateAsync: terminateMutateAsync, isPending: false }),
  useGitOpsRollback: () => ({ mutateAsync: rollbackMutateAsync, isPending: false }),
  useGitOpsSyncHistory: () => ({
    data: [
      { id: 12, revision: "abcdef123456", deployedAt: "2026-03-14T10:00:00Z" },
      { id: 11, revision: "fedcba654321", deployedAt: "2026-03-14T09:00:00Z" },
    ],
  }),
}));

vi.mock("@/components/notifications/Toast", () => ({
  kubeToast: {
    success: vi.fn(),
    apiError: vi.fn(),
  },
}));

import { ConfirmProvider } from "@/components/dialogs/ConfirmDialog";

import GitOpsPage, { AppOverview, GitOpsAppActions, GitOpsEmptyState } from "../extend/GitOpsPage";

const payments: GitOpsApplication = {
  name: "payments",
  namespace: "argocd",
  provider: "argocd",
  instanceId: "argocd/argocd",
  repoURL: "https://example.com/repo.git",
  targetRef: "main",
  sourceType: "git",
  destNamespace: "payments",
  syncStatus: "OutOfSync",
  healthStatus: "Progressing",
  createdAt: "2026-03-14T08:00:00Z",
  resourceCount: 12,
  syncedCount: 10,
  outOfSyncCount: 2,
  rawKind: "Application",
  lastSyncedAt: "2026-03-14T10:00:00Z",
};

function renderActions(app: GitOpsApplication) {
  return render(
    <>
      <GitOpsAppActions app={app} />
      <ConfirmProvider />
    </>,
  );
}

beforeEach(() => {
  syncMutateAsync.mockReset().mockResolvedValue({ message: "syncing" });
  refreshMutateAsync.mockReset().mockResolvedValue(undefined);
  terminateMutateAsync.mockReset().mockResolvedValue(undefined);
  rollbackMutateAsync.mockReset().mockResolvedValue({ message: "rollback" });
});

describe("GitOpsEmptyState", () => {
  it("renders shared empty-state guidance and install links", () => {
    render(<GitOpsEmptyState />);

    expect(screen.getByText("No Argo CD or Flux found")).toBeTruthy();
    expect(screen.getByText(/install argo cd or flux and kubeglass finds it/i)).toBeTruthy();
    expect(screen.getByRole("link", { name: /Install Argo CD/i })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Install Flux/i })).toBeTruthy();
  });
});

describe("GitOpsAppActions", () => {
  it("syncs, refreshes and stops a running Argo CD sync", async () => {
    renderActions({ ...payments, operationPhase: "Running" });

    fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop sync" }));

    await waitFor(() => {
      expect(syncMutateAsync).toHaveBeenCalled();
      expect(refreshMutateAsync).toHaveBeenCalled();
      expect(terminateMutateAsync).toHaveBeenCalled();
    });
  });

  it("offers Stop sync only while an Argo CD operation runs", () => {
    renderActions({ ...payments, operationPhase: "Succeeded" });
    expect(screen.queryByRole("button", { name: "Stop sync" })).toBeNull();
  });

  it("asks before rolling back, naming the revision and when it was deployed", async () => {
    renderActions(payments);

    fireEvent.click(screen.getByRole("button", { name: "Roll back" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Roll back payments?");
    expect(dialog).toHaveTextContent("Argo CD syncs payments to fedcba654321, the revision deployed on");
    expect(dialog).toHaveTextContent("Nothing is pruned");
    expect(rollbackMutateAsync).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Roll back" }));
    await waitFor(() => expect(rollbackMutateAsync).toHaveBeenCalledWith(expect.objectContaining({ name: "payments", revision: 11 })));
  });

  it("doesn't roll back when the confirmation is canceled", async () => {
    renderActions(payments);

    fireEvent.click(screen.getByRole("button", { name: "Roll back" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(rollbackMutateAsync).not.toHaveBeenCalled();
  });

  it("turns Roll back off while auto-sync is on and says why", () => {
    renderActions({ ...payments, autoSync: true });

    const rollBack = screen.getByRole("button", { name: "Roll back" });
    expect(rollBack).toBeDisabled();
    expect(rollBack).toHaveAccessibleDescription(/Roll back is off while auto-sync is on.*Turn off auto-sync in Argo CD first/);
  });

  it("sends a Flux HelmRelease's sync and refresh to the HelmRelease, not to a Kustomization of its name", async () => {
    renderActions({ ...payments, namespace: "flux-system", provider: "flux", instanceId: "flux/flux-system", rawKind: "HelmRelease" });

    fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    const target = { namespace: "flux-system", name: "payments", instance: "flux/flux-system", kind: "HelmRelease" };
    await waitFor(() => {
      expect(syncMutateAsync).toHaveBeenCalledWith(target);
      expect(refreshMutateAsync).toHaveBeenCalledWith(target);
    });
  });

  it("offers Flux neither Stop sync nor Roll back, and says how to go back", () => {
    renderActions({ ...payments, provider: "flux", instanceId: "flux/flux-system", rawKind: "Kustomization", healthStatus: "Progressing", syncStatus: "Unknown" });

    expect(screen.getByRole("button", { name: "Sync now" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop sync" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Roll back" })).toBeNull();
    expect(screen.getByText(/revert the commit in Git/)).toBeTruthy();
  });
});

describe("AppOverview", () => {
  it("lists every source of a multi-source application", () => {
    render(
      <AppOverview
        app={{
          ...payments,
          repoURL: "https://charts.example.com",
          chart: "shop",
          targetRef: "2.1.0",
          sourceType: "helm",
          revision: "2.1.0",
          sources: [
            { repoURL: "https://charts.example.com", chart: "shop", targetRef: "2.1.0", sourceType: "helm", revision: "2.1.0" },
            { repoURL: "https://github.com/org/values", path: "shop", targetRef: "main", sourceType: "git", ref: "values", revision: "4f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39" },
          ],
        }}
      />,
    );

    const sources = screen.getByText("Sources").nextElementSibling as HTMLElement;
    const items = within(sources).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("shop charts.example.com · 2.1.0");
    expect(within(items[1]!).getByRole("link", { name: /github\.com\/org\/values/ })).toHaveAttribute("href", "https://github.com/org/values");
    expect(items[1]).toHaveTextContent("github.com/org/values · shop · main · 4f2a9c1 $values");
    expect(screen.queryByText("Path")).toBeNull();
  });

  it("shows a single source, path and ref as before", () => {
    render(<AppOverview app={{ ...payments, path: "deploy/prod" }} />);
    expect(screen.getByText("Source")).toBeTruthy();
    expect(screen.getByText("deploy/prod")).toBeTruthy();
    expect(screen.queryByText("Sources")).toBeNull();
  });
});

describe("GitOpsPage", () => {
  it("opens one of a Flux Kustomization and HelmRelease that share a name", () => {
    const kustomization: GitOpsApplication = { ...payments, name: "podinfo", namespace: "flux-system", provider: "flux", instanceId: "flux/flux-system", rawKind: "Kustomization" };
    page.providers = [{ kind: "flux", instanceId: "flux/flux-system", name: "Flux CD", healthy: true, appCount: 2 }];
    page.apps = [kustomization, { ...kustomization, rawKind: "HelmRelease" }];
    render(<MemoryRouter><GitOpsPage /></MemoryRouter>);

    const toggles = screen.getAllByRole("button", { name: "Expand row" });
    expect(toggles).toHaveLength(2);
    fireEvent.click(toggles[0]!);
    expect(screen.getAllByRole("button", { name: "Sync now" })).toHaveLength(1);
  });
});
