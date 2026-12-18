// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes, useParams } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";

const { data, errors, list, problems } = vi.hoisted(() => {
  const data = {} as Record<string, unknown[]>;
  const errors = {} as Record<string, Error | undefined>;
  return {
    data,
    errors,
    list: (key: string) => () => ({ data: errors[key] ? undefined : data[key] ?? [], isLoading: false, error: errors[key] ?? null, refetch: () => {} }),
    problems: { value: undefined as { data: unknown[] } | undefined },
  };
});
vi.mock("@/hooks/cluster/useProblems", () => ({ useProblems: () => ({ data: problems.value }) }));
vi.mock("@/hooks/kube-query", () => ({
  useDeployments: list("deployments"),
  useStatefulSets: list("statefulSets"),
  useDaemonSets: list("daemonSets"),
  useCronJobs: list("cronJobs"),
  usePods: list("pods"),
  useServices: list("services"),
  useIngresses: list("ingresses"),
  useHorizontalPodAutoscalers: list("hpas"),
  usePodDisruptionBudgets: list("pdbs"),
}));

import ApplicationsPage from "../ApplicationsPage";

const deploy = (namespace: string, name: string, meta: Record<string, unknown> = {}, ready = 1) => ({
  metadata: { namespace, name, labels: { app: name }, ...meta },
  spec: { replicas: 1, template: { metadata: { labels: { app: name } }, spec: { containers: [{ image: `${name}:1.0` }] } } },
  status: { readyReplicas: ready, updatedReplicas: 1 },
});

function AppAt() {
  const p = useParams();
  return <div>page of {p.namespace}/{p.name}</div>;
}

function renderPage(url = "/apps") {
  return render(<MemoryRouter initialEntries={[url]}><ApplicationsPage /></MemoryRouter>);
}
const names = () => screen.getAllByRole("row").slice(1).map((r) => r.querySelector(".font-mono")?.textContent);

