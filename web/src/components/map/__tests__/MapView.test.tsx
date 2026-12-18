// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as PanZoomModule from "@/components/kg-canvas/usePanZoom";
import { shopGraph } from "@/lib/map/__tests__/fixture";
import type { MapGraph } from "@/lib/map/types";

const { state, confirm } = vi.hoisted(() => ({ state: { graph: undefined as MapGraph | undefined, pane: false, asked: [] as string[], placeholder: false, fitKeys: [] as (string | undefined)[] }, confirm: vi.fn() }));
vi.mock("@/components/dialogs/ConfirmDialog", async (orig) => ({ ...(await orig<object>()), confirm }));
// As the server does: with problemsOnly it sends only the problem chains.
vi.mock("@/hooks/cluster/useGraph", async () => {
  const { keepChains, problemChains } = await import("@/lib/map/chains");
  const served = (problemsOnly: boolean) => (state.graph && problemsOnly ? keepChains(state.graph, problemChains(state.graph)) : state.graph);
  return {
    useGraph: (ns: string, groupBy: string, problemsOnly: boolean, enabled = true) => {
      if (enabled) state.asked.push(`${ns}|${groupBy}|${problemsOnly}`);
      return { data: enabled ? served(problemsOnly) : undefined, isPlaceholderData: state.placeholder, error: null, refetch: () => {} };
    },
    useGraphs: (namespaces: readonly string[], groupBy: string, problemsOnly: boolean) => {
      if (namespaces.length) state.asked.push(`${namespaces.join(",")}|${groupBy}|${problemsOnly}`);
      return { data: namespaces.length ? served(problemsOnly) : undefined, error: null, refetch: () => {} };
    },
  };
});
vi.mock("@/hooks/kube-query/resource-hooks", async (orig) => ({ ...(await orig<object>()), useAPIGroups: () => ({ data: undefined }) }));
vi.mock("@/components/kg-canvas/usePanZoom", async (orig) => {
  const real = await orig<typeof PanZoomModule>();
  return { ...real, usePanZoom: (opts: Parameters<typeof real.usePanZoom>[0]) => { state.fitKeys.push(opts?.fitKey); return real.usePanZoom(opts); } };
});
vi.mock("@/hooks/ui/useMediaQuery", async (orig) => ({ ...(await orig<object>()), useDetailPaneEnabled: () => state.pane }));
vi.mock("@/components/resource-list/DetailPane", () => ({
  DetailPane: ({ kind, name, tabParam }: { kind: { kind: string }; name: string; tabParam?: string }) => <aside aria-label="pane">{`${kind.kind} ${name} ${tabParam}`}</aside>,
  PaneSplitter: () => null,
  usePaneWidth: () => [46, () => {}],
}));

import { setLeaveGuard } from "@/lib/leave-guard";

import { MapView } from "../MapView";

function Where() {
  const { search } = useLocation();
  return <output data-testid="where">{search}</output>;
}

function renderMap(url = "/apps?tab=map", props: Partial<Parameters<typeof MapView>[0]> = {}) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <MapView namespace="" scopeLabel="all namespaces" {...props} />
      <Where />
    </MemoryRouter>,
  );
}

const drawn = () => [...document.querySelectorAll("[data-map-node]")].map((el) => el.getAttribute("data-map-node"));

beforeEach(() => {
  state.graph = shopGraph();
  state.pane = false;
  state.asked = [];
  state.placeholder = false;
  state.fitKeys = [];
});

