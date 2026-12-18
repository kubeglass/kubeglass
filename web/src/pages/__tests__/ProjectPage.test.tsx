// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Row, Summary } from "@/kinds/types";

const { state, confirm } = vi.hoisted(() => ({
  confirm: vi.fn(),
  state: {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    rows: {} as Record<string, Row[]>,
    problems: [] as unknown[],
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    problemsState: {} as {
      error?: Error | null; failed?: string[]; failedError?: Error | null; refetch?: () => void; unanswered?: string[];
      isLoading?: boolean; loading?: string[]; unavailable?: string[]; unavailableIn?: Record<string, string[]>;
    },
    changes: [] as unknown[],
    // What GET /api/v1/changes answers for a namespace, besides its changes: an error, or never (undefined).
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    answers: {} as Record<string, Record<string, unknown> | Error | undefined>,
    asked: [] as string[],
    // The namespaces whose lists failed, with their status (403) or not (0).
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    listsIn: {} as Record<string, number>,
    // The namespaces whose lists haven't come yet.
    loadingIn: [] as string[],
    // What listing namespaces answers instead of the list.
    listError: null as Error | null,
    // GET /api/v1/namespaces/{name} for one the user may not read.
    refusedNamespaces: [] as string[],
    // The namespaces can-i says the user may label (patch); "*" for every one.
    labels: ["*"] as string[],
  },
}));
vi.mock("@/kinds/useObjects", async (orig) => ({
  ...(await orig<object>()),
  useObjects: (kind?: { resource: string }) => (kind?.resource === "namespaces" && state.listError
    ? { data: undefined, isLoading: false, error: state.listError, live: false, updatedAt: 0, refetch: () => {} }
    : { data: { rows: state.rows[kind?.resource ?? ""] ?? [] }, isLoading: false, error: null, live: true, updatedAt: 0, refetch: () => {} }),
}));
vi.mock("@/kinds/useObjectsIn", () => ({
  useObjectsIn: (kind: { resource: string } | undefined, namespaces: readonly string[]) => {
    state.asked.push(`${kind?.resource}:${namespaces.join(",")}`);
    const loading = namespaces.filter((ns) => state.loadingIn.includes(ns));
    const rows = (state.rows[kind?.resource ?? ""] ?? []).filter((r) => namespaces.includes(r.obj.metadata.namespace ?? "") && !loading.includes(r.obj.metadata.namespace ?? ""));
    const failed = namespaces.filter((ns) => ns in state.listsIn);
    return { data: { rows }, isLoading: false, loading, error: null, failed, forbidden: failed.filter((ns) => state.listsIn[ns] === 403), refetch: () => {} };
  },
}));
vi.mock("@/hooks/cluster/useNamespacesData", async (orig) => ({
  ...(await orig<object>()),
  useNamespacesProblems: () => ({ rows: state.problems, unavailable: [], unavailableIn: {}, unanswered: [], isLoading: false, loading: [], error: null, ...state.problemsState }),
}));
// Each namespace's request as it would go alone: lib/per-namespace's tests cover sending them as one.
vi.mock("@/lib/per-namespace", async () => {
  const { apiClient } = await import("@/lib/api");
  return { getInNamespace: (pathFor: (ns: string) => string, ns: string, opts?: object) => apiClient.get(pathFor(ns), opts) };
});
vi.mock("@/components/map/MapView", () => ({
  MapView: ({ namespaces }: { namespaces: string[] }) => <div data-testid="map">map of {namespaces.join(", ")}</div>,
}));
vi.mock("@/pages/security/AccessPage", () => ({ default: ({ namespace }: { namespace: string }) => <div data-testid="access">access in {namespace}</div> }));
vi.mock("@/components/dialogs/ConfirmDialog", async (orig) => ({ ...(await orig<object>()), confirm }));

import { apiClient, ApiError } from "@/lib/api";
import { setLeaveGuard } from "@/lib/leave-guard";
import { useAppStore } from "@/stores/appStore";
import type { PermissionCheck } from "@/types";

import ProjectPage from "../ProjectPage";

