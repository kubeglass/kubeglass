// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Row } from "@/kinds/types";
import { apiClient, ApiError } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { PermissionCheck } from "@/types";

const { state } = vi.hoisted(() => ({
  state: {
    namespaces: [] as Row[],
    problems: [] as unknown[],
    // What listing namespaces answers instead of the list.
    listError: null as Error | null,
    // GET /api/v1/namespaces/{name}, by name: its labels, or an error.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    byName: {} as Record<string, Record<string, string> | Error>,
    // Namespaces whose GET waits for release().
    held: null as Promise<void> | null,
    // Whether can-i allows each check.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    allow: (() => true) as (c: { verb: string; namespace?: string }) => boolean,
  },
}));
vi.mock("@/kinds/useObjects", async (orig) => ({
  ...(await orig<object>()),
  useObjects: (kind?: object) => (kind && state.listError
    ? { data: undefined, isLoading: false, error: state.listError, live: false, updatedAt: 0, refetch: () => {} }
    : { data: kind ? { rows: state.namespaces } : undefined, isLoading: false, error: null, live: true, updatedAt: 0, refetch: () => {} }),
}));
vi.mock("@/hooks/cluster/useProblems", async (orig) => ({
  ...(await orig<object>()),
  useProblems: () => ({ data: { data: state.problems } }),
}));

import ProjectsPage from "../ProjectsPage";

const namespace = (name: string, labels: Record<string, string>): Row => ({ obj: { apiVersion: "v1", kind: "Namespace", metadata: { name, uid: name, labels, creationTimestamp: "2026-09-01T00:00:00Z" } } });

const renderPage = () => render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ProjectsPage /></MemoryRouter></QueryClientProvider>);

beforeEach(() => {
  state.namespaces = [];
  state.problems = [];
  state.listError = null;
  state.byName = {};
  state.allow = () => true;
  state.held = null;
  useAppStore.setState({ currentContext: "dev", allowedNamespacesByContext: {}, clusterMarks: {} });
  vi.spyOn(apiClient, "get").mockImplementation(async (path: string) => {
    const name = /^\/api\/v1\/namespaces\/([^/]+)$/.exec(path)?.[1];
    if (!name) return undefined;
    if (name === "slow" && state.held) await state.held;
    const labels = state.byName[name];
    if (!labels) throw new ApiError(404, "Not Found", null);
    if (labels instanceof Error) throw labels;
    return { data: namespace(name, labels).obj };
  });
  vi.spyOn(apiClient, "post").mockImplementation(async (_path: string, body: unknown) => ({
    data: { user: "u", results: (body as { checks: PermissionCheck[] }).checks.map((c) => ({ ...c, allowed: state.allow(c), requiredBinding: state.allow(c) ? undefined : "You need a ClusterRoleBinding that grants the \"patch\" verb on \"namespaces\" at cluster scope." })) },
  }));
});

