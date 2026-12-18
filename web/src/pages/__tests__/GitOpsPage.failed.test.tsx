// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// GitOps with its real list hooks, when an installation's lists fail: the
// server answers what it listed and names each installation it couldn't
// list in failed, or that status with failed in the body when none listed.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";
import type { GitOpsApplication, GitOpsProviderInfo } from "@/types/gitops-providers";

const { get, answers } = vi.hoisted(() => ({
  get: vi.fn(),
  // The rule misreads assertions inside vi.hoisted; this one sets the type tests assign to.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
  answers: {} as Record<string, unknown>,
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get, post: vi.fn() } }));

import GitOpsPage from "../extend/GitOpsPage";

const providers: GitOpsProviderInfo[] = [
  { kind: "argocd", instanceId: "argocd/argocd", name: "Argo CD", namespace: "argocd", healthy: true, appCount: 1 },
  { kind: "flux", instanceId: "flux/flux-system", name: "Flux CD", namespace: "flux-system", healthy: true, appCount: 0 },
];

const payments: GitOpsApplication = {
  name: "payments", namespace: "argocd", provider: "argocd", instanceId: "argocd/argocd", rawKind: "Application",
  repoURL: "https://example.com/repo.git", targetRef: "main", sourceType: "git", destNamespace: "payments",
  syncStatus: "Synced", healthStatus: "Healthy", createdAt: "2026-03-14T08:00:00Z", resourceCount: 3, syncedCount: 3, outOfSyncCount: 0,
};

const refusedFlux = { instanceId: "flux/flux-system", provider: "flux", status: 403, message: 'kustomizations.kustomize.toolkit.fluxcd.io is forbidden: User "jane" cannot list resource "kustomizations"' };
const slowArgo = { instanceId: "argocd/argocd", provider: "argocd", status: 504, message: "the Kubernetes API server didn't answer in time" };
const goneArgo = { instanceId: "argocd/argocd", provider: "argocd", status: 502, message: "the Kubernetes API server can't be reached" };

/** Every installation failed: the route's status, with failed beside the message. */
const noneListed = (status: number, failed: unknown[]) =>
  new ApiError(status, "", { error: status === 403 ? "forbidden" : "api_unavailable", message: "You may not list the applications of any GitOps installation here.", failed });

function renderPage(path = "/apps?tab=gitops") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}><GitOpsPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  for (const k of Object.keys(answers)) delete answers[k];
  answers["/api/v1/gitops/providers"] = { data: providers };
  get.mockReset().mockImplementation((path: string) => {
    const answer = answers[path];
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer ?? { data: [] });
  });
});