// Each namespace's changes, as the server answers them.
const realGet = apiClient.get.bind(apiClient);
const answerChanges = ((path: string, opts?: object) => {
  // A namespace asked for by name, as the namespace list has it.
  const named = /^\/api\/v1\/namespaces\/([^/]+)$/.exec(path)?.[1];
  if (named) {
    if (state.refusedNamespaces.includes(named)) return Promise.reject(new ApiError(403, "Forbidden", null));
    const found = (state.rows.namespaces ?? []).find((r) => r.obj.metadata.name === named);
    return found ? Promise.resolve({ data: found.obj }) : Promise.reject(new ApiError(404, "Not Found", null));
  }
  if (!path.startsWith("/api/v1/changes?")) return realGet(path, opts);
  const ns = new URLSearchParams(path.split("?")[1]).get("namespace") ?? "";
  const answer = ns in state.answers ? state.answers[ns] : {};
  if (answer instanceof Error) return Promise.reject(answer);
  if (!answer) return new Promise(() => {});
  const changes = state.changes.filter((c) => (c as { namespace?: string }).namespace === ns);
  return Promise.resolve({ data: { changes, total: changes.length, since: "2026-09-01T00:00:00Z", history: { state: "done" }, ...answer } });
}) as typeof apiClient.get;

let uid = 0;
const obj = (apiVersion: string, kind: string, namespace: string | undefined, name: string, extra: Record<string, unknown> = {}, summary?: Summary): Row => {
  const { metadata, ...rest } = extra as { metadata?: Record<string, unknown> };
  return { obj: { apiVersion, kind, metadata: { name, ...(namespace ? { namespace } : {}), uid: `u${uid++}`, creationTimestamp: "2026-09-01T00:00:00Z", ...metadata }, ...rest }, summary };
};
const namespace = (name: string, labels: Record<string, string>) => obj("v1", "Namespace", undefined, name, { metadata: { labels } });
const argoDeployment = (ns: string, name: string) => obj("apps/v1", "Deployment", ns, name, {
  metadata: { labels: { "argocd.argoproj.io/instance": "shop" } },
  spec: { replicas: 1, template: { metadata: { labels: { app: name } }, spec: { containers: [{ image: "web:1" }] } } },
  status: { readyReplicas: 1 },
}, { tone: "ok", state: "Available", ready: "1/1" });

function renderPage(path: string) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/projects/:name" element={<ProjectPage />} />
          <Route path="/projects" element={<p>all projects</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.asked = [];
  state.listsIn = {};
  state.loadingIn = [];
  state.problemsState = {};
  state.answers = {};
  state.listError = null;
  state.refusedNamespaces = [];
  state.labels = ["*"];
  useAppStore.setState({ currentContext: "dev", allowedNamespacesByContext: {}, clusterMarks: {} });
  vi.spyOn(apiClient, "get").mockImplementation(answerChanges);
  // can-i: the user may label the namespaces in state.labels, and create none.
  vi.spyOn(apiClient, "post").mockImplementation(async (path: string, body: unknown) => {
    if (path !== "/api/v1/authz/can-i") return undefined;
    const results = (body as { checks: PermissionCheck[] }).checks.map((c) => {
      const allowed = c.verb === "patch" && (state.labels.includes("*") || (!!c.namespace && state.labels.includes(c.namespace)));
      return { ...c, allowed, requiredBinding: allowed ? undefined : `You need a RoleBinding or ClusterRoleBinding that grants the "patch" verb on "namespaces" in the "${c.namespace ?? ""}" namespace.` };
    });
    return { data: { user: "u", results } };
  });
  state.rows = {
    namespaces: [
      namespace("shop-web", { "kubeglass.io/project": "shop" }),
      namespace("shop-api", { "headlamp.dev/project-id": "shop" }),
      namespace("blog", { "kubeglass.io/project": "blog" }),
    ],
    deployments: [argoDeployment("shop-web", "web"), argoDeployment("shop-api", "api"), argoDeployment("blog", "ghost")],
  };
  state.problems = [{ group: "apps", version: "v1", resource: "deployments", kind: "Deployment", namespace: "shop-api", name: "api", uid: "p1", count: 1, summary: { tone: "error", state: "Degraded", problem: "Unavailable" } }];
  state.changes = [{ id: 1, time: new Date().toISOString(), action: "updated", resource: "deployments", kind: "Deployment", namespace: "shop-web", name: "web", fields: [{ path: "spec.replicas", old: "1", new: "2" }] }];
});