describe("ApplicationsPage", () => {
  beforeEach(() => {
    useAppStore.setState({ currentNamespace: "all" });
    data.deployments = [
      deploy("shop", "api"),
      deploy("shop", "checkout", {}, 0),
      deploy("shop", "web-podinfo", { labels: { "helm.sh/chart": "podinfo-6.7.0" }, annotations: { "meta.helm.sh/release-name": "web" } }),
      deploy("kube-system", "coredns"),
    ];
    data.pods = [];
    data.hpas = [];
    data.pdbs = [];
    errors.deployments = undefined;
    problems.value = undefined;
  });

  it("takes health and the problem from the server once it answers", () => {
    problems.value = { data: [
      { group: "apps", version: "v1", resource: "deployments", kind: "Deployment", namespace: "shop", name: "api", uid: "u1", count: 1,
        summary: { tone: "error", state: "Degraded", problem: "Unavailable" } },
    ] };
    renderPage();
    // api is down by the server's reading, checkout (0 ready) isn't listed by it.
    expect(names()).toEqual(["api", "checkout", "web"]);
    expect(screen.getByText("Unavailable")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "1 needs attention" })).toBeInTheDocument();
  });

  // As the kinds' lists sort Age: newest first on the first press, unknown last.
  it("sorts by age newest first, as the lists of a kind do", () => {
    data.deployments = [
      deploy("shop", "old", { creationTimestamp: "2026-01-01T00:00:00Z" }),
      deploy("shop", "unknown"),
      deploy("shop", "new", { creationTimestamp: "2026-10-01T00:00:00Z" }),
    ];
    renderPage();
    fireEvent.click(within(screen.getByRole("columnheader", { name: /^Age/ })).getByRole("button"));
    expect(names()).toEqual(["new", "old", "unknown"]);
  });

  it("lists what needs attention first and leaves out system namespaces", () => {
    renderPage();
    expect(names()).toEqual(["checkout", "api", "web"]);
    expect(screen.getByRole("button", { name: "1 in system namespaces hidden" })).toBeInTheDocument();
  });

  it("shows only problems, and system namespaces, when asked", () => {
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "1 needs attention" }));
    expect(names()).toEqual(["checkout"]);
    fireEvent.click(screen.getByRole("button", { name: "1 needs attention" }));
    fireEvent.click(screen.getByRole("button", { name: "1 in system namespaces hidden" }));
    expect(names()).toContain("coredns");
  });

  it("counts a problem with an application's autoscaler or disruption budget as its own", () => {
    data.hpas = [{ metadata: { namespace: "shop", name: "api" }, spec: { scaleTargetRef: { kind: "Deployment", name: "api" } } }];
    data.pdbs = [{ metadata: { namespace: "shop", name: "web-pdb" }, spec: { selector: { matchLabels: { app: "web-podinfo" } } } }];
    problems.value = { data: [
      { group: "autoscaling", version: "v2", resource: "horizontalpodautoscalers", kind: "HorizontalPodAutoscaler", namespace: "shop", name: "api", uid: "h1", count: 1,
        summary: { tone: "error", state: "Degraded", problem: "HPAUnable" } },
      { group: "policy", version: "v1", resource: "poddisruptionbudgets", kind: "PodDisruptionBudget", namespace: "shop", name: "web-pdb", uid: "p1", count: 1,
        summary: { tone: "warn", state: "Active", problem: "PDBBlocking" } },
    ] };
    renderPage();
    expect(names()).toEqual(["api", "web", "checkout"]);
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("Can't scale · HorizontalPodAutoscaler api");
    expect(rows[0]).toHaveClass("kg-list-row-attention");
    expect(rows[1]).toHaveTextContent("Blocks evictions · PodDisruptionBudget web-pdb");
    expect(screen.getByRole("button", { name: "2 need attention" })).toBeInTheDocument();
  });

  it("names a Helm application's chart, to tell it from a workload of the same name", () => {
    data.deployments = [...data.deployments!, deploy("shop", "web")];
    renderPage();
    const webs = screen.getAllByRole("row").slice(1).filter((r) => r.querySelector(".font-mono")?.textContent === "web");
    expect(webs).toHaveLength(2);
    const [helm, plain] = webs[0]!.textContent?.includes("Helm release") ? [webs[0]!, webs[1]!] : [webs[1]!, webs[0]!];
    expect(within(helm).getByTitle("Helm chart podinfo-6.7.0")).toHaveTextContent("Chartpodinfo");
    expect(within(plain).queryByTitle(/Helm chart/)).toBeNull();
  });

  it("says in one sentence that the workloads couldn't be listed, and why", () => {
    const refused = Object.assign(new Error("deployments.apps is forbidden"), { status: 403 });
    errors.deployments = refused;
    useAppStore.setState({ currentNamespace: "shop" });
    const { unmount } = renderPage();
    expect(screen.getByRole("heading", { name: "You don't have access to the workloads in shop" })).toBeInTheDocument();
    expect(screen.queryByText(/Access denied to/)).toBeNull();
    unmount();

    useAppStore.setState({ currentNamespace: "all" });
    const { unmount: unmountAll } = renderPage();
    expect(screen.getByRole("heading", { name: "You don't have access to the workloads in all namespaces" })).toBeInTheDocument();
    unmountAll();

    errors.deployments = Object.assign(new Error("the label selector is invalid"), { status: 400 });
    renderPage();
    expect(screen.getByRole("heading", { name: "Couldn't load the workloads" })).toBeInTheDocument();
    expect(screen.getByText("the label selector is invalid")).toBeInTheDocument();
  });

  it("links a Helm application to its release", () => {
    renderPage();
    expect(screen.getByRole("link", { name: "Helm release web" })).toHaveAttribute("href", "/apps?tab=helm&release=shop%2Fweb");
  });

  it("links each application to its page, keeping a Helm release apart", () => {
    renderPage();
    const checkout = screen.getAllByRole("row").find((r) => r.textContent?.includes("checkout"))!;
    expect(within(checkout).getByRole("link", { name: "checkout" })).toHaveAttribute("href", "/apps/shop/checkout");
    const helm = screen.getAllByRole("row").find((r) => r.textContent?.includes("Helm release web"))!;
    expect(within(helm).getByRole("link", { name: "web" })).toHaveAttribute("href", "/apps/shop/web?source=helm");
  });

  // The filter was the table's own state: Back from an application emptied it.
  it("keeps its filter when Back returns to it", async () => {
    const router = createMemoryRouter([
      { path: "/apps", element: <ApplicationsPage /> },
      { path: "/apps/:namespace/:name", element: <AppAt /> },
    ], { initialEntries: ["/apps"] });
    render(<RouterProvider router={router} />);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "check" } });
    await waitFor(() => expect(router.state.location.search).toBe("?q=check"));
    fireEvent.click(screen.getAllByRole("row").find((r) => r.textContent?.includes("checkout"))!.querySelector("[data-row-link]")!);
    expect(screen.getByText("page of shop/checkout")).toBeInTheDocument();

    await act(() => router.navigate(-1));
    expect(screen.getByRole("searchbox")).toHaveValue("check");
    expect(screen.getAllByRole("row").filter((r) => r.textContent?.includes("web"))).toHaveLength(0);
  });

  it("opens an application's page from anywhere on its row", () => {
    render(
      <MemoryRouter initialEntries={["/apps"]}>
        <Routes>
          <Route path="/apps" element={<ApplicationsPage />} />
          <Route path="/apps/:namespace/:name" element={<AppAt />} />
        </Routes>
      </MemoryRouter>,
    );
    // The row's link lies under its cells, so a click anywhere but a cell's own link lands on it.
    const row = screen.getAllByRole("row").find((r) => r.textContent?.includes("checkout"))!;
    const link = row.querySelector<HTMLAnchorElement>("[data-row-link]")!;
    expect(link).toHaveAttribute("href", "/apps/shop/checkout");
    fireEvent.click(link);
    expect(screen.getByText("page of shop/checkout")).toBeInTheDocument();
  });
});
