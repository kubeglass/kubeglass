// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A list that shows several clusters: every row says its cluster, and
 * whatever the user does to a row runs on that row's cluster.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useParams } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Row } from "@/kinds/types";
import type { ClusterListState } from "@/kinds/useObjects";
import { apiClient, ApiError } from "@/lib/api";
import type { Extensions } from "@/lib/extensions";
import { useAppStore } from "@/stores/appStore";
import { useFleetStore } from "@/stores/fleetStore";
import { useTerminalStore } from "@/stores/terminalStore";

const { state } = vi.hoisted(() => ({
  state: { rows: [] as Row[], clusters: [] as ClusterListState[], others: [] as string[], health: {}, ext: undefined as Extensions | undefined, askedOn: [] as (string | undefined)[] },
}));
// The clusters permission checks went to; the server allows everything.
vi.mock("@/hooks/security/can-i", () => ({
  askCanI: (checks: object[], _signal?: AbortSignal, cluster?: string) => {
    state.askedOn.push(cluster);
    return Promise.resolve({ user: "me", results: checks.map((c) => ({ ...c, allowed: true })) });
  },
}));
vi.mock("@/hooks/useExtensions", async (orig) => ({
  ...(await orig<object>()),
  useExtensions: () => ({ data: state.ext }),
}));
vi.mock("@/hooks/security/useCanI", () => ({
  useCanIResult: (c: object) => ({ ...c, allowed: true }),
}));
vi.mock("@/kinds/useObjects", async (orig) => ({
  ...(await orig<object>()),
  useObjects: (_kind: unknown, scope?: { clusters?: readonly string[] }) => ({
    data: { rows: state.rows },
    isLoading: false,
    error: null,
    live: true,
    pollMs: 30_000,
    updatedAt: 0,
    refetch: () => {},
    clusters: scope?.clusters?.length ? state.clusters : undefined,
  }),
}));
vi.mock("@/lib/list-clusters", async (orig) => ({
  ...(await orig<object>()),
  useListClusters: () => ({ all: [useAppStore.getState().currentContext, ...state.others], others: state.others }),
}));
vi.mock("@/hooks/observability/useMetrics", async (orig) => ({
  ...(await orig<object>()),
  useNamespacePodMetrics: () => ({ data: undefined }),
  useNodeMetrics: () => ({ data: undefined }),
  useOtherClustersUsage: () => new Map(),
}));
vi.mock("@/hooks/cluster/useContextsHealth", () => ({
  useContextsHealth: () => ({ data: state.health }),
}));
vi.mock("@/hooks/cluster/useProblems", async (orig) => ({
  ...(await orig<object>()),
  useProblems: () => ({ data: undefined }),
  useOtherClustersProblems: () => [],
}));

import { ConfirmProvider } from "@/components/dialogs/ConfirmDialog";
import { ExtensionCommandDialog } from "@/components/extensions/ExtensionCommandDialog";
import { useCommandDialog } from "@/components/extensions/runCommand";

import ResourceListPage from "../ResourceListPage";

function Detail() {
  const p = useParams();
  const { search } = useLocation();
  return <div>detail {p.ns ?? ""}/{p.name}{search}</div>;
}

function renderList(path = "/resources/pods") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/resources/pods" element={<ResourceListPage kindName="pods" />} />
          <Route path="/resources/pods/:ns/:name" element={<Detail />} />
          <Route path="/resources/nodes" element={<ResourceListPage kindName="nodes" />} />
          <Route path="/resources/services" element={<ResourceListPage kindName="services" />} />
          <Route path="/resources/nodes/:name" element={<Detail />} />
        </Routes>
      </MemoryRouter>
      <ConfirmProvider />
      <ExtensionCommandDialog />
    </QueryClientProvider>,
  );
}

/** The same pod can be in two clusters: two contexts for one cluster, or one app deployed twice. */
const pod = (cluster: string, name: string, tone: "ok" | "error" = "ok"): Row => ({
  obj: { apiVersion: "v1", kind: "Pod", metadata: { name, namespace: "shop", uid: `uid-${name}`, creationTimestamp: new Date().toISOString() }, spec: { nodeName: "n1" } },
  summary: { tone, state: tone === "ok" ? "Running" : "CrashLoopBackOff", ready: tone === "ok" ? "1/1" : "0/1" },
  cluster,
});

/** The row's cell of the Name column (its link), by the cluster the row says. */
function rowOf(name: string, cluster: string): HTMLElement {
  const rows = screen.getAllByRole("link", { name }).map((l) => l.closest("[role=row]") as HTMLElement);
  const row = rows.find((r) => within(r).queryByTitle(cluster));
  if (!row) throw new Error(`no row ${name} in ${cluster}`);
  return row;
}

