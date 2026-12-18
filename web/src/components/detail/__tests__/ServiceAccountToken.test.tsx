// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A ServiceAccount's token Secret said nothing used it, though a kubeconfig
 * or a CI job outside the cluster may sign in with it, and the
 * ServiceAccount counted only its legacy secrets list, which Kubernetes
 * stopped filling in 1.24, and named no binding.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Row } from "@/kinds/types";

vi.mock("@/hooks/kube-query", async (orig) => ({
  ...(await orig<object>()),
  usePods: () => ({ data: [], isLoading: false, isError: false }),
  useIngresses: () => ({ data: [], isError: false }),
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get: () => Promise.resolve({ data: [] }) } }));

// A list is its resource, or resource@namespace for one namespace's; failed and loading name those.
const lists = vi.hoisted((): { rows: Record<string, Row[]>; failed: Set<string>; loading: Set<string>; asked: string[] } => ({ rows: {}, failed: new Set(), loading: new Set(), asked: [] }));
vi.mock("@/kinds/useObjects", async (orig) => ({
  ...(await orig<object>()),
  useObjects: (kind: { resource: string } | undefined, scope: { namespace?: string } = {}) => {
    if (!kind) return { data: undefined, error: null, isLoading: false };
    const list = scope.namespace ? `${kind.resource}@${scope.namespace}` : kind.resource;
    lists.asked.push(list);
    const rows = (lists.rows[kind.resource] ?? []).filter((r) => !scope.namespace || (r.obj as { metadata: { namespace?: string } }).metadata.namespace === scope.namespace);
    if (lists.loading.has(list)) return { data: undefined, error: null, isLoading: true };
    if (lists.failed.has(list)) return { data: undefined, error: new Error("forbidden"), isLoading: false };
    return { data: { rows }, error: null, isLoading: false };
  },
}));

import { ServiceAccountOverview } from "../ServiceAccountOverview";
import { UsedByCard } from "../UsedByCard";

const tokenSecret = {
  apiVersion: "v1", kind: "Secret", type: "kubernetes.io/service-account-token",
  metadata: {
    name: "viewer-token", namespace: "ci", uid: "s1",
    annotations: { "kubernetes.io/service-account.name": "viewer", "kubernetes.io/service-account.uid": "sa1" },
    labels: { "kubernetes.io/legacy-token-last-used": "2026-10-12" },
  },
};
const sa = { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "viewer", namespace: "ci", uid: "sa1" } };
const row = (obj: unknown): Row => ({ obj: obj as Row["obj"] });

function wrap(children: ReactNode) {
  return render(<QueryClientProvider client={new QueryClient()}><MemoryRouter>{children}</MemoryRouter></QueryClientProvider>);
}

describe("A ServiceAccount's token Secret", () => {
  it("says it is the token of its ServiceAccount, when it was last used and that deleting it revokes it", async () => {
    wrap(<UsedByCard kind="secret" namespace="ci" name="viewer-token" resourceData={tokenSecret} />);
    expect(await screen.findByText(/Token of ServiceAccount/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "viewer" })).toHaveAttribute("href", "/resources/serviceaccounts/ci/viewer");
    expect(screen.getByText("Last used 2026-10-12")).toBeInTheDocument();
    expect(screen.getByText(/Deleting it revokes the token/)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing in ci uses it/)).toBeNull();
  });

  // "Read pods, Deployments … in ci." read as an order to the user.
  it("says what it looked through, as a statement", async () => {
    wrap(<UsedByCard kind="secret" namespace="ci" name="viewer-token" resourceData={tokenSecret} />);
    expect(await screen.findByText(/^Checked pods, .* and Ingresses in ci\.$/)).toBeInTheDocument();
  });

  it("says since when an unused token is invalid", async () => {
    const stale = { ...tokenSecret, metadata: { ...tokenSecret.metadata, labels: { "kubernetes.io/legacy-token-invalid-since": "2026-09-01" } } };
    wrap(<UsedByCard kind="secret" namespace="ci" name="viewer-token" resourceData={stale} />);
    expect(await screen.findByText("Invalid since 2026-09-01, for not being used")).toBeInTheDocument();
  });
});

const viewerBinding = (namespace: string) => row({ apiVersion: "rbac.authorization.k8s.io/v1", kind: "RoleBinding", metadata: { name: "viewer-view", namespace }, roleRef: { kind: "ClusterRole", name: "view" }, subjects: [{ kind: "ServiceAccount", name: "viewer", namespace: "ci" }] });

