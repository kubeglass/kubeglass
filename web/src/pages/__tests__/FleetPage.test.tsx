// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ClusterProblems } from "@/hooks/cluster/useProblems";

const mocks = vi.hoisted(() => ({
  useContexts: vi.fn(),
  useFleetHealth: vi.fn(),
  useClustersProblems: vi.fn(),
  useWhoAmI: vi.fn(),
  switchTo: vi.fn(),
  confirm: vi.fn(),
  del: vi.fn(),
  activateDemoMode: vi.fn(),
  invalidateQueries: vi.fn(),
  pinCluster: vi.fn(),
  unpinCluster: vi.fn(),
  pinned: [] as string[],
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
  // GET /contexts/{name}/diagnose for an unreachable row.
  useQuery: () => ({ data: [{ name: "dns", status: "fail", message: "DNS resolution failed for \"mk\"" }], isFetching: false, refetch: vi.fn() }),
}));
vi.mock("@/hooks/kube-query/resource-hooks", () => ({ useContexts: () => mocks.useContexts() }));
vi.mock("@/components/fleet/useFleetData", () => ({ useFleetHealth: () => mocks.useFleetHealth() }));
vi.mock("@/hooks/cluster/useProblems", async (orig) => ({ ...(await orig<object>()), useClustersProblems: () => mocks.useClustersProblems() }));
vi.mock("@/hooks/security/usePermissions", () => ({ useWhoAmI: () => mocks.useWhoAmI() }));
vi.mock("@/hooks/cluster/useSwitchContext", () => ({ useSwitchContext: () => ({ switchTo: mocks.switchTo, switching: null }) }));
vi.mock("@/components/dialogs/ConfirmDialog", () => ({ confirm: (o: unknown) => mocks.confirm(o) }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { success: vi.fn(), apiError: vi.fn() } }));
vi.mock("@/lib/api", () => ({
  activateDemoMode: () => mocks.activateDemoMode(),
  apiClient: { delete: (path: string) => mocks.del(path) },
  isDemoMode: () => false,
  P: encodeURIComponent,
}));
vi.mock("@/stores/appStore", () => ({
  selectResolvedTheme: () => "light",
  useAppStore: (select: (s: { currentContext: string }) => unknown) => select({ currentContext: "colima" }),
}));
vi.mock("@/stores/fleetStore", () => ({
  useFleetStore: (select: (s: Record<string, unknown>) => unknown) => select({
    pinnedClusters: mocks.pinned,
    pinCluster: mocks.pinCluster,
    unpinCluster: mocks.unpinCluster,
  }),
}));

import FleetPage from "@/pages/extend/FleetPage";

const contexts = [
  { name: "colima", cluster: "colima", isCurrent: true, authInfoType: "certificate" },
  { name: "eks-prod", cluster: "eks-prod", isCurrent: false, authInfoType: "aws-exec" },
  { name: "mk", cluster: "mk", isCurrent: false, authInfoType: "token" },
  { name: "aks-corp", cluster: "aks-corp", isCurrent: false, authInfoType: "azure-exec" },
];

const health = (context: string, extra: object) => ({
  context, provider: "", nodeCount: 0, readyNodeCount: 0, podCount: 0, warningCount: 0, crashLoopCount: 0, lastChecked: "", ...extra,
});

const fleet = {
  clusters: [
    health("colima", { status: "warning", provider: "k3s", version: "v1.35.0+k3s1", nodeCount: 1, readyNodeCount: 1 }),
    health("eks-prod", { status: "healthy", provider: "eks", version: "v1.32.4-eks-1234abc", nodeCount: 3, readyNodeCount: 2 }),
    health("mk", { status: "unreachable", error: "API server unreachable" }),
    health("aks-corp", { status: "unknown", error: "not checked until opened: its credential plugin may start a login" }),
  ],
};

const crashy = {
  group: "apps", version: "v1", resource: "deployments", kind: "Deployment", namespace: "shop", name: "crashy", uid: "u1", count: 1,
  summary: { tone: "error" as const, state: "CrashLoopBackOff", problem: "CrashLoop", message: "back-off 5m0s restarting failed container" },
};