describe("GitOps lists with installations that failed", () => {
  it("lists what it could and names the installation it couldn't", async () => {
    answers["/api/v1/gitops/providers/apps"] = { data: [payments], total: 1, failed: [refusedFlux] };
    renderPage();
    expect(await screen.findByRole("link", { name: "payments" })).toBeInTheDocument();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Some installations' applications couldn't be listed, so they aren't here.");
    expect(alert).toHaveTextContent("Flux in flux-system: you may not list its applications.");
    expect(alert).toHaveTextContent('User "jane" cannot list resource "kustomizations"');
  });

  it("says no installation could be listed instead of that there are no applications", async () => {
    answers["/api/v1/gitops/providers/apps"] = noneListed(403, [{ ...refusedFlux, instanceId: "argocd/argocd", provider: "argocd" }, refusedFlux]);
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("No installation's applications could be listed.");
    expect(alert).toHaveTextContent("Argo CD in argocd: you may not list its applications.");
    expect(alert).toHaveTextContent("Flux in flux-system: you may not list its applications.");
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.queryByText("No GitOps applications found.")).not.toBeInTheDocument();
    expect(screen.queryByText(/0 applications/)).not.toBeInTheDocument();
  });

  it("tells a timeout from an API server it can't reach", async () => {
    answers["/api/v1/gitops/providers/apps"] = noneListed(504, [slowArgo]);
    const { unmount } = renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent("Argo CD in argocd: the Kubernetes API server didn't answer in time.");
    unmount();

    answers["/api/v1/gitops/providers/apps"] = noneListed(502, [goneArgo]);
    renderPage();
    expect(await screen.findByRole("alert")).toHaveTextContent("Argo CD in argocd: the Kubernetes API server can't be reached.");
  });

  it("shows a failed request as an error with Try again, not as no applications", async () => {
    answers["/api/v1/gitops/providers/apps"] = new ApiError(503, "Service Unavailable", { error: "timeout", message: "The request took too long" });
    renderPage();
    expect(await screen.findByRole("button", { name: /Try again|Retry/ })).toBeInTheDocument();
    expect(screen.queryByText("No GitOps applications found.")).not.toBeInTheDocument();
  });

  it("names the installations whose sources and clusters it couldn't list", async () => {
    answers["/api/v1/gitops/providers/sources"] = { data: [], failed: [refusedFlux] };
    const { unmount } = renderPage("/apps?tab=gitops&view=sources");
    expect(await screen.findByRole("alert")).toHaveTextContent("Flux in flux-system: you may not list its sources.");
    expect(screen.queryByText("No sources configured.")).not.toBeInTheDocument();
    unmount();

    answers["/api/v1/gitops/providers/clusters"] = noneListed(403, [refusedFlux]);
    renderPage("/apps?tab=gitops&view=clusters");
    expect(await screen.findByRole("alert")).toHaveTextContent("Flux in flux-system: you may not list its applications.");
    expect(screen.queryByText(/No managed clusters/)).not.toBeInTheDocument();
  });

  it("shows the controllers in Topology beside the installations it couldn't list", async () => {
    answers["/api/v1/gitops/providers/topology"] = {
      data: [
        { id: "argocd/argocd", kind: "controller", label: "Argo CD", provider: "argocd" },
        { id: "flux/flux-system", kind: "controller", label: "Flux", provider: "flux" },
      ],
      failed: [{ ...refusedFlux, instanceId: "argocd/argocd", provider: "argocd" }, refusedFlux],
    };
    renderPage("/apps?tab=gitops&view=topology");
    expect(await screen.findByText("Argo CD")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Argo CD in argocd: you may not list its applications.");
  });

  // Flux listed its Kustomizations and was refused its HelmReleases: it listed some.
  it("doesn't say no installation could be listed when one listed some of its kinds", async () => {
    answers["/api/v1/gitops/providers/topology"] = {
      data: [
        { id: "argocd/argocd", kind: "controller", label: "Argo CD", provider: "argocd" },
        { id: "flux/flux-system", kind: "controller", label: "Flux", provider: "flux" },
        { id: "flux/flux-system/apps", kind: "app", label: "apps", provider: "flux", parentId: "flux/flux-system" },
      ],
      failed: [
        { ...refusedFlux, instanceId: "argocd/argocd", provider: "argocd" },
        { ...refusedFlux, message: 'helmreleases.helm.toolkit.fluxcd.io is forbidden', partial: true },
      ],
    };
    renderPage("/apps?tab=gitops&view=topology");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Some installations' applications couldn't be listed, so they aren't under their controller.");
    expect(alert).toHaveTextContent("Flux in flux-system: you may not list some of its applications.");
    expect(alert).toHaveTextContent("Argo CD in argocd: you may not list its applications.");
  });

  it("shows a failed Topology request as an error, not as Argo CD missing", async () => {
    answers["/api/v1/gitops/providers/topology"] = new ApiError(502, "Bad Gateway", { error: "api_unavailable", message: "The Kubernetes API server can't be reached" });
    renderPage("/apps?tab=gitops&view=topology");
    expect(await screen.findByRole("button", { name: /Try again|Retry/ })).toBeInTheDocument();
    expect(screen.queryByText(/Install Argo CD or Flux/)).not.toBeInTheDocument();
  });
});