describe("ServiceAccountOverview", () => {
  beforeEach(() => {
    lists.rows = {};
    lists.failed = new Set();
    lists.loading = new Set();
    lists.asked = [];
  });

  it("lists its token Secrets and the bindings that name it", () => {
    lists.rows = {
      secrets: [row(tokenSecret), row({ ...tokenSecret, metadata: { ...tokenSecret.metadata, name: "other-token", annotations: { "kubernetes.io/service-account.name": "builder" } } })],
      rolebindings: [row({ apiVersion: "rbac.authorization.k8s.io/v1", kind: "RoleBinding", metadata: { name: "viewer-view", namespace: "ci" }, roleRef: { kind: "ClusterRole", name: "view" }, subjects: [{ kind: "ServiceAccount", name: "viewer" }] })],
      clusterrolebindings: [
        row({ apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRoleBinding", metadata: { name: "viewer-nodes" }, roleRef: { kind: "ClusterRole", name: "node-reader" }, subjects: [{ kind: "ServiceAccount", name: "viewer", namespace: "ci" }] }),
        row({ apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRoleBinding", metadata: { name: "someone-else" }, roleRef: { kind: "ClusterRole", name: "admin" }, subjects: [{ kind: "ServiceAccount", name: "viewer", namespace: "other" }] }),
      ],
    };
    wrap(<ServiceAccountOverview data={sa as never} namespace="ci" />);
    const tokens = screen.getByRole("list", { name: "Token Secrets" });
    expect(within(tokens).getByRole("link", { name: "viewer-token" })).toBeInTheDocument();
    expect(within(tokens).queryByText("other-token")).toBeNull();
    const bindings = screen.getByRole("list", { name: "Bindings" });
    expect(within(bindings).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "ClusterRole/view through RoleBinding ci/viewer-view",
      "ClusterRole/node-reader through ClusterRoleBinding viewer-nodes",
    ]);
  });

  it("says which lists it couldn't read", () => {
    lists.failed = new Set(["secrets@ci", "clusterrolebindings"]);
    wrap(<ServiceAccountOverview data={sa as never} namespace="ci" />);
    expect(screen.getByText("KubeGlass couldn't read the Secrets in ci.")).toBeInTheDocument();
    expect(screen.getByText("KubeGlass couldn't read the ClusterRoleBindings.")).toBeInTheDocument();
    expect(screen.queryByText(/couldn't read the RoleBindings/)).toBeNull();
  });

  it("says the lists are loading, not that it has no token or binding", () => {
    lists.loading = new Set(["secrets@ci", "rolebindings", "clusterrolebindings"]);
    wrap(<ServiceAccountOverview data={sa as never} namespace="ci" />);
    expect(screen.getAllByText("Loading…")).toHaveLength(2);
    expect(screen.queryByText("None")).toBeNull();
    expect(screen.queryByText("No RoleBinding or ClusterRoleBinding names it.")).toBeNull();
  });

  // Someone who may read RoleBindings only in the ServiceAccount's namespace.
  it("lists the RoleBindings of its namespace when those of all namespaces can't be read, and says only the others couldn't be", () => {
    lists.rows = { rolebindings: [viewerBinding("ci"), viewerBinding("other")] };
    lists.failed = new Set(["rolebindings"]);
    wrap(<ServiceAccountOverview data={sa as never} namespace="ci" />);
    expect(lists.asked).toContain("rolebindings@ci");
    expect(within(screen.getByRole("list", { name: "Bindings" })).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "ClusterRole/view through RoleBinding ci/viewer-view",
    ]);
    expect(screen.getByText("KubeGlass couldn't read the RoleBindings in namespaces other than ci.")).toBeInTheDocument();
    expect(screen.queryByText("KubeGlass couldn't read the RoleBindings.")).toBeNull();
  });

  it("says it couldn't read the RoleBindings when those of its namespace can't be read either", () => {
    lists.failed = new Set(["rolebindings", "rolebindings@ci"]);
    wrap(<ServiceAccountOverview data={sa as never} namespace="ci" />);
    expect(screen.getByText("KubeGlass couldn't read the RoleBindings.")).toBeInTheDocument();
    expect(screen.queryByText("No RoleBinding or ClusterRoleBinding names it.")).toBeNull();
  });
});