describe("ResourceListPage with several clusters", () => {
  const sizes = { offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"), offsetWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth") };
  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 800 });
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 1200 });
  });
  afterAll(() => {
    if (sizes.offsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", sizes.offsetHeight);
    if (sizes.offsetWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", sizes.offsetWidth);
  });

  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({ currentContext: "colima", currentNamespace: "all", clusterMarks: {} } as never);
    useFleetStore.setState({ groupByCluster: false });
    state.others = ["lab-eu", "staging"];
    state.ext = undefined;
    state.health = {};
    state.rows = [pod("colima", "web-1"), pod("lab-eu", "web-1", "error"), pod("lab-eu", "api-1")];
    state.clusters = [
      { cluster: "colima", loading: false, error: null, count: 1, live: true },
      { cluster: "lab-eu", loading: false, error: null, count: 2, live: true },
      { cluster: "staging", loading: false, error: new ApiError(403, "Forbidden", { error: "forbidden", message: "pods is forbidden" }), count: 0, live: false },
    ];
  });
  afterEach(() => vi.restoreAllMocks());

  it("opens a link in another cluster's row (its node) on that cluster, as its name does", () => {
    renderList();
    const node = (row: HTMLElement) => within(row).getByRole("link", { name: "n1" });
    expect(node(rowOf("web-1", "lab-eu"))).toHaveAttribute("href", "/resources/nodes/n1?ctx=lab-eu");
    expect(node(rowOf("web-1", "colima"))).toHaveAttribute("href", "/resources/nodes/n1");
  });

  it("shows every row's cluster, and why a cluster has no rows", () => {
    renderList();
    expect(screen.getByRole("columnheader", { name: "Cluster" })).toBeInTheDocument();
    expect(within(rowOf("web-1", "colima")).getByText("colima")).toBeInTheDocument();
    expect(within(rowOf("web-1", "lab-eu")).getByText("lab-eu")).toBeInTheDocument();
    expect(within(rowOf("api-1", "lab-eu")).getByText("lab-eu")).toBeInTheDocument();
    const strip = screen.getByRole("list", { name: "Clusters in this list" });
    expect(strip).toHaveTextContent("colimacurrent1 object");
    expect(strip).toHaveTextContent("lab-eu2 objects");
    expect(strip).toHaveTextContent("stagingYour Kubernetes user isn't allowed to read this.");
  });

  it("says a cluster doesn't answer as soon as the health check knows, before its list gives up", () => {
    state.others = ["lab-eu", "staging", "offline"];
    state.clusters = [...state.clusters, { cluster: "offline", loading: true, error: null, count: 0, live: false }];
    renderList();
    const strip = screen.getByRole("list", { name: "Clusters in this list" });
    expect(strip).toHaveTextContent("offlineloading…");
    state.health = { offline: { context: "offline", reachable: false, latencyMs: 0 } };
    renderList();
    expect(screen.getAllByRole("list", { name: "Clusters in this list" }).at(-1)).toHaveTextContent("offlineThe cluster's API server didn't answer.");
  });

  it("links another cluster's row to its object on that cluster", () => {
    renderList();
    expect(within(rowOf("web-1", "colima")).getByRole("link", { name: "web-1" })).toHaveAttribute("href", "/resources/pods/shop/web-1");
    expect(within(rowOf("web-1", "lab-eu")).getByRole("link", { name: "web-1" })).toHaveAttribute("href", "/resources/pods/shop/web-1?ctx=lab-eu");
  });

  it("opens another cluster's row there with Enter", () => {
    renderList();
    // Worst first: lab-eu's crash-looping web-1.
    fireEvent.keyDown(document, { key: "j" });
    expect(document.querySelector("[data-focused]")).toHaveTextContent("lab-eu");
    fireEvent.keyDown(document, { key: "Enter" });
    expect(screen.getByText("detail shop/web-1?ctx=lab-eu")).toBeInTheDocument();
  });

  it("opens another cluster's row's logs and YAML in the dock on that cluster, without switching or leaving the list", async () => {
    useTerminalStore.setState({ sessions: [], activeSessionId: null, isPanelOpen: false });
    renderList();
    // Worst first: lab-eu's crash-looping web-1.
    fireEvent.keyDown(document, { key: "j" });
    expect(document.querySelector("[data-focused]")).toHaveTextContent("lab-eu");
    fireEvent.keyDown(document, { key: "L", shiftKey: true });
    // Once lab-eu says the user may read its logs there.
    await waitFor(() => expect(useTerminalStore.getState().sessions).toHaveLength(1));
    expect(state.askedOn).toContain("lab-eu");
    fireEvent.keyDown(document, { key: "E", shiftKey: true });
    expect(useTerminalStore.getState().sessions.map((s) => [s.type, s.clusterContext, s.pod ?? s.object?.name])).toEqual([
      ["pod-logs", "lab-eu", "web-1"],
      ["yaml-edit", "lab-eu", "web-1"],
    ]);
    expect(useAppStore.getState().currentContext).toBe("colima");
    expect(screen.queryByText(/^detail /)).toBeNull();
    useTerminalStore.setState({ sessions: [], activeSessionId: null, isPanelOpen: false });
  });

  it("deletes another cluster's row on that cluster, and says so before", async () => {
    const del = vi.spyOn(apiClient, "delete").mockResolvedValue(undefined);
    renderList();
    fireEvent.contextMenu(within(rowOf("web-1", "lab-eu")).getByRole("link", { name: "web-1" }));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: /^Delete/ }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Pod web-1?" });
    expect(dialog).toHaveTextContent("This runs on lab-eu, not on the current cluster (colima).");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(del).toHaveBeenCalledTimes(1));
    expect(del).toHaveBeenCalledWith(expect.stringMatching(/^\/api\/v1\/namespaces\/shop\/pods\/web-1/), { cluster: "lab-eu" });
  });

  it("asks for the name before deleting on another cluster that is production, though the current one isn't", async () => {
    state.rows = [pod("colima", "web-1"), pod("shop-prod", "web-1")];
    const del = vi.spyOn(apiClient, "delete").mockResolvedValue(undefined);
    renderList();
    fireEvent.contextMenu(within(rowOf("web-1", "shop-prod")).getByRole("link", { name: "web-1" }));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: /^Delete/ }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Pod web-1?" });
    expect(dialog).toHaveTextContent("shop-prod looks like a production cluster from its name.");
    const confirm = within(dialog).getByRole("button", { name: "Delete" });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Type web-1 to confirm/ }), { target: { value: "web-1" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(del).toHaveBeenCalledWith(expect.stringMatching(/pods\/web-1/), { cluster: "shop-prod" }));
  });

  it("runs a delete of rows from two clusters on each one's own, after one dialog that names both", async () => {
    const del = vi.spyOn(apiClient, "delete").mockResolvedValue(undefined);
    renderList();
    fireEvent.click(within(rowOf("web-1", "colima")).getByRole("checkbox"));
    fireEvent.click(within(rowOf("web-1", "lab-eu")).getByRole("checkbox"));
    fireEvent.click(within(screen.getByRole("toolbar", { name: "Selection" })).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("This runs on 2 clusters: lab-eu, colima.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(del).toHaveBeenCalledTimes(2));
    expect(del.mock.calls.map((c) => (c[1] as { cluster?: string }).cluster).sort()).toEqual(["colima", "lab-eu"]);
  });

  it("restarts nothing on a cluster the user marked read-only, and offers no change there", async () => {
    useAppStore.setState({ clusterMarks: { "lab-eu": { readOnly: true } } } as never);
    renderList();
    fireEvent.contextMenu(within(rowOf("web-1", "lab-eu")).getByRole("link", { name: "web-1" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: /^Delete/ })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: /Force delete/ })).toBeNull();
    fireEvent.keyDown(within(menu).getAllByRole("menuitem")[0]!, { key: "Escape" });
    fireEvent.contextMenu(within(rowOf("web-1", "colima")).getByRole("link", { name: "web-1" }));
    expect(within(screen.getByRole("menu")).getByRole("menuitem", { name: /^Delete/ })).toBeInTheDocument();
  });

  it("puts each cluster's rows under its name when grouped", () => {
    renderList();
    fireEvent.click(screen.getByRole("button", { name: "Group by cluster" }));
    expect(useFleetStore.getState().groupByCluster).toBe(true);
    const headings = screen.getAllByRole("rowheader").map((h) => h.textContent);
    expect(headings).toEqual(["colimacurrent1 object", "lab-eu2 objects"]);
    // Rows of a group come after its heading.
    const order = [...document.querySelectorAll("[role=rowgroup] > [role=row]")].map((r) => r.querySelector("[role=rowheader]")?.textContent ?? r.querySelector("a.kg-list-link")?.textContent);
    expect(order).toEqual(["colimacurrent1 object", "web-1", "lab-eu2 objects", "web-1", "api-1"]);
  });

  it("drains another cluster's node on that cluster", async () => {
    const post = vi.spyOn(apiClient, "post").mockResolvedValue(undefined);
    const get = apiClient.get.bind(apiClient);
    vi.spyOn(apiClient, "get").mockImplementation((path, opts) => (path.endsWith("/drain") ? Promise.resolve({ data: { node: "n1", state: "done", startedAt: "", pods: [] } } as never) : get(path, opts)));
    const node = (cluster: string): Row => ({ obj: { apiVersion: "v1", kind: "Node", metadata: { name: "n1", uid: `n1-${cluster}`, creationTimestamp: new Date().toISOString() }, spec: {} }, summary: { tone: "ok", state: "Ready" }, cluster });
    state.rows = [node("colima"), node("lab-eu")];
    renderList("/resources/nodes");
    fireEvent.contextMenu(within(rowOf("n1", "lab-eu")).getByRole("link", { name: "n1" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /Cordon/ })).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Drain/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("This runs on lab-eu, not on the current cluster (colima).");
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Type n1 to confirm/ }), { target: { value: "n1" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /Drain/ }));
    await waitFor(() => expect(post).toHaveBeenCalledWith("/api/v1/nodes/n1/drain", undefined, { cluster: "lab-eu" }));
  });

  it("offers for another cluster's row only what runs there, and Open in that cluster", () => {
    const svc = (cluster: string): Row => ({ obj: { apiVersion: "v1", kind: "Service", metadata: { name: "web", namespace: "shop", uid: `web-${cluster}`, creationTimestamp: new Date().toISOString() }, spec: { type: "ClusterIP", selector: { app: "web" } } }, cluster });
    state.rows = [svc("colima"), svc("lab-eu")];
    renderList("/resources/services");
    fireEvent.contextMenu(within(rowOf("web", "lab-eu")).getByRole("link", { name: "web" }));
    let menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /Copy DNS name/ })).toBeInTheDocument();
    // Its pods are listed on its own cluster, after switching there.
    expect(within(menu).queryByRole("menuitem", { name: /Show pods/ })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: /Open in lab-eu/ })).toBeInTheDocument();
    fireEvent.keyDown(within(menu).getAllByRole("menuitem")[0]!, { key: "Escape" });
    fireEvent.contextMenu(within(rowOf("web", "colima")).getByRole("link", { name: "web" }));
    menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /Show pods/ })).toBeInTheDocument();
  });

  it("fills an extension's {context} with another cluster's row's, and leaves off commands that would run on the current cluster", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    state.ext = {
      path: "extensions.yaml", found: true,
      actions: [
        { name: "Grafana", kinds: ["pods"], url: "https://grafana.example.com/d/pods?var-cluster={context}&var-pod={name}" },
        { name: "Stern", kinds: ["pods"], command: "stern -n {namespace} {name} --context {context}" },
        { name: "Top", kinds: ["pods"], command: "kubectl top pod {name} -n {namespace}" },
        { name: "Lab runbook", kinds: ["pods"], url: "https://runbooks.example.com/{name}", when: { contexts: ["lab-*"] } },
      ],
    };
    renderList();
    fireEvent.contextMenu(within(rowOf("web-1", "lab-eu")).getByRole("link", { name: "web-1" }));
    let menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /Open in lab-eu/ })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: /Lab runbook/ })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: /^Top/ })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Grafana/ }));
    expect(open).toHaveBeenCalledWith("https://grafana.example.com/d/pods?var-cluster=lab-eu&var-pod=web-1", "_blank", "noopener,noreferrer");
    fireEvent.contextMenu(within(rowOf("web-1", "lab-eu")).getByRole("link", { name: "web-1" }));
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: /Stern/ }));
    // The dialog shows the command to copy.
    fireEvent.click(within(screen.getByRole("dialog", { name: "Stern" })).getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("stern -n shop web-1 --context lab-eu");
    useCommandDialog.setState({ request: null });

    fireEvent.contextMenu(within(rowOf("web-1", "colima")).getByRole("link", { name: "web-1" }));
    menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: /^Top/ })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: /Lab runbook/ })).toBeNull();
  });

  it("shows no Cluster column while lists show the current cluster alone", () => {
    state.others = [];
    state.rows = [{ ...pod("colima", "web-1"), cluster: undefined }];
    renderList();
    expect(screen.queryByRole("columnheader", { name: "Cluster" })).toBeNull();
    expect(screen.queryByRole("list", { name: "Clusters in this list" })).toBeNull();
  });
});