describe("ProjectsPage", () => {
  // jsdom lays nothing out; the title stood 4 px right of the filter and table at 1440 px (px-1).
  it("starts its title at the content's edge, where the filter and table start", () => {
    renderPage();
    const header = screen.getByRole("heading", { level: 1 }).closest("header")!;
    expect(header.className).not.toMatch(/(?:^|\s)px-\d/);
  });

  it("lists the projects the namespaces' labels make, with their problems", () => {
    state.namespaces = [
      namespace("shop-web", { "kubeglass.io/project": "shop" }),
      namespace("shop-db", { "headlamp.dev/project-id": "shop" }),
      namespace("blog", { "kubeglass.io/project": "blog" }),
      namespace("kube-system", {}),
    ];
    state.problems = [
      { kind: "Pod", name: "a", namespace: "shop-db", summary: { tone: "error" } },
      { kind: "Pod", name: "b", namespace: "shop-web", summary: { tone: "warn" } },
      { kind: "Pod", name: "c", namespace: "kube-system", summary: { tone: "error" } },
    ];
    renderPage();
    const shop = screen.getByRole("link", { name: "shop" }).closest("[role=row]") as HTMLElement;
    expect(shop).toHaveTextContent("Headlamp");
    expect(within(shop).getByTitle("shop-db, shop-web")).toHaveTextContent("shop-db, shop-web");
    expect(shop).toHaveTextContent("1 error");
    expect(shop).toHaveTextContent("1 warning");
    const blog = screen.getByRole("link", { name: "blog" }).closest("[role=row]") as HTMLElement;
    expect(blog).toHaveTextContent("None");
    expect(screen.queryByRole("link", { name: "kube-system" })).toBeNull();
  });

  it("shows the projects of the namespaces the user may read, says a project may have more, and names those it couldn't read", async () => {
    state.listError = new ApiError(403, "Forbidden", null);
    useAppStore.setState({ allowedNamespacesByContext: { dev: ["shop-web", "blog", "secret"] } });
    state.byName = { "shop-web": { "kubeglass.io/project": "shop" }, blog: {}, secret: new ApiError(403, "Forbidden", null) };
    renderPage();
    expect(await screen.findByRole("link", { name: "shop" })).toBeInTheDocument();
    const note = screen.getByRole("note");
    expect(note).toHaveTextContent(
      "These projects come from the 2 namespaces your user may read, among those under Settings › Clusters › Allowed namespaces. A project may have more namespaces than shown. "
      + "Your user isn't allowed to read secret, so its project isn't known.",
    );
    expect(within(note).getByRole("link", { name: "Settings › Clusters › Allowed namespaces" })).toHaveAttribute("href", "/settings?tab=cluster");
  });

  it("says where the projects come from only once every namespace was read", async () => {
    state.listError = new ApiError(403, "Forbidden", null);
    useAppStore.setState({ allowedNamespacesByContext: { dev: ["shop-web", "slow"] } });
    state.byName = { "shop-web": { "kubeglass.io/project": "shop" }, slow: { "kubeglass.io/project": "blog" } };
    let release = () => {};
    state.held = new Promise<void>((resolve) => { release = resolve; });
    renderPage();
    await waitFor(() => expect(apiClient.get).toHaveBeenCalledWith("/api/v1/namespaces/slow", expect.anything()));
    // Not "may read none of them", nor a count of shop-web alone.
    expect(screen.queryByRole("note")).toBeNull();
    release();
    expect(await screen.findByRole("note")).toHaveTextContent(/^These projects come from the 2 namespaces your user may read/);
  });

  it("lists every namespace for a user who may list them, allowed namespaces set or not, and says nothing of a scope", () => {
    useAppStore.setState({ allowedNamespacesByContext: { dev: ["shop-web"] } });
    state.namespaces = [namespace("shop-web", { "kubeglass.io/project": "shop" }), namespace("shop-db", { "kubeglass.io/project": "shop" })];
    renderPage();
    expect(within(screen.getByRole("link", { name: "shop" }).closest("[role=row]") as HTMLElement).getByTitle("shop-db, shop-web")).toBeInTheDocument();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("says what to do, not that loading failed, when the user may not list namespaces and names none", () => {
    state.listError = new ApiError(403, "Forbidden", null);
    renderPage();
    expect(screen.getByText("Name the namespaces you work in")).toBeInTheDocument();
    expect(screen.getByText(/Add the namespaces you work in under Settings › Clusters › Allowed namespaces/)).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load/)).toBeNull();
    expect(screen.getByRole("button", { name: "Open cluster settings" })).toBeInTheDocument();
  });

  it("doesn't offer a new project to a user who may neither label namespaces nor create them, and says why", async () => {
    state.namespaces = [namespace("default", {})];
    state.allow = () => false;
    renderPage();
    const refused = await screen.findByRole("button", { name: "Permission denied: label namespaces" });
    expect(refused).toHaveAccessibleDescription(/You don't have permission to label namespaces.*A new project labels namespaces or creates them, and your user may do neither\..*at cluster scope/s);
    const button = within(refused).getByRole("button", { name: "New project" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(button);
    expect(screen.queryByRole("dialog")).toBeNull();
    // Nor in the empty state.
    expect(screen.getAllByRole("button", { name: "New project" })).toHaveLength(1);
  });

  describe("on a cluster with more namespaces than it asks about", () => {
    const many = Array.from({ length: 120 }, (_, i) => namespace(`ns-${String(i).padStart(3, "0")}`, {}));
    const checked = () => vi.mocked(apiClient.post).mock.calls.flatMap(([, body]) => (body as { checks: PermissionCheck[] }).checks);

    it("asks about the allowed namespaces first, so one far down the list that may be labeled is found", async () => {
      state.namespaces = many;
      useAppStore.setState({ allowedNamespacesByContext: { dev: ["ns-119"] } });
      state.allow = (c) => c.namespace === "ns-119";
      renderPage();
      await waitFor(() => expect(checked()).toHaveLength(102));
      expect(checked().find((c) => c.namespace)).toMatchObject({ namespace: "ns-119" });
      expect(screen.queryByRole("button", { name: "Permission denied: label namespaces" })).toBeNull();
      expect(screen.getAllByRole("button", { name: "New project" })[0]).not.toHaveAttribute("aria-disabled");
    });

    it("keeps New project on when none of those it asked about may be labeled but others weren't asked about", async () => {
      state.namespaces = many;
      state.allow = () => false;
      renderPage();
      await waitFor(() => expect(checked()).toHaveLength(102));
      // The 20 it didn't ask about may allow it: the dry run says.
      expect(screen.queryByRole("button", { name: "Permission denied: label namespaces" })).toBeNull();
    });
  });

  it("explains projects when there are none, and starts one", async () => {
    state.namespaces = [namespace("default", {})];
    renderPage();
    expect(screen.getByText("No projects yet")).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole("button", { name: "New project" })[0]!);
    expect(screen.getByRole("dialog", { name: "New project" })).toBeInTheDocument();
  });
});
