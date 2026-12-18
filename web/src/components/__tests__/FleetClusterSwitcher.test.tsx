// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ClusterProblems } from "@/hooks/cluster/useProblems";
import type { ClusterHealthSummary, KubeContext } from "@/types/cluster";

const mocks = vi.hoisted(() => ({
  current: "colima",
  pinned: [] as string[],
  recent: [] as string[],
  listClusters: [] as string[],
  contexts: [] as KubeContext[],
  fleet: [] as ClusterHealthSummary[],
  problems: undefined as ClusterProblems[] | undefined,
  useFleetHealth: vi.fn(),
  useClustersProblems: vi.fn(),
  useContexts: vi.fn(),
  refetchContexts: vi.fn(() => Promise.resolve()),
  switchTo: vi.fn(),
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize: (i: number) => number }) => ({
    getTotalSize: () => count * 52,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ key: String(index), index, size: estimateSize(index), start: index * 52 })),
    scrollToIndex: vi.fn(),
  }),
}));
vi.mock("@/hooks/useFocusTrap", () => ({ useFocusTrap: () => ({ current: null }) }));
vi.mock("@/hooks/kube-query", () => ({
  useContexts: (opts?: { enabled?: boolean }) => mocks.useContexts(opts) ?? { data: mocks.contexts, isLoading: false, refetch: mocks.refetchContexts },
}));
vi.mock("@/components/fleet/useFleetData", () => ({
  useFleetHealth: (enabled?: boolean) => mocks.useFleetHealth(enabled) ?? { data: { clusters: mocks.fleet } },
}));
vi.mock("@/hooks/cluster/useProblems", () => ({
  useClustersProblems: (enabled?: boolean) => mocks.useClustersProblems(enabled) ?? { data: mocks.problems },
}));
vi.mock("@/hooks/cluster/useSwitchContext", () => ({
  useSwitchContext: () => ({ switchTo: mocks.switchTo, switching: null }),
}));
vi.mock("@/stores/appStore", () => ({
  useAppStore: (select: (s: { currentContext: string }) => unknown) => select({ currentContext: mocks.current }),
}));

import { getDemoResponse } from "@/lib/demo-data";
import { changeDialogOpen } from "@/lib/key-scope";
import { useFleetStore } from "@/stores/fleetStore";

import { FleetClusterSwitcher } from "../cluster/FleetClusterSwitcher";

const ctx = (name: string, authInfoType = "token"): KubeContext => ({ name, cluster: name, isCurrent: name === mocks.current, authInfoType });
const health = (context: string, extra: Partial<ClusterHealthSummary>): ClusterHealthSummary => ({
  context, status: "healthy", provider: "", nodeCount: 0, podCount: 0, warningCount: 0, crashLoopCount: 0, lastChecked: "", ...extra,
});

/** colima answers with problems, mk doesn't answer, as on the test machine; the rest cover the other states. */
function setFleet() {
  mocks.contexts = [ctx("colima", "certificate"), ctx("mk"), ctx("eks-prod", "aws-exec"), ctx("aks-corp", "azure-exec"), ctx("new-one"), ctx("plain")];
  mocks.fleet = [
    health("colima", { status: "warning", provider: "k3s", version: "v1.35.0+k3s1", nodeCount: 1, readyNodeCount: 1 }),
    health("mk", { status: "unreachable", error: "API server unreachable" }),
    health("eks-prod", { provider: "eks", version: "v1.32.4-eks-1234abc", nodeCount: 3, readyNodeCount: 3 }),
    health("aks-corp", { status: "unknown", provider: "aks", error: "not checked until opened: its credential plugin may start a login" }),
    health("plain", { provider: "unknown", version: "v1.31.0" }),
  ];
  mocks.problems = [
    { context: "colima", reachable: true, counts: { error: 4, warn: 1 }, problems: [] },
    { context: "mk", reachable: false, error: "the cluster didn't answer", counts: { error: 0, warn: 0 }, problems: [] },
    { context: "eks-prod", reachable: true, counts: { error: 0, warn: 0 }, problems: [] },
    { context: "aks-corp", reachable: false, error: "not signed in yet", counts: { error: 0, warn: 0 }, problems: [] },
    { context: "plain", reachable: true, counts: { error: 0, warn: 2 }, problems: [] },
  ];
}