describe("ProjectPage", () => {
  it("shows what needs attention in the project's namespaces, its applications and its changes", async () => {
    renderPage("/projects/shop");
    expect(screen.getByRole("heading", { level: 1, name: "shop" })).toBeInTheDocument();
    expect(screen.getByText(/2 namespaces · 1 application/)).toBeInTheDocument();
    expect(screen.getByText(/1 only by Headlamp's label/)).toBeInTheDocument();
    expect(screen.getByText("1 problem needs attention")).toBeInTheDocument();
    // Each namespace is asked on its own, and only the project's.
    expect(state.asked).toContain("deployments:shop-api,shop-web");

    const apps = screen.getByRole("list", { name: "Applications" });
    // One Argo CD application in both namespaces is one row.
    expect(within(apps).getAllByRole("listitem")).toHaveLength(1);
    expect(within(apps).getByRole("link", { name: "shop" })).toHaveAttribute("href", "/apps/shop-api/shop?source=argocd&in=shop-web");
    expect(within(apps).getByText("+1")).toBeInTheDocument();

    const namespaces = screen.getByRole("region", { name: /Namespaces/ });
    expect(within(namespaces).getByText("shop-api").closest("li")).toHaveTextContent("1 app · 1 problem");
    expect(within(namespaces).getByText("shop-web").closest("li")).toHaveTextContent("1 app");
    const changes = screen.getByRole("region", { name: /Recent changes/ });
    expect(await within(changes).findByRole("link", { name: "Deployment/web" })).toBeInTheDocument();
    // The Timeline of the project's namespaces, not of whichever the top bar has.
    expect(within(changes).getByRole("link", { name: /Timeline/ })).toHaveAttribute("href", "/timeline?show=changes&namespaces=shop-api%2Cshop-web");
  });

  // Its heading was an h3: jumping by headings found none for the page.
  it("has a page heading when the namespaces couldn't be listed", () => {
    state.listError = new ApiError(500, "Internal Server Error", { error: "internal", message: "etcd timeout" });
    renderPage("/projects/shop");
    expect(screen.getByRole("heading", { level: 1, name: "Couldn't load the namespaces" })).toBeInTheDocument();
  });

  it("says it couldn't check for problems when the requests failed, never that nothing needs attention", async () => {
    const refetch = vi.fn();
    state.problems = [];
    state.problemsState = { error: new TypeError("Failed to fetch"), refetch };
    renderPage("/projects/shop");
    expect(screen.queryByText("Nothing needs attention")).toBeNull();
    expect(screen.getAllByText("Couldn't check for problems").length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refetch).toHaveBeenCalled();
    const namespaces = screen.getByRole("region", { name: /Namespaces/ });
    expect(within(namespaces).getByText("shop-api").closest("li")).toHaveTextContent("couldn't check");
  });

  it("names the namespaces whose problems didn't come while the others' did", () => {
    state.problems = [];
    state.problemsState = { failed: ["shop-web"], failedError: new TypeError("Failed to fetch") };
    renderPage("/projects/shop");
    expect(screen.queryByText("Nothing needs attention")).toBeNull();
    expect(screen.getByText("Couldn't check shop-web for problems")).toBeInTheDocument();
    expect(screen.getByText("Couldn't check shop-web for problems:")).toBeInTheDocument();
    const namespaces = screen.getByRole("region", { name: /Namespaces/ });
    expect(within(namespaces).getByText("shop-web").closest("li")).toHaveTextContent("couldn't check");
    expect(within(namespaces).getByText("shop-api").closest("li")).not.toHaveTextContent("couldn't check");
  });

  it("says it is still checking a namespace whose problems haven't come, never that it is fine", () => {
    state.problems = [];
    state.problemsState = { isLoading: true, loading: ["shop-web"] };
    renderPage("/projects/shop");
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("Checking for problems…");
    expect(screen.queryByText("Nothing needs attention")).toBeNull();
    const namespaces = screen.getByRole("region", { name: /Namespaces/ });
    expect(within(namespaces).getByText("shop-web").closest("li")).toHaveTextContent("1 app · checking…");
    expect(within(namespaces).getByText("shop-api").closest("li")).not.toHaveTextContent("checking");
  });

  it("says the problems found while other namespaces' are on their way", () => {
    state.problemsState = { isLoading: true, loading: ["shop-web"] };
    renderPage("/projects/shop");
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("1 problem needs attention");
    const namespaces = screen.getByRole("region", { name: /Namespaces/ });
    expect(within(namespaces).getByText("shop-api").closest("li")).toHaveTextContent("1 app · 1 problem");
  });

  // As GET /api/v1/problems answers for a namespace where the user may list nothing.
  const EVERYTHING = ["alerts", "cronjobs", "daemonsets", "deployments", "horizontalpodautoscalers", "jobs", "persistentvolumeclaims", "poddisruptionbudgets", "pods", "replicasets", "services", "statefulsets"];
  const dot = (li: Element | null) => li?.querySelector("span[aria-hidden]")?.className ?? "";

  it("says the user isn't allowed to read a namespace where they may list nothing, not that it is fine and empty", () => {
    state.problems = [];
    state.rows.deployments = [argoDeployment("shop-api", "api")];
    state.problemsState = { unavailable: EVERYTHING, unavailableIn: { "shop-web": EVERYTHING, "shop-api": [] } };
    renderPage("/projects/shop");
    const namespaces = screen.getByRole("region", { name: /Namespaces/ });
    const web = within(namespaces).getByText("shop-web").closest("li");
    expect(web).toHaveTextContent("not allowed to read it");
    expect(web).not.toHaveTextContent("No apps");
    expect(dot(web)).toContain("bg-content-tertiary");
    expect(dot(web)).not.toContain("bg-status-success");
    const api = within(namespaces).getByText("shop-api").closest("li");
    expect(api).toHaveTextContent("1 app");
    expect(dot(api)).toContain("bg-status-success");
    // Which namespace it couldn't check, not every kind there is.
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent(/^Couldn't check shop-web: your user isn't allowed to read it$/);
    expect(screen.getByRole("region", { name: /Needs attention/ })).toHaveTextContent(/^Needs attentionYour user isn't allowed to read shop-web, so its problems aren't counted\.$/);
  });

  it("says it is still listing a namespace's applications, never that it has none or is fine", () => {
    state.problems = [];
    state.loadingIn = ["shop-web"];
    renderPage("/projects/shop");
    const namespaces = screen.getByRole("region", { name: /Namespaces/ });
    const web = within(namespaces).getByText("shop-web").closest("li");
    expect(web).toHaveTextContent("checking…");
    expect(dot(web)).not.toContain("bg-status-success");
    expect(within(namespaces).getByText("shop-api").closest("li")).toHaveTextContent("1 app");
    // Not a count of shop-api's applications alone.
    expect(screen.getByText(/2 namespaces/)).not.toHaveTextContent("application");
  });

  it("says which namespaces the user isn't allowed to list workloads in, apart from those that couldn't be listed", () => {
    state.listsIn = { "shop-web": 403, "shop-api": 0 };
    renderPage("/projects/shop");
    const apps = screen.getByRole("region", { name: /Applications/ });
    expect(apps).toHaveTextContent("Your user isn't allowed to list workloads in shop-web. Couldn't list workloads in shop-api.");
  });

  it("names what the user may not list in a namespace, and doesn't call it fine", () => {
    state.problems = [];
    state.problemsState = { unavailable: ["poddisruptionbudgets"], unavailableIn: { "shop-web": ["poddisruptionbudgets"], "shop-api": [] } };
    renderPage("/projects/shop");
    const web = within(screen.getByRole("region", { name: /Namespaces/ })).getByText("shop-web").closest("li");
    expect(web).toHaveTextContent("1 app · not allowed to list poddisruptionbudgets");
    expect(dot(web)).not.toContain("bg-status-success");
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("Couldn't check poddisruptionbudgets: your user isn't allowed to list them");
  });

  it("says the cluster didn't answer for a kind, never that the user may not list it", () => {
    state.problems = [];
    state.problemsState = { unanswered: ["jobs"] };
    renderPage("/projects/shop");
    expect(screen.getByText("No answer for jobs")).toBeInTheDocument();
    expect(screen.getByText(/The cluster didn't answer when KubeGlass listed jobs/)).toBeInTheDocument();
    expect(screen.queryByText(/isn't allowed to list/)).toBeNull();
  });

  describe("its changes", () => {
    const changesPanel = () => screen.getByRole("region", { name: /Recent changes/ });
    const EVERY_KIND = ["deployments", "statefulsets", "daemonsets", "cronjobs", "services", "ingresses", "configmaps", "secrets", "horizontalpodautoscalers"];

    it("says which kinds KubeGlass records in none of its namespaces and which in some only, and not that nothing changed", async () => {
      state.changes = [];
      state.answers = {
        "shop-web": { unrecorded: ["secrets"], partlyRecorded: [{ resource: "deployments", namespaces: ["shop-web"] }] },
        "shop-api": { unrecorded: ["deployments", "secrets"], partlyRecorded: [{ resource: "deployments", namespaces: [] }] },
      };
      renderPage("/projects/shop");
      expect(await within(changesPanel()).findByText("No changes to show.")).toBeInTheDocument();
      expect(changesPanel()).toHaveTextContent(
        "KubeGlass doesn't record changes to secrets in these namespaces: its credentials for this cluster may not list them there. "
        + "KubeGlass records changes to deployments only in shop-web: its credentials here may not list them in other namespaces.",
      );
      expect(changesPanel()).not.toHaveTextContent(/No changes here/);
    });

    it("says it can't record changes in its namespaces in one line", async () => {
      state.changes = [];
      state.answers = { "shop-web": { unrecorded: EVERY_KIND }, "shop-api": { unrecorded: EVERY_KIND } };
      renderPage("/projects/shop");
      expect(await within(changesPanel()).findByText("KubeGlass can't record changes in these namespaces: its credentials for this cluster may not list what it records there.")).toBeInTheDocument();
      expect(changesPanel()).not.toHaveTextContent(/No changes/);
    });

    it("says nothing of what is recorded while a namespace's changes are on their way", async () => {
      state.answers = { "shop-web": { unrecorded: ["secrets"] }, "shop-api": undefined };
      renderPage("/projects/shop");
      expect(await within(changesPanel()).findByRole("link", { name: "Deployment/web" })).toBeInTheDocument();
      expect(changesPanel()).not.toHaveTextContent(/KubeGlass/);
    });

    it("names a namespace whose changes didn't come, and doesn't count it as recording nothing", async () => {
      state.answers = { "shop-web": { unrecorded: ["secrets"] }, "shop-api": new TypeError("Failed to fetch") };
      renderPage("/projects/shop");
      expect(await within(changesPanel()).findByText("Couldn't load the changes in shop-api:")).toBeInTheDocument();
      expect(within(changesPanel()).getByRole("link", { name: "Deployment/web" })).toBeInTheDocument();
      expect(changesPanel()).not.toHaveTextContent(/doesn't record|records changes|can't record/);
    });
  });

  it("maps the project's namespaces and shows access in one at a time", async () => {
    renderPage("/projects/shop?tab=map");
    expect(screen.getByTestId("map")).toHaveTextContent("map of shop-api, shop-web");
    await userEvent.click(screen.getByRole("tab", { name: /Access/ }));
    expect(await screen.findByTestId("access")).toHaveTextContent("access in shop-api");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Namespace to show access in" }), "shop-web");
    expect(await screen.findByTestId("access")).toHaveTextContent("access in shop-web");
  });

  it("asks before another tab closes the map with unsaved work in its pane", async () => {
    renderPage("/projects/shop?tab=map");
    setLeaveGuard("edits", { page: "pane", tab: "yaml", ask: { title: "Discard your YAML edits?", description: "", confirmLabel: "Discard edits", cancelLabel: "Keep editing" } });
    confirm.mockResolvedValue(false);
    try {
      await userEvent.click(screen.getByRole("tab", { name: /Access/ }));
      expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Discard your YAML edits?" }));
      expect(screen.getByTestId("map")).toBeInTheDocument();
    } finally {
      setLeaveGuard("edits", null);
      confirm.mockReset();
    }
  });

  describe("for a user who may read some namespaces only", () => {
    beforeEach(() => {
      state.listError = new ApiError(403, "Forbidden", null);
      useAppStore.setState({ allowedNamespacesByContext: { dev: ["shop-web", "shop-api", "secret"] } });
      state.refusedNamespaces = ["secret"];
    });

    it("shows the project's namespaces among those the user may read, and says it may have more", async () => {
      renderPage("/projects/shop");
      expect(await screen.findByRole("heading", { level: 1, name: "shop" })).toBeInTheDocument();
      expect(screen.getByText(/2 namespaces · 1 application/)).toBeInTheDocument();
      expect(screen.getByRole("note")).toHaveTextContent(
        "KubeGlass looked for this project's namespaces in the 2 namespaces your user may read, among those under Settings › Clusters › Allowed namespaces. "
        + "The project may have more namespaces than shown. Your user isn't allowed to read secret, so its project isn't known.",
      );
      // Its applications and problems come from the namespaces read.
      expect(state.asked).toContain("deployments:shop-api,shop-web");
      expect(screen.getByText("1 problem needs attention")).toBeInTheDocument();
    });

    it("says a project none of those namespaces is in may have namespaces the user can't read, not that it doesn't exist", async () => {
      renderPage("/projects/blog");
      expect(await screen.findByRole("heading", { name: "No namespace you can read is in project blog" })).toBeInTheDocument();
      expect(screen.queryByText(/No namespace is in project/)).toBeNull();
      expect(screen.getByText(/none of the 2 your user may read is in this project\. The project may have namespaces your user can't read/)).toHaveTextContent(/Your user isn't allowed to read secret/);
      // Not "Create blog": it may exist in namespaces the user can't read.
      expect(screen.getByRole("button", { name: "Add namespaces to blog" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Create blog" })).toBeNull();
    });

    it("says what to do when the user names no namespace", async () => {
      useAppStore.setState({ allowedNamespacesByContext: {} });
      renderPage("/projects/shop");
      expect(await screen.findByRole("heading", { name: "Can't look for project shop" })).toBeInTheDocument();
      expect(screen.getByText(/Add the namespaces you work in under Settings › Clusters › Allowed namespaces/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Open cluster settings" })).toBeInTheDocument();
      expect(screen.queryByText(/Couldn't load/)).toBeNull();
    });
  });

  it("doesn't offer Edit to a user who may label no namespace nor create any, and says why", async () => {
    state.labels = [];
    renderPage("/projects/shop");
    const refused = await screen.findByRole("button", { name: "Permission denied: label namespaces" });
    expect(refused).toHaveAccessibleDescription(/Changing the project labels namespaces or creates them, and your user may do neither\..*"patch" verb on "namespaces" in the "shop-api" namespace/s);
    const edit = within(refused).getByRole("button", { name: "Edit" });
    expect(edit).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(edit);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("offers Edit to a user who may label one of the project's namespaces, and locks the others in it", async () => {
    state.labels = ["shop-web"];
    renderPage("/projects/shop");
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const dialog = screen.getByRole("dialog", { name: "Change shop" });
    expect(await within(dialog).findByRole("checkbox", { name: /shop-api/, description: /may not label this namespace/ })).toHaveAttribute("aria-disabled", "true");
    expect(within(dialog).getByRole("checkbox", { name: /shop-web/ })).not.toHaveAttribute("aria-disabled");
  });

  it("offers Edit to a user who may label only a namespace to add, which the dialog lets them add", async () => {
    state.labels = ["blog"];
    renderPage("/projects/shop");
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const dialog = screen.getByRole("dialog", { name: "Change shop" });
    expect(await within(dialog).findByRole("checkbox", { name: /shop-web/, description: /may not label this namespace/ })).toHaveAttribute("aria-disabled", "true");
    const blog = within(dialog).getByRole("checkbox", { name: /blog/ });
    expect(blog).not.toHaveAttribute("aria-disabled");
    await userEvent.click(blog);
    expect(blog).toBeChecked();
  });

  it("shows every namespace of the project to a user who may list them, with allowed namespaces set", async () => {
    useAppStore.setState({ allowedNamespacesByContext: { dev: ["shop-web"] } });
    renderPage("/projects/shop");
    expect(await screen.findByRole("heading", { level: 1, name: "shop" })).toBeInTheDocument();
    expect(screen.getByText(/2 namespaces/)).toBeInTheDocument();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("doesn't offer to make a missing project to a user who may neither label namespaces nor create them", async () => {
    state.labels = [];
    renderPage("/projects/nope");
    const refused = await screen.findByRole("button", { name: "Permission denied: label namespaces" });
    expect(refused).toHaveAccessibleDescription(/A new project labels namespaces or creates them, and your user may do neither\./);
    expect(within(refused).getByRole("button", { name: "Create nope" })).toHaveAttribute("aria-disabled", "true");
  });

  it("says when no namespace is in the project, and offers to make it", async () => {
    renderPage("/projects/nope");
    expect(screen.getByRole("heading", { name: "No namespace is in project nope" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Create nope" }));
    expect(screen.getByRole("dialog", { name: "New project" })).toBeInTheDocument();
    expect(screen.getByLabelText("Name")).toHaveValue("nope");
  });
});