describe("MapView", () => {
  it("draws the map with the reasons along the broken chain", () => {
    renderMap();
    const canvas = screen.getByRole("application", { name: "Map of all namespaces" });
    expect(canvas).toHaveAccessibleDescription(/Arrow keys move the map/);
    expect(drawn()).toHaveLength(shopGraph().nodes.length);
    const labels = [...document.querySelectorAll(".kg-map-label text")].map((t) => t.textContent);
    expect(labels).toEqual(expect.arrayContaining(["No ready endpoints", "Crash-looping"]));
    expect(screen.getByRole("button", { name: /Only problems/ })).toHaveTextContent("4");
    expect(state.asked[0]).toBe("|namespace|false");
  });

  // Fitted to the map shown while the next loaded, the view stayed so when the next one came.
  it("fits the view to a new map once it comes, not to the one shown while it loads", () => {
    state.placeholder = true;
    const { rerender } = renderMap("/apps?tab=map&group=app");
    expect(state.fitKeys.at(-1)).toBeUndefined();
    state.placeholder = false;
    rerender(<MemoryRouter initialEntries={["/apps?tab=map&group=app"]}><MapView namespace="" scopeLabel="all namespaces" /><Where /></MemoryRouter>);
    expect(state.fitKeys.at(-1)).toBe("|app|false|");
  });

  it("keeps only the problem chains", async () => {
    renderMap();
    await userEvent.click(screen.getByRole("button", { name: /Only problems/ }));
    expect(screen.getByRole("button", { name: /Only problems/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("where")).toHaveTextContent("problems=1");
    expect(drawn()).not.toContain("Deployment/shop/web");
    expect(drawn()).toContain("Ingress/shop/notify");
    expect(state.asked.at(-1)).toBe("|namespace|true");
  });

  it("goes from problem to problem with ] and says where it is", () => {
    renderMap();
    const canvas = screen.getByRole("application");
    fireEvent.keyDown(canvas, { key: "]" });
    expect(document.querySelector(".kg-map-node.is-active")?.getAttribute("data-map-node")).toBe("Service/shop/notification-svc");
    expect(screen.getByRole("button", { name: "Next problem" }).parentElement).toHaveTextContent("1 of 4");
    fireEvent.keyDown(canvas, { key: "]" });
    expect(document.querySelector(".kg-map-node.is-active")?.getAttribute("data-map-node")).toBe("Deployment/shop/notify");
    expect(document.querySelector("[aria-live=polite]")).toHaveTextContent(/notify, Deployment, Crash-looping/);
  });

  it("opens a picked object in a card when there is no room for the pane", async () => {
    renderMap();
    const node = document.querySelector('[data-map-node="Service/shop/notification-svc"]')!;
    fireEvent.click(node);
    const card = screen.getByRole("region", { name: /notification-svc, Service, No ready endpoints/ });
    expect(within(card).getByRole("link", { name: /Open/ })).toHaveAttribute("href", "/resources/services/shop/notification-svc");
    await userEvent.click(within(card).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("region", { name: /notification-svc/ })).not.toBeInTheDocument();
  });

  it("opens a picked object in the lists' pane, its tabs in their own parameter", () => {
    state.pane = true;
    renderMap();
    fireEvent.click(document.querySelector('[data-map-node="Deployment/shop/notify"]')!);
    expect(screen.getByRole("complementary", { name: "pane" })).toHaveTextContent("Deployment notify pane");
    expect(screen.getByTestId("where").textContent).toContain(`sel=${encodeURIComponent("Deployment/shop/notify")}`);
    expect(screen.getByTestId("where").textContent).toContain("tab=map");
  });

  it("finds an object and takes the map to it", async () => {
    renderMap();
    const search = screen.getByRole("combobox", { name: "Find on the map" });
    await userEvent.type(search, "db");
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(expect.arrayContaining([expect.stringContaining("db-creds"), expect.stringContaining("db-0")]));
    // What doesn't match is dimmed.
    expect(document.querySelector('[data-map-node="Ingress/shop/web"]')).toHaveClass("is-dim");
    await userEvent.keyboard("{ArrowDown}{Enter}");
    expect(document.querySelector(".kg-map-node.is-active")).not.toBeNull();
  });

  it("shows the same map as a tree the keyboard can walk", async () => {
    renderMap("/apps?tab=map&mode=list");
    const tree = screen.getByRole("tree", { name: "Map of all namespaces" });
    const items = within(tree).getAllByRole("treeitem");
    expect(items[0]).toHaveTextContent("shop");
    expect(items[1]).toHaveTextContent("notify");
    expect(items[1]).toHaveAttribute("aria-level", "2");
    items[0]!.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(items[1]);
    await userEvent.keyboard("{ArrowRight}");
    expect(document.activeElement).toHaveTextContent(/routes to.*notification-svc.*No ready endpoints/);
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("region", { name: /notification-svc, Service/ })).toBeInTheDocument();
    await userEvent.keyboard("{Home}{ArrowLeft}");
    expect(within(tree).getAllByRole("treeitem").length).toBeLessThan(items.length);
  });

  it("maps one application without lanes or grouping", () => {
    renderMap("/apps/shop/web?tab=map", { namespace: "shop", grouping: false, scopeLabel: "web", include: (n) => ["Deployment/shop/web", "Service/shop/web", "Pod/shop/web-a"].includes(n.id) });
    expect(screen.queryByRole("combobox", { name: "Group by" })).not.toBeInTheDocument();
    expect(document.querySelectorAll(".kg-map-lane")).toHaveLength(0);
    expect(drawn().sort()).toEqual(["ConfigMap/shop/app-config", "Deployment/shop/web", "Ingress/shop/web", "Pod/shop/web-a", "Secret/shop/db-creds", "Service/shop/web"]);
  });

  it("maps several namespaces as one, a lane each, for a project", () => {
    renderMap("/projects/shop?tab=map", { namespace: "", namespaces: ["shop", "shop-db"], scopeLabel: "shop" });
    // The one map asked for is of both namespaces, never of every one.
    expect(new Set(state.asked)).toEqual(new Set(["shop,shop-db|namespace|false"]));
    expect(screen.getByRole("combobox", { name: "Group by" })).toHaveValue("namespace");
    expect(drawn().length).toBeGreaterThan(0);
  });

  it("says when there is nothing to map, or no problems", async () => {
    state.graph = { ...shopGraph(), nodes: shopGraph().nodes.filter((n) => !n.problem), edges: [] };
    renderMap("/apps?tab=map&problems=1");
    expect(screen.getByText("No problems in all namespaces")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show everything" }));
    expect(drawn().length).toBeGreaterThan(0);
  });
});

/** Unsaved work in the pane (lib/leave-guard) asks before another object takes its place or it closes. */
describe("MapView with unsaved work in the pane", () => {
  afterEach(() => {
    setLeaveGuard("edits", null);
    confirm.mockReset();
  });
  const node = (id: string) => document.querySelector(`[data-map-node="${id}"]`)!;

  it("asks before another object takes the pane's place or Esc closes it, and stays when told to", async () => {
    state.pane = true;
    renderMap();
    fireEvent.click(node("Deployment/shop/notify"));
    setLeaveGuard("edits", {
      page: "pane", tab: "yaml",
      ask: { title: "Discard your YAML edits?", description: "", confirmLabel: "Discard edits", cancelLabel: "Keep editing" },
    });
    confirm.mockResolvedValue(false);
    fireEvent.click(node("Service/shop/notification-svc"));
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Discard your YAML edits?" }));
    await vi.waitFor(() => expect(node("Deployment/shop/notify")).toHaveClass("is-active"));
    expect(screen.getByRole("complementary", { name: "pane" })).toHaveTextContent("Deployment notify");

    fireEvent.keyDown(screen.getByRole("application"), { key: "Escape" });
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("complementary", { name: "pane" })).toHaveTextContent("Deployment notify");

    confirm.mockResolvedValue(true);
    fireEvent.click(node("Service/shop/notification-svc"));
    await vi.waitFor(() => expect(screen.getByRole("complementary", { name: "pane" })).toHaveTextContent("Service notification-svc"));
  });
});