function renderSwitcher(onClose = vi.fn(), open = true) {
  useFleetStore.setState({ pinnedClusters: mocks.pinned, recentClusters: mocks.recent, listClusters: mocks.listClusters });
  const trigger = document.createElement("button");
  trigger.getBoundingClientRect = () => ({ x: 100, y: 20, width: 180, height: 28, top: 20, right: 280, bottom: 48, left: 100, toJSON: () => ({}) });
  render(
    <MemoryRouter>
      <FleetClusterSwitcher open={open} onClose={onClose} triggerRef={{ current: trigger }} />
    </MemoryRouter>,
  );
  return onClose;
}

/** A cluster's option; its name starts with the cluster's. */
const option = (name: string) => screen.getByRole("option", { name: new RegExp(`^${name}(,|$)`) });
const dot = (name: string) => option(name).querySelector("[aria-hidden=true]")!;
const names = () => screen.queryAllByRole("option").map((o) => (o.getAttribute("aria-label") ?? "").split(",")[0] ?? "");
const key = (k: string) => fireEvent.keyDown(window, { key: k });

describe("FleetClusterSwitcher", () => {
  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    mocks.current = "colima";
    mocks.pinned = [];
    mocks.recent = [];
    mocks.listClusters = [];
    mocks.useFleetHealth.mockReset();
    mocks.useClustersProblems.mockReset();
    mocks.useContexts.mockReset();
    mocks.refetchContexts.mockClear();
    mocks.switchTo.mockReset().mockResolvedValue(true);
    setFleet();
  });

  it("says how each cluster is, as the Clusters page does", () => {
    renderSwitcher();
    const colima = option("colima");
    expect(colima).toHaveAccessibleName("colima, Current, 4 errors, 1 warning, k3s, 1.35.0");
    expect(colima).toHaveTextContent("4 errors, 1 warning · k3s · 1.35.0");
    expect(colima).toHaveAttribute("aria-selected", "true");
    expect(dot("colima")).toHaveClass("bg-status-error");
    expect(within(colima).getByText(/^4 errors/)).toHaveClass("text-status-error");
    expect(within(colima).getByText("1 warning")).toHaveClass("text-status-warning");

    expect(option("eks-prod")).toHaveTextContent("Healthy · EKS · 1.32.4");
    expect(option("eks-prod")).toHaveAttribute("aria-selected", "false");
    expect(dot("eks-prod")).toHaveClass("bg-status-success");

    // No answer, so no version or provider; the row says what to do, not only its title,
    // which touch and the keyboard never show.
    const next = "Check that the cluster is running and reachable from here (network, VPN), or remove the context.";
    expect(option("mk")).toHaveAccessibleName(`mk, The API server didn't answer., ${next}`);
    expect(option("mk")).toHaveTextContent(`mk The API server didn't answer. ${next}`);
    expect(option("mk")).toHaveAttribute("title", expect.stringMatching(/running and reachable from here/));
    expect(dot("mk")).toHaveClass("bg-content-tertiary");

    expect(option("aks-corp")).toHaveAccessibleName("aks-corp, Not signed in");
    expect(dot("aks-corp")).toHaveClass("border-content-tertiary");

    // In the kubeconfig, but neither check has answered for it yet.
    expect(option("new-one")).toHaveAccessibleName("new-one, Checking…");
    expect(dot("new-one")).toHaveClass("animate-pulse");

    // An unknown provider is left out, not called "Other" or "K8s".
    expect(option("plain")).toHaveAccessibleName("plain, 2 warnings, 1.31.0");
    expect(option("plain")).toHaveTextContent(/^plain 2 warnings · 1\.31\.0$/);
    expect(dot("plain")).toHaveClass("bg-status-warning");
    expect(document.body.textContent).not.toMatch(/\bOther\b|\bK8s\b|Unknown/);

    expect(screen.getByRole("status")).toHaveTextContent("6 clusters");
    expect(screen.getByRole("dialog", { name: /Switch cluster context/i })).toHaveStyle({ left: "100px" });
  });

  it("shows Checking… for every cluster until the problems check answers", () => {
    mocks.problems = undefined;
    renderSwitcher();
    expect(option("eks-prod")).toHaveTextContent("Checking… · EKS · 1.32.4");
    // Fleet health already knows mk doesn't answer.
    expect(option("mk")).toHaveTextContent("The API server didn't answer.");
  });

  it("shows the name Headlamp gave a cluster, with its context", () => {
    mocks.contexts = mocks.contexts.map((c) => (c.name === "eks-prod" ? { ...c, displayName: "Shop EU" } : c));
    renderSwitcher();
    // The name has what the row shows, in its order (WCAG 2.5.3).
    const eks = screen.getByRole("option", { name: /^Shop EU eks-prod,/ });
    expect(eks).toHaveTextContent(/^Shop EU eks-prod/);
  });

  it("asks the server only while open", () => {
    renderSwitcher();
    // The rows read the same list for the names to show.
    expect(mocks.useContexts).toHaveBeenCalledWith({ enabled: true });
    expect(mocks.useFleetHealth).toHaveBeenLastCalledWith(true);
    expect(mocks.useClustersProblems).toHaveBeenLastCalledWith(true);
  });

  // A context added with kubectl or a cloud CLI showed only after the list
  // went stale (30 s, or the 2 min poll); k9s's :ctx reads the kubeconfig as
  // it opens. Opening asks again: the server reads the file each time.
  it("asks for the contexts again each time it opens", () => {
    const trigger = { current: document.createElement("button") };
    const { rerender } = render(<MemoryRouter><FleetClusterSwitcher open={false} onClose={vi.fn()} triggerRef={trigger} /></MemoryRouter>);
    expect(mocks.refetchContexts).not.toHaveBeenCalled();
    rerender(<MemoryRouter><FleetClusterSwitcher open onClose={vi.fn()} triggerRef={trigger} /></MemoryRouter>);
    expect(mocks.refetchContexts).toHaveBeenCalledTimes(1);
  });

  it("asks nothing while closed", () => {
    renderSwitcher(vi.fn(), false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.useFleetHealth).toHaveBeenLastCalledWith(false);
    expect(mocks.useClustersProblems).toHaveBeenLastCalledWith(false);
  });

  it("lists pinned clusters first under their own heading", () => {
    mocks.pinned = ["plain", "mk"];
    renderSwitcher();
    expect(names()).toEqual(["mk", "plain", "aks-corp", "colima", "eks-prod", "new-one"]);
    expect(screen.getByText("Pinned")).toBeInTheDocument();
    expect(screen.getByText("Other clusters")).toBeInTheDocument();
    // The pin is an icon: Pinned comes after what the row shows in words.
    expect(option("mk")).toHaveAccessibleName(/^mk, The API server didn't answer\., Check that .*, Pinned$/);
  });

  it("has no headings when there is only one group", () => {
    // A short list keeps its order but for the cluster to go back to: the
    // other recent clusters only move up in a long one.
    mocks.recent = ["colima", "plain", "mk"];
    renderSwitcher();
    expect(screen.queryByText("Other clusters")).toBeNull();
    expect(screen.queryByText("Recent")).toBeNull();
    expect(names()).toEqual(["Back to plain", "aks-corp", "colima", "eks-prod", "mk", "new-one"]);
  });

  // kubectx - goes back to the last cluster; here Recent showed only from eight clusters on.
  it("puts Back to the cluster switched from last first, once, and Enter on opening goes there", async () => {
    // gone has left the kubeconfig.
    mocks.recent = ["colima", "gone", "eks-prod", "mk"];
    const onClose = renderSwitcher();
    const back = screen.getAllByRole("option")[0]!;
    // eks-prod reads as production from its name, so it says so here too.
    expect(back).toHaveTextContent(/^Back to eks-prod Production Healthy · EKS · 1\.32\.4$/);
    expect(back).toHaveAccessibleName(/^Back to eks-prod, Production, Healthy, /);
    expect(back).toHaveAttribute("aria-selected", "false");
    expect(names().filter((n) => n.includes("eks-prod"))).toEqual(["Back to eks-prod"]);
    key("Enter");
    expect(mocks.switchTo).toHaveBeenCalledWith("eks-prod");
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("leaves Back to out while searching or picking, and when no other cluster was used", () => {
    mocks.recent = ["eks-prod", "colima"];
    renderSwitcher();
    expect(names()[0]).toBe("Back to eks-prod");
    const search = screen.getByRole("combobox", { name: "Search clusters" });
    fireEvent.change(search, { target: { value: "eks" } });
    expect(names()).toEqual(["eks-prod"]);
    fireEvent.change(search, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Choose clusters" }));
    expect(names()).not.toContain("Back to eks-prod");
    expect(names()).toContain("eks-prod");
  });

  it("has no Back to with only the current cluster in the recent ones", () => {
    mocks.recent = ["colima", "gone"];
    renderSwitcher();
    expect(names().some((n) => n.startsWith("Back to"))).toBe(false);
  });

  it("puts recent clusters after the pinned ones in a long list", () => {
    mocks.contexts = [...mocks.contexts, ...["c1", "c2", "c3"].map((n) => ctx(n))];
    mocks.pinned = ["plain"];
    // colima, the current one, was switched to from eks-prod, which is Back to.
    mocks.recent = ["colima", "eks-prod", "mk", "gone"];
    renderSwitcher();
    expect(names().slice(0, 5)).toEqual(["Back to eks-prod", "plain", "colima", "mk", "aks-corp"]);
    expect(screen.getByText("Recent")).toBeInTheDocument();
  });

  it("filters by name, provider or state, as the Clusters page does", () => {
    renderSwitcher();
    const search = screen.getByRole("combobox", { name: "Search clusters" });
    fireEvent.change(search, { target: { value: "eks" } });
    expect(names()).toEqual(["eks-prod"]);
    // Letters in order also match a name.
    fireEvent.change(search, { target: { value: "nwon" } });
    expect(names()).toEqual(["new-one"]);
    fireEvent.change(search, { target: { value: "unreachable" } });
    expect(names()).toEqual(["aks-corp", "mk"]);
    expect(screen.getByRole("status")).toHaveTextContent("2 of 6 clusters");
    fireEvent.change(search, { target: { value: "zzz" } });
    expect(screen.getByText("No cluster matches “zzz”.")).toBeInTheDocument();
  });

  it("shows the state filters only in a long list", () => {
    renderSwitcher();
    expect(screen.queryByRole("button", { name: /with problems/ })).toBeNull();
  });

  it("filters a long list by state with one click", () => {
    mocks.contexts = [...mocks.contexts, ...["c1", "c2", "c3"].map((n) => ctx(n))];
    renderSwitcher();
    fireEvent.click(screen.getByRole("button", { name: "2 with problems" }));
    expect(names()).toEqual(["colima", "plain"]);
    expect(screen.getByRole("combobox", { name: "Search clusters" })).toHaveValue("problems");
    fireEvent.click(screen.getByRole("button", { name: "2 unreachable" }));
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  });

  it("moves with the arrow keys and switches with Enter", async () => {
    const onClose = renderSwitcher();
    // The first cluster, aks-corp, has focus; then colima, eks-prod, mk, and back.
    for (const k of ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp"]) key(k);
    expect(option("eks-prod")).toHaveClass("bg-surface-inset");
    key("Enter");
    expect(mocks.switchTo).toHaveBeenCalledWith("eks-prod");
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  // The row the arrows marked was only a background color, and Enter switched to it unheard.
  it("tells a screen reader which cluster the arrows mark, from the search box", () => {
    renderSwitcher();
    const box = screen.getByRole("combobox", { name: "Search clusters" });
    const listbox = screen.getByRole("listbox");
    expect(box).toHaveAttribute("aria-expanded", "true");
    expect(box).toHaveAttribute("aria-controls", listbox.id);
    expect(box).toHaveAttribute("aria-autocomplete", "list");
    expect(box).toHaveAttribute("aria-activedescendant", option("aks-corp").id);
    key("ArrowDown");
    expect(box).toHaveAttribute("aria-activedescendant", option("colima").id);
    expect(option("colima").id).not.toBe(option("aks-corp").id);
    // The arrows move through the options, not Tab.
    expect(option("colima")).toHaveAttribute("tabindex", "-1");
  });

  it("goes past the headings and stops at the ends", () => {
    mocks.pinned = ["plain"];
    renderSwitcher();
    expect(option("plain")).toHaveClass("bg-surface-inset");
    key("ArrowUp");
    expect(option("plain")).toHaveClass("bg-surface-inset");
    key("ArrowDown");
    expect(option("aks-corp")).toHaveClass("bg-surface-inset");
    for (let i = 0; i < 10; i++) key("ArrowDown");
    expect(option("new-one")).toHaveClass("bg-surface-inset");
  });

  it("switches to a clicked cluster and closes", async () => {
    const onClose = renderSwitcher();
    fireEvent.click(option("eks-prod"));
    expect(mocks.switchTo).toHaveBeenCalledWith("eks-prod");
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("stays open when the switch fails", async () => {
    mocks.switchTo.mockResolvedValue(false);
    const onClose = renderSwitcher();
    fireEvent.click(option("eks-prod"));
    await waitFor(() => expect(mocks.switchTo).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
  });

  // With the palette opened over it, its keys took the palette's: Enter switched cluster, j and k never reached the box.
  it("leaves keys aimed at something outside it, such as the palette, alone", () => {
    const onClose = renderSwitcher();
    const palette = document.createElement("input");
    document.body.append(palette);
    palette.focus();
    for (const k of ["j", "k", "/", "ArrowDown", "Enter", "Escape"]) {
      expect(fireEvent.keyDown(palette, { key: k })).toBe(true);
    }
    expect(mocks.switchTo).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    palette.remove();
  });

  // ⌘K on a row moved up a row instead of opening the palette.
  it("leaves ⌘K and Ctrl+K to the palette", () => {
    renderSwitcher();
    option("colima").focus();
    expect(fireEvent.keyDown(option("colima"), { key: "k", metaKey: true })).toBe(true);
    expect(fireEvent.keyDown(option("colima"), { key: "k", ctrlKey: true })).toBe(true);
    expect(option("aks-corp")).toHaveClass("bg-surface-inset");
  });

  it("just closes for the current cluster, and on Escape", () => {
    const onClose = renderSwitcher();
    fireEvent.click(option("colima"));
    expect(mocks.switchTo).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    key("Escape");
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  // On a phone it fills the screen as a modal dialog, which only picks a cluster: the palette may open over it.
  it("on a phone is a modal dialog that holds no change", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    renderSwitcher();
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-modal", "true");
    expect(changeDialogOpen()).toBe(false);
  });

  it("links to the Clusters page", () => {
    const onClose = renderSwitcher();
    const link = screen.getByRole("link", { name: "All clusters" });
    expect(link).toHaveAttribute("href", "/clusters");
    fireEvent.click(link);
    expect(onClose).toHaveBeenCalled();
  });

  it("marks the current cluster, without an environment color that reads like health", () => {
    mocks.current = "eks-prod";
    renderSwitcher();
    expect(option("eks-prod")).toHaveAttribute("aria-selected", "true");
    expect(option("eks-prod").style.borderLeftColor).toBe("");
  });

  it("gives the demo clusters sensible rows", () => {
    mocks.current = "shopkube-prod-us-east-1";
    mocks.contexts = getDemoResponse<{ data: KubeContext[] }>("/api/v1/contexts").data;
    mocks.fleet = getDemoResponse<{ data: { clusters: ClusterHealthSummary[] } }>("/api/v1/fleet/health").data.clusters;
    mocks.problems = getDemoResponse<ClusterProblems[]>("/api/v1/contexts/problems");
    renderSwitcher();
    const states = Object.fromEntries(screen.getAllByRole("option").map((o) => [o.getAttribute("aria-label")!.split(",")[0], o.getAttribute("data-state")]));
    expect(states).toEqual({
      "corp-aks-westeurope": "signIn",
      "shopkube-dev-local": "unreachable",
      "shopkube-prod-eu-west-1": "ok",
      "shopkube-prod-us-east-1": "error",
      "shopkube-staging-us-east-1": "error",
    });
    expect(option("shopkube-staging-us-east-1")).toHaveTextContent("1 error · EKS · 1.36.5");
    expect(option("shopkube-prod-eu-west-1")).toHaveTextContent("Healthy · EKS · 1.36.6");
    expect(option("shopkube-dev-local")).toHaveTextContent("The API server didn't answer.");
  });

  describe("Show in lists", () => {
    it("picks clusters for lists without switching, with the current one always in", () => {
      const onClose = renderSwitcher();
      expect(screen.getByText("Lists show colima only")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Choose clusters" }));
      expect(screen.getByRole("listbox", { name: "Clusters to show in lists" })).toHaveAttribute("aria-multiselectable", "true");
      expect(option("colima")).toHaveAttribute("aria-selected", "true");
      expect(option("colima")).toHaveAttribute("aria-disabled", "true");
      expect(option("eks-prod")).toHaveAttribute("aria-selected", "false");

      fireEvent.click(option("eks-prod"));
      expect(mocks.switchTo).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(useFleetStore.getState().listClusters).toEqual(["colima", "eks-prod"]);
      expect(option("eks-prod")).toHaveAttribute("aria-selected", "true");
      expect(screen.getByText("Lists show colima, eks-prod")).toBeInTheDocument();

      // The current cluster can't be left out; checking another again takes it out.
      fireEvent.click(option("colima"));
      expect(useFleetStore.getState().listClusters).toEqual(["colima", "eks-prod"]);
      fireEvent.click(option("eks-prod"));
      expect(useFleetStore.getState().listClusters).toEqual([]);
    });

    it("checks with Enter, leaves picking with Escape, then switches again", async () => {
      const onClose = renderSwitcher();
      fireEvent.click(screen.getByRole("button", { name: "Choose clusters" }));
      // aks-corp, colima, then eks-prod.
      key("ArrowDown");
      key("ArrowDown");
      key("Enter");
      expect(useFleetStore.getState().listClusters).toEqual(["colima", "eks-prod"]);
      key("Escape");
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByRole("heading", { name: "Switch cluster" })).toBeInTheDocument();
      key("Enter");
      await waitFor(() => expect(mocks.switchTo).toHaveBeenCalledWith("eks-prod"));
    });

    it("lists show the current cluster only again", () => {
      mocks.listClusters = ["colima", "eks-prod", "plain"];
      renderSwitcher();
      expect(screen.getByText("Lists show colima, eks-prod, plain")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Choose clusters" }));
      fireEvent.click(screen.getByRole("button", { name: "Only colima" }));
      expect(useFleetStore.getState().listClusters).toEqual([]);
    });
  });
});