const problems: ClusterProblems[] = [
  { context: "colima", reachable: true, counts: { error: 1, warn: 1 }, problems: [crashy] },
  { context: "eks-prod", reachable: true, counts: { error: 0, warn: 0 }, problems: [] },
  { context: "mk", reachable: false, error: "the cluster didn't answer", counts: { error: 0, warn: 0 }, problems: [] },
  { context: "aks-corp", reachable: false, error: "not signed in yet", counts: { error: 0, warn: 0 }, problems: [] },
];

function Where() {
  const loc = useLocation();
  return <output data-testid="where">{loc.pathname + loc.search}</output>;
}

function renderPage(path = "/clusters") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/clusters" element={<FleetPage />} />
        <Route path="*" element={null} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

/** A cluster's row; its main button is named after the cluster and its state. */
const nameButton = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name},`) });
const row = (name: string) => nameButton(name).closest("[role=row]") as HTMLElement;
const key = (k: string) => fireEvent.keyDown(document.body, { key: k });

describe("FleetPage", () => {
  beforeEach(() => {
    mocks.pinned = [];
    mocks.useContexts.mockReturnValue({ data: contexts, isLoading: false, isError: false });
    mocks.useFleetHealth.mockReturnValue({ data: fleet, isFetching: false });
    mocks.useClustersProblems.mockReturnValue({ data: problems, isFetching: false });
    mocks.useWhoAmI.mockReturnValue({ data: { user: "me", groups: [], authMode: "local", isAdmin: true } });
    mocks.confirm.mockResolvedValue(true);
    mocks.del.mockResolvedValue({});
  });

  it("lists every context with provider, version, nodes and problems", () => {
    renderPage();
    const colima = row("colima");
    expect(within(colima).getByText("Current")).toBeInTheDocument();
    expect(within(colima).getByText("k3s")).toBeInTheDocument();
    expect(within(colima).getByText("1.35.0")).toHaveAttribute("title", "v1.35.0+k3s1");
    expect(within(colima).getByRole("link", { name: /1 error, ?1 warning/ })).toHaveAttribute("href", "/?ctx=colima");
    const eks = row("eks-prod");
    expect(within(eks).getByText("EKS")).toBeInTheDocument();
    expect(within(eks).getByText("2/3")).toHaveClass("text-status-error");
    expect(within(eks).getByText("None")).toBeInTheDocument();
    // Plain text, no emoji.
    expect(document.body.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
  });

  it("says why a cluster doesn't answer and what to do", () => {
    renderPage();
    expect(within(row("mk")).getAllByText("The API server didn't answer.").length).toBeGreaterThan(0);
    expect(within(row("mk")).getAllByText(/running and reachable from here \(network, VPN\), or remove the context/).length).toBeGreaterThan(0);
    expect(within(row("aks-corp")).getAllByText(/signing in may open a login page/).length).toBeGreaterThan(0);
    expect(within(row("aks-corp")).getByRole("button", { name: "Sign in to aks-corp" })).toBeInTheDocument();
    fireEvent.click(nameButton("aks-corp"));
    expect(screen.getByText(/doesn't run this context's sign-in plugin in the background/)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Sign in to aks-corp" }).at(-1)!);
    expect(mocks.switchTo).toHaveBeenCalledWith("aks-corp");
  });

  it("tells exec-auth users to sign in again", () => {
    mocks.useClustersProblems.mockReturnValue({
      data: problems.map((p) => (p.context === "eks-prod" ? { ...p, reachable: false, error: "the cluster didn't answer" } : p)),
      isFetching: false,
    });
    renderPage();
    expect(within(row("eks-prod")).getAllByText(/sign in again with the AWS CLI/).length).toBeGreaterThan(0);
  });

  // The box showed the address's ?q, which renders behind fast typing: "staging-eu-west" became "sagu-et".
  it("keeps every letter typed in the filter, and writes the address once typing rests", () => {
    vi.useFakeTimers();
    try {
      const router = createMemoryRouter([{ path: "/clusters", element: <><FleetPage /><Where /></> }], { initialEntries: ["/clusters"] });
      render(<RouterProvider router={router} />);
      const filter = screen.getByRole("searchbox", { name: "Filter clusters" });
      let text = "";
      for (const c of "eks-prod") {
        text += c;
        fireEvent.change(filter, { target: { value: text } });
        act(() => { vi.advanceTimersByTime(10); });
      }
      expect(filter).toHaveValue("eks-prod");
      expect(screen.getByTestId("where").textContent).not.toContain("q=");
      act(() => { vi.advanceTimersByTime(200); });
      expect(screen.getByTestId("where").textContent).toContain("q=eks-prod");
      expect(filter).toHaveValue("eks-prod");
    } finally {
      vi.useRealTimers();
    }
  });

  it("filters by name, provider and state words", async () => {
    renderPage();
    const filter = screen.getByRole("searchbox", { name: "Filter clusters" });
    fireEvent.change(filter, { target: { value: "eks" } });
    expect(nameButton("eks-prod")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^colima,/ })).toBeNull();
    expect(screen.getByText("1 of 4 clusters")).toBeInTheDocument();

    fireEvent.change(filter, { target: { value: "problems" } });
    expect(nameButton("colima")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^eks-prod,/ })).toBeNull();

    fireEvent.change(filter, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "2 unreachable" }));
    expect(screen.getByRole("button", { name: "2 unreachable" })).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(screen.getByTestId("where").textContent).toContain("q=unreachable"));
    expect(screen.queryByRole("button", { name: /^colima,/ })).toBeNull();
    expect(nameButton("mk")).toBeInTheDocument();

    fireEvent.change(filter, { target: { value: "nothing-like-this" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(filter).toHaveValue("");
  });

  it("moves with j and k, switches with Enter and opens a row with o", () => {
    renderPage();
    key("j");
    expect(row("aks-corp")).toHaveAttribute("data-focused");
    key("j");
    key("j");
    expect(row("eks-prod")).toHaveAttribute("data-focused");
    key("Enter");
    expect(mocks.switchTo).toHaveBeenCalledWith("eks-prod");

    // A cluster that doesn't answer opens instead of switching.
    key("j");
    expect(row("mk")).toHaveAttribute("data-focused");
    key("Enter");
    expect(mocks.switchTo).toHaveBeenCalledTimes(1);
    expect(nameButton("mk")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument();

    key("k");
    key("k");
    expect(row("colima")).toHaveAttribute("data-focused");
    key("o");
    expect(nameButton("colima")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("link", { name: "crashy" })).toHaveAttribute("href", expect.stringContaining("ctx=colima"));
    expect(screen.getByText("Crash-looping")).toBeInTheDocument();
    key("Escape");
    expect(nameButton("colima")).toHaveAttribute("aria-expanded", "false");
  });

  // As in the resource lists: the pointer marks the row it is over, and the keys act on the row they put the cursor on.
  it("leaves the cursor where the keys put it while the pointer passes over rows", () => {
    renderPage();
    key("j");
    fireEvent.mouseMove(row("eks-prod"));
    expect(row("aks-corp")).toHaveAttribute("data-focused");
    expect(row("eks-prod")).not.toHaveAttribute("data-focused");
  });

  it("opens a row on click", () => {
    renderPage();
    fireEvent.click(nameButton("eks-prod"));
    expect(screen.getByText("Nothing needs attention in eks-prod.")).toBeInTheDocument();
    // The row's own Switch shows on hover; the open row has one too.
    fireEvent.click(screen.getAllByRole("button", { name: "Switch to eks-prod" }).at(-1)!);
    expect(mocks.switchTo).toHaveBeenCalledWith("eks-prod");
  });

  it("doesn't call a cluster healthy that it couldn't finish checking, and checks again", () => {
    mocks.useClustersProblems.mockReturnValue({
      data: problems.map((p) => (p.context === "eks-prod" ? { ...p, error: "the cluster was too slow to list everything" } : p)),
      isFetching: false,
    });
    renderPage();
    expect(within(row("eks-prod")).getByText("Couldn't finish checking")).toBeInTheDocument();
    fireEvent.click(nameButton("eks-prod"));
    expect(screen.queryByText("Nothing needs attention in eks-prod.")).toBeNull();
    expect(screen.getByText(/eks-prod was too slow to list everything/)).toBeInTheDocument();
    mocks.invalidateQueries.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(mocks.invalidateQueries).toHaveBeenCalled();
  });

  it("says it couldn't check, instead of checking forever, when the problems request fails", () => {
    mocks.useClustersProblems.mockReturnValue({ data: undefined, error: new TypeError("Failed to fetch"), isFetching: false });
    renderPage();
    expect(screen.queryByText("Checking…")).toBeNull();
    expect(within(row("eks-prod")).getByText("Couldn't check")).toBeInTheDocument();
  });

  it("pins with p and from the row", () => {
    renderPage();
    key("j");
    key("p");
    expect(mocks.pinCluster).toHaveBeenCalledWith("aks-corp");
    fireEvent.click(screen.getByRole("button", { name: "Pin mk" }));
    expect(mocks.pinCluster).toHaveBeenCalledWith("mk");
  });

  it("lists pinned clusters first", () => {
    mocks.pinned = ["mk"];
    renderPage();
    const first = screen.getAllByRole("row")[1]!;
    expect(within(first).getByRole("button", { name: /^mk,/ })).toBeInTheDocument();
    expect(within(first).getByRole("button", { name: "Unpin mk" })).toBeInTheDocument();
  });

  it("removes a context that doesn't answer after asking", async () => {
    renderPage();
    fireEvent.click(nameButton("mk"));
    fireEvent.click(screen.getByRole("button", { name: "Remove from kubeconfig" }));
    await waitFor(() => expect(mocks.del).toHaveBeenCalledWith("/api/v1/connect/clusters/mk"));
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Remove mk from your kubeconfig?", variant: "danger" }));
  });

  it("says which step of reaching an unreachable cluster fails", () => {
    renderPage();
    fireEvent.click(nameButton("mk"));
    const steps = screen.getByRole("list", { name: "Reaching mk" });
    expect(steps).toHaveTextContent("Server name");
    expect(steps).toHaveTextContent('DNS resolution failed for "mk"');
  });

  it("doesn't offer to remove contexts to users who can't change the kubeconfig", () => {
    mocks.useWhoAmI.mockReturnValue({ data: { user: "me", groups: [], authMode: "oidc", isAdmin: false } });
    renderPage();
    fireEvent.click(nameButton("mk"));
    expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove from kubeconfig" })).toBeNull();
  });

  it("offers to add a cluster or try sample data when there are none", () => {
    mocks.useContexts.mockReturnValue({ data: [], isLoading: false, isError: false });
    mocks.useFleetHealth.mockReturnValue({ data: { clusters: [] }, isFetching: false });
    mocks.useClustersProblems.mockReturnValue({ data: [], isFetching: false });
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Try sample data" }));
    expect(mocks.activateDemoMode).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Add a cluster" }));
    expect(screen.getByTestId("where").textContent).toBe("/clusters?tab=add");
  });

  it("doesn't offer to add a cluster to users who aren't KubeGlass admins", () => {
    mocks.useWhoAmI.mockReturnValue({ data: { user: "me", groups: [], authMode: "oidc", isAdmin: false } });
    mocks.useContexts.mockReturnValue({ data: [], isLoading: false, isError: false });
    mocks.useFleetHealth.mockReturnValue({ data: { clusters: [] }, isFetching: false });
    mocks.useClustersProblems.mockReturnValue({ data: [], isFetching: false });
    renderPage();
    expect(screen.getByRole("button", { name: "Try sample data" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add a cluster" })).toBeNull();
  });
});
