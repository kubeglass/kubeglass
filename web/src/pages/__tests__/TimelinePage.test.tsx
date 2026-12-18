// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ChangeEntry, ChangesQuery, PartlyCovered } from "@/hooks/observability/useChanges";
import type { TimelineEntry, TimelineSource } from "@/hooks/observability/useTimeline";
import { useAppStore } from "@/stores/appStore";

const { responsive } = vi.hoisted(() => ({ responsive: { isMobile: false } }));
vi.mock("@/hooks/ui/useIsMobile", () => ({ useIsMobile: () => responsive.isMobile }));
const { state } = vi.hoisted(() => ({
  state: { changes: [] as ChangeEntry[], since: "", automaticSince: undefined as string | undefined, unrecorded: undefined as string[] | undefined, partlyRecorded: undefined as PartlyCovered[] | undefined, queries: [] as ChangesQuery[], entries: [] as TimelineEntry[], total: undefined as number | undefined, sources: undefined as TimelineSource[] | undefined, timelineQueries: [] as Record<string, unknown>[], pods: undefined as { metadata: { name: string; namespace: string } }[] | undefined },
}));
vi.mock("@/hooks/kube-query/resource-hooks", async (orig) => ({ ...(await orig<object>()), usePods: () => ({ data: state.pods }) }));
vi.mock("@/hooks/observability/useChanges", async (orig) => ({
  ...(await orig<object>()),
  useChanges: (q: ChangesQuery) => {
    state.queries.push(q);
    return { data: { changes: state.changes, total: state.changes.length, since: state.since, automaticSince: state.automaticSince, unrecorded: state.unrecorded, partlyRecorded: state.partlyRecorded }, isLoading: false, error: null, refetch: () => {} };
  },
}));
vi.mock("@/hooks/observability/useTimeline", () => ({
  useTimeline: (q: Record<string, unknown>) => {
    state.timelineQueries.push(q);
    return { data: { entries: state.entries, total: state.total ?? state.entries.length, window: { start: "", end: "" }, changesSince: state.since, changesAutomaticSince: state.automaticSince, sources: state.sources }, isLoading: false, error: null, refetch: () => {} };
  },
}));

import { ResourceChanges } from "@/components/changes/ResourceChanges";

import TimelinePage from "../observe/TimelinePage";

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const asEntry = (c: ChangeEntry): TimelineEntry => ({
  timestamp: c.time, source: "change", severity: c.action === "deleted" ? "warning" : "info", category: "change", title: c.action, detail: "", count: 1,
  resource: { kind: c.kind, name: c.name, namespace: c.namespace ?? "" }, change: c,
});

describe("TimelinePage", () => {
  beforeEach(() => {
    responsive.isMobile = false;
    useAppStore.setState({ currentNamespace: "all" });
    state.queries = [];
    state.unrecorded = undefined;
    state.partlyRecorded = undefined;
    state.timelineQueries = [];
    state.total = undefined;
    state.since = minutesAgo(3 * 60);
    state.automaticSince = undefined;
    state.changes = [
      { id: 2, time: minutesAgo(4), action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "shop", name: "api", manager: "kubectl-set", fields: [{ path: "spec.template.spec.containers[api].image", old: "api:1.0", new: "api:1.1" }] },
      { id: 1, time: minutesAgo(30), action: "deleted", resource: "services", kind: "Service", namespace: "shop", name: "legacy" },
    ];
    state.entries = [
      asEntry(state.changes[0]!),
      { timestamp: minutesAgo(10), source: "event", severity: "warning", category: "event", title: "BackOff", detail: "Back-off restarting failed container", count: 14, actor: "kubelet", container: "api", resource: { kind: "Pod", name: "api-1", namespace: "shop" } },
      asEntry(state.changes[1]!),
    ];
  });

  // Cut at the end, every replica of a Deployment read "notification-svc-8…" alike on a phone.
  it("cuts a name in the middle on a phone, so a pod's suffix stays", () => {
    responsive.isMobile = true;
    state.entries = [{ timestamp: minutesAgo(2), source: "event", severity: "warning", category: "event", title: "BackOff", detail: "", count: 1, resource: { kind: "Pod", name: "notification-svc-8f7e6d5c4-kl012", namespace: "shop" } }];
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    const row = screen.getAllByRole("row")[1]!;
    expect(row.querySelector('[data-full="notification-svc-8f7e6d5c4-kl012"]')).toBeTruthy();
    expect(within(row).getByText("-kl012")).toBeInTheDocument();
  });

  // ?ns= would make "shop,blog" the app's namespace; ?namespaces= is the Timeline's own.
  it("shows the namespaces a link names, and can go back to the top bar's", () => {
    useAppStore.setState({ currentNamespace: "payments" });
    function Where() { return <output data-testid="where">{useLocation().search}</output>; }
    render(<MemoryRouter initialEntries={["/timeline?show=changes&namespaces=shop,blog"]}><TimelinePage /><Where /></MemoryRouter>);
    expect(state.timelineQueries.at(-1)).toMatchObject({ namespace: undefined, namespaces: ["shop", "blog"] });
    expect(state.queries.at(-1)?.namespace).toBeUndefined();
    const chip = screen.getByRole("status", { name: "Namespaces shown" });
    expect(chip).toHaveTextContent("In shop and blog");
    fireEvent.click(within(chip).getByRole("button", { name: "Show payments instead" }));
    expect(screen.getByTestId("where").textContent).toBe("?show=changes");
    expect(state.timelineQueries.at(-1)).toMatchObject({ namespace: "payments" });
    useAppStore.setState({ currentNamespace: "all" });
  });

  it("lists changes and events newest first, with what happened and who did it", () => {
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(screen.getByText(/from 3h ago for this cluster/)).toBeInTheDocument();
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("Image of api: api:1.0 → api:1.1");
    expect(rows[0]).toHaveTextContent("kubectl-set");
    expect(within(rows[0]!).getByRole("link", { name: "api" })).toHaveAttribute("href", "/resources/deployments/shop/api");
    expect(rows[1]).toHaveTextContent("BackOff×14");
    expect(within(rows[1]!).getByTitle("14 times")).toBeInTheDocument();
    expect(rows[1]).toHaveClass("kg-list-row-attention");
    // By names who reported the event, not how often: the cell after the expander, When, What, Object and Detail.
    expect(within(rows[1]!).getAllByRole("gridcell")[5]).toHaveTextContent(/^kubelet$/);
    // A deleted object has nothing to link to.
    expect(within(rows[2]!).queryByRole("link", { name: "legacy" })).not.toBeInTheDocument();
  });

  it("names each row's namespace on a phone across namespaces, and not in one", () => {
    responsive.isMobile = true;
    const { unmount } = render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(screen.getAllByRole("row").slice(1)[1]).toHaveTextContent("Pod · shop · ");
    unmount();
    useAppStore.setState({ currentNamespace: "shop" });
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(screen.getAllByRole("row").slice(1)[1]).not.toHaveTextContent("· shop ·");
  });

  // As the Events list's Object link and the wide Object column: the name opens the object, the rest of the row its details.
  it("links each entry's object on a phone, and a tap elsewhere on the row opens its panel", () => {
    responsive.isMobile = true;
    function Where() { return <output data-testid="where">{useLocation().pathname}</output>; }
    render(<MemoryRouter initialEntries={["/timeline"]}><TimelinePage /><Where /></MemoryRouter>);
    const backOff = () => screen.getAllByRole("row").find((r) => r.textContent?.includes("api-1"))!;
    expect(within(backOff()).getByRole("link", { name: "api-1" })).toHaveAttribute("href", "/resources/pods/shop/api-1");
    // A deleted object has nothing to link to.
    expect(within(screen.getAllByRole("row").find((r) => r.textContent?.includes("legacy"))!).queryByRole("link", { name: "legacy" })).not.toBeInTheDocument();
    fireEvent.click(within(backOff()).getByText(/Back-off restarting failed container/));
    expect(backOff()).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(within(backOff()).getByRole("link", { name: "api-1" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/resources/pods/shop/api-1");
  });

  it("shows only changes, or only warnings, when asked", () => {
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Changes" }));
    expect(screen.getAllByRole("row").slice(1)).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Warnings" }));
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("BackOff");
  });

  it("asks the server for what show picks, so a cut list still has every warning", () => {
    render(<MemoryRouter initialEntries={["/timeline?show=warnings"]}><TimelinePage /></MemoryRouter>);
    expect(state.timelineQueries.at(-1)).toMatchObject({ show: "warnings", limit: 1000 });
    fireEvent.click(screen.getByRole("button", { name: "Everything" }));
    expect(state.timelineQueries.at(-1)?.show).toBeUndefined();
  });

  it("says when it shows only the newest entries", () => {
    state.total = 4812;
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(screen.getByText("Showing the newest 3 of 4,812. Pick a shorter time or one namespace to see the rest.")).toBeInTheDocument();
  });

  it("says nothing of a cut when there was none", () => {
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(screen.queryByText(/Showing the newest/)).toBeNull();
  });

  it("shows only Kubernetes events, as :events opens it", () => {
    render(<MemoryRouter initialEntries={["/timeline?show=events"]}><TimelinePage /></MemoryRouter>);
    expect(screen.getByRole("button", { name: "Events" })).toHaveAttribute("aria-pressed", "true");
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("BackOff");
    // Automatic changes are about changes, not events.
    expect(screen.queryByRole("button", { name: /automatic/i })).toBeNull();
  });

  it("names the KubeGlass user who made a change, with the tool", () => {
    state.entries = [asEntry({ ...state.changes[0]!, manager: "kubeglass", user: "alice" })];
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(screen.getAllByRole("row")[1]).toHaveTextContent("alicekubeglass");
  });

  it("calls a Helm rollback a rollback, and shows the user's own deletes and uninstalls", () => {
    state.entries = [
      asEntry({ id: 9, time: minutesAgo(1), action: "deleted", group: "helm.sh", resource: "helmreleases", kind: "HelmRelease", namespace: "shop", name: "v3pi", manager: "helm", user: "local-user", source: "audit" }),
      asEntry({ id: 8, time: minutesAgo(2), action: "updated", group: "helm.sh", resource: "helmreleases", kind: "HelmRelease", namespace: "shop", name: "v3pi", manager: "helm", user: "local-user", source: "helm", revision: 3, rollbackTo: 1, cause: "Rollback to 1", fields: [{ path: "values.replicaCount" }] }),
      asEntry({ id: 7, time: minutesAgo(3), action: "deleted", resource: "pods", kind: "Pod", namespace: "shop", name: "web-1", manager: "kubeglass", user: "local-user", source: "audit" }),
    ];
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("Uninstalled");
    expect(rows[0]).toHaveTextContent("local-userhelm");
    expect(rows[1]).toHaveTextContent("Rolled back");
    expect(rows[1]).toHaveTextContent("Rolled back to revision 1; Value replicaCount changed");
    expect(rows[1]).not.toHaveTextContent("Upgraded");
    expect(rows[2]).toHaveTextContent("Deleted");
    expect(rows[2]).toHaveTextContent("web-1");
    expect(rows[2]).toHaveTextContent("local-userkubeglass");
  });

  it("shows a controller's updates folded into one change, and how far back automatic changes go", () => {
    const folded: ChangeEntry = {
      id: 5, time: minutesAgo(9), until: minutesAgo(1), count: 12, automatic: true, action: "updated", resource: "configmaps", kind: "ConfigMap",
      namespace: "kube-system", name: "cluster-autoscaler-status", manager: "cluster-autoscaler", fields: [{ path: "data.status", old: "a", new: "b" }],
    };
    state.entries = [{ ...asEntry(folded), timestamp: folded.until!, count: 12 }];
    state.automaticSince = minutesAgo(60);
    render(<MemoryRouter initialEntries={["/timeline?automatic=1"]}><TimelinePage /></MemoryRouter>);
    expect(screen.getByText(/The record of automatic changes starts 1h ago: KubeGlass keeps fewer of them\./)).toBeInTheDocument();
    const row = screen.getAllByRole("row")[1]!;
    expect(within(row).getByTitle("12 updates")).toHaveTextContent("×12");
    // When it was is when the last update was.
    expect(row).toHaveTextContent("1m ago");
  });

  it("says nothing of automatic changes' reach while they're left out", () => {
    state.automaticSince = minutesAgo(60);
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(screen.queryByText(/record of automatic changes/)).toBeNull();
  });

  it("asks for automatic changes only when they're wanted", () => {
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(state.timelineQueries.at(-1)?.automatic).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Include automatic changes" }));
    expect(state.timelineQueries.at(-1)?.automatic).toBe(true);
  });
});

describe("TimelinePage runs and logs", () => {
  const names = Array.from({ length: 450 }, (_, i) => `cm-${449 - i}`);
  const run: TimelineEntry = {
    timestamp: minutesAgo(2), source: "change", severity: "warning", category: "change", title: "deleted", detail: "", count: 1,
    resource: { kind: "ConfigMap", name: names[0]!, namespace: "kg-cache" },
    change: { id: 40, time: minutesAgo(2), action: "deleted", resource: "configmaps", kind: "ConfigMap", namespace: "kg-cache", name: names[0]! },
    group: { count: names.length, since: minutesAgo(3), names },
  };
  const stopped: TimelineEntry = {
    timestamp: minutesAgo(1), source: "pod-transition", severity: "error", category: "resources", title: "OOMKilled",
    detail: "Container app was killed due to memory limit exceeded (exit code 137)", count: 1, container: "app", resource: { kind: "Pod", name: "api-2", namespace: "shop" },
  };
  const pending: TimelineEntry = {
    timestamp: minutesAgo(5), source: "event", severity: "warning", category: "scheduling", title: "FailedGetResourceMetric",
    detail: "failed to get cpu utilization", count: 3, actor: "horizontal-pod-autoscaler", resource: { kind: "HorizontalPodAutoscaler", name: "web", namespace: "shop" },
  };

  function Where() {
    const loc = useLocation();
    return <p data-testid="where">{`${loc.pathname}${loc.search}`}</p>;
  }
  const renderPage = () => render(
    <MemoryRouter initialEntries={["/timeline"]}>
      <Routes>
        <Route path="/timeline" element={<TimelinePage />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );

  beforeEach(() => {
    useAppStore.setState({ currentNamespace: "all", timeFormat: "24h" });
    state.since = minutesAgo(60);
    state.entries = [stopped, run, pending];
  });

  it("shows a bulk delete as one row that opens to every object", () => {
    renderPage();
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows).toHaveLength(3);
    const row = rows[1]!;
    expect(row).toHaveTextContent("450 ConfigMaps deleted in kg-cache");
    expect(row).toHaveTextContent("cm-449+449");
    // Nobody is named for a delete kubectl made, and there are no logs to open.
    expect(within(row).getAllByRole("gridcell")[5]).toHaveTextContent(/^–$/);
    expect(within(row).queryByRole("link", { name: /Logs at/ })).toBeNull();

    fireEvent.click(within(row).getByRole("button", { name: "Expand row" }));
    const list = screen.getByRole("list", { name: "ConfigMaps" });
    // Counted by tag: role queries over 450 items take seconds.
    expect(list.querySelectorAll(":scope > li")).toHaveLength(300);
    // Deleted, so nothing to link to.
    expect(within(list).queryAllByRole("link")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Show all 450" }));
    expect(list.querySelectorAll(":scope > li")).toHaveLength(450);
    expect(screen.getByText(/^From .+ to /)).toBeInTheDocument();
  });

  it("finds a run by the name of any object in it", () => {
    renderPage();
    fireEvent.change(screen.getByRole("searchbox", { name: /Filter by object/ }), { target: { value: "cm-17" } });
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("450 ConfigMaps deleted");
  });

  it("links a container that stopped to the logs of that run, at the time", () => {
    renderPage();
    const row = screen.getAllByRole("row")[1]!;
    const link = within(row).getByRole("link", { name: /^Logs at \d\d:\d\d:\d\d\.\d{3}$/ });
    expect(link.getAttribute("href")).toBe(`/resources/pods/shop/api-2?tab=logs&container=app&previous=1&at=${encodeURIComponent(stopped.timestamp)}`);
    fireEvent.click(within(row).getByRole("button", { name: "Expand row" }));
    expect(screen.getAllByRole("link", { name: /^Logs at / })).toHaveLength(2);
  });

  it("offers logs only for pods that are still there", () => {
    state.pods = [{ metadata: { name: "web-1", namespace: "shop" } }];
    renderPage();
    const row = screen.getAllByRole("row")[1]!;
    expect(within(row).queryByRole("link", { name: /^Logs at / })).toBeNull();
    fireEvent.keyDown(document, { key: "j" });
    expect(row).toHaveAttribute("data-focused");
    fireEvent.keyDown(document, { key: "l" });
    expect(screen.queryByTestId("where")).toBeNull();
    state.pods = undefined;
  });

  it("opens the focused row's logs with l, as k9s does", () => {
    renderPage();
    const row = screen.getAllByRole("row")[1]!;
    fireEvent.keyDown(document, { key: "j" });
    expect(row).toHaveAttribute("data-focused");
    fireEvent.keyDown(document, { key: "l" });
    expect(screen.getByTestId("where")).toHaveTextContent("/resources/pods/shop/api-2?tab=logs&container=app&previous=1&at=");
  });

  // No key opened the object a row is about: Enter and → expand the row, and the
  // object's link was two more → presses away.
  it("opens the focused row's object with o, and says so in the footer", () => {
    const { container } = renderPage();
    const row = screen.getAllByRole("row")[1]!;
    fireEvent.keyDown(document, { key: "j" });
    expect(row).toHaveAttribute("data-focused");
    fireEvent.keyDown(document, { key: "o" });
    expect(screen.getByTestId("where")).toHaveTextContent(/^\/resources\/pods\/shop\/api-2$/);
    container.remove();
  });

  it("opens nothing with o on a row whose objects are gone", () => {
    const { container } = renderPage();
    expect(container.querySelector("footer")).toHaveTextContent("o open");
    const row = screen.getAllByRole("row")[2]!;
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: "j" });
    expect(row).toHaveAttribute("data-focused");
    fireEvent.keyDown(document, { key: "o" });
    expect(screen.queryByTestId("where")).toBeNull();
  });

  it("lets a long reason wrap between its words instead of cutting it", () => {
    const { container } = renderPage();
    const row = screen.getAllByRole("row")[3]!;
    expect(row).toHaveTextContent("FailedGetResourceMetric×3");
    expect(row.querySelectorAll("wbr")).toHaveLength(3);
    expect(within(row).queryByRole("link", { name: /Logs at/ })).toBeNull();
    expect(container.querySelector("footer")).toHaveTextContent("l logs");
  });
});

describe("TimelinePage without the credentials to record", () => {
  beforeEach(() => {
    responsive.isMobile = false;
    useAppStore.setState({ currentNamespace: "all" });
    state.since = minutesAgo(3 * 60);
    state.entries = [];
    state.queries = [];
    state.partlyRecorded = undefined;
  });

  it("says plainly that KubeGlass records no changes in the cluster", () => {
    state.unrecorded = ["deployments", "statefulsets", "daemonsets", "cronjobs", "services", "ingresses", "configmaps", "secrets", "horizontalpodautoscalers"];
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(screen.getByText(/^Kubernetes events and containers that stopped, newest first\. Kubernetes keeps events for about an hour\. KubeGlass can't record changes in this cluster/)).toBeInTheDocument();
    expect(screen.queryByText(/KubeGlass records changes while it runs/)).toBeNull();
  });

  it("names the kinds it can't record", () => {
    state.unrecorded = ["secrets"];
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(screen.getByText(/KubeGlass doesn't record changes to secrets: its credentials here may not list them in any namespace it knows of\./)).toBeInTheDocument();
  });

  // Credentials bound in a few namespaces, as a kubeconfig made for one team.
  const inShop = (resource: string): PartlyCovered => ({ resource, namespaces: ["shop"], leftOut: ["team-a"], leftOutCount: 30 });
  const EVERY_KIND = ["deployments", "statefulsets", "daemonsets", "cronjobs", "services", "ingresses", "configmaps", "secrets", "horizontalpodautoscalers"];

  it("says across namespaces which namespaces it records, and how many it leaves out", () => {
    state.unrecorded = [];
    state.partlyRecorded = EVERY_KIND.map(inShop);
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(state.queries.at(-1)).toEqual({ namespace: undefined, limit: 1 });
    expect(screen.getByText(/KubeGlass records changes only in shop: its credentials here may not list what it records in other namespaces\. Its credentials allow 30 more namespaces, which it leaves out/)).toBeInTheDocument();
  });

  it("says in a namespace whether it is recorded there, and why not", () => {
    useAppStore.setState({ currentNamespace: "web" });
    state.unrecorded = EVERY_KIND;
    state.partlyRecorded = EVERY_KIND.map(inShop);
    const { unmount } = render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(state.queries.at(-1)).toEqual({ namespace: "web", limit: 1 });
    expect(screen.getByText(/^Kubernetes events and containers that stopped, newest first\. Kubernetes keeps events for about an hour\. KubeGlass can't record changes in this namespace: its credentials for this cluster may not list what it records here\.$/)).toBeInTheDocument();
    unmount();

    useAppStore.setState({ currentNamespace: "team-a" });
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(screen.getByText(/KubeGlass doesn't record changes in this namespace: its credentials for this cluster allow more namespaces than it watches one by one, and this one is left out\./)).toBeInTheDocument();
  });

  it("says nothing of other namespaces in one it records", () => {
    useAppStore.setState({ currentNamespace: "shop" });
    state.unrecorded = [];
    state.partlyRecorded = EVERY_KIND.map(inShop);
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(screen.getByText(/^Changes people and tools made/)).toBeInTheDocument();
    expect(screen.queryByText(/only in shop|leaves out/)).toBeNull();
  });
});

// Credentials that may list events and pods in some namespaces only, as a RoleBinding to view in one.
describe("TimelinePage with credentials limited to some namespaces", () => {
  beforeEach(() => {
    useAppStore.setState({ currentNamespace: "all", currentContext: "colima", allowedNamespacesByContext: {} });
    state.since = minutesAgo(60);
    state.entries = [];
    state.sources = undefined;
    state.timelineQueries = [];
    state.unrecorded = undefined;
    state.partlyRecorded = undefined;
  });

  it("asks for the allowed namespaces on every namespace, and for the one picked", () => {
    useAppStore.setState({ allowedNamespacesByContext: { colima: ["kg-edge", "shop"] } });
    const { unmount } = render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(state.timelineQueries.at(-1)).toMatchObject({ namespace: undefined, namespaces: ["kg-edge", "shop"], limit: 1000 });
    unmount();
    useAppStore.setState({ currentNamespace: "shop" });
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(state.timelineQueries.at(-1)).toMatchObject({ namespace: "shop" });
  });

  it("says where it read events and containers that stopped, and doesn't call an empty list nothing happened", () => {
    state.sources = [
      { resource: "events", namespaces: ["kg-edge"], clusterDenied: true },
      { resource: "pods", namespaces: ["kg-edge"], clusterDenied: true },
    ];
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(screen.getByText("The Timeline has events and containers that stopped from kg-edge only: you can't list events or pods across the cluster.")).toBeInTheDocument();
    expect(screen.getByText("Nothing in this time from what KubeGlass could read.")).toBeInTheDocument();
    expect(screen.queryByText("Nothing happened in this time.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Warnings" }));
    expect(screen.getByText("No warnings in this time from what KubeGlass could read.")).toBeInTheDocument();
  });

  it("says a namespace's events couldn't be read rather than that nothing happened there", () => {
    useAppStore.setState({ currentNamespace: "kg-data" });
    state.sources = [{ resource: "events", denied: ["kg-data"] }, { resource: "pods", denied: ["kg-data"] }];
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(screen.getByText("You can't list events or pods in kg-data, so its events and containers that stopped aren't included.")).toBeInTheDocument();
    expect(screen.queryByText("Nothing happened in this time.")).toBeNull();
  });

  it("says nothing more when it read every namespace asked for", () => {
    useAppStore.setState({ allowedNamespacesByContext: { colima: ["kg-edge"] } });
    state.sources = [{ resource: "events", namespaces: ["kg-edge"] }, { resource: "pods", namespaces: ["kg-edge"] }];
    render(<MemoryRouter><TimelinePage /></MemoryRouter>);
    expect(screen.getByText("Nothing happened in this time.")).toBeInTheDocument();
    expect(screen.queryByText(/can't list|only:/)).toBeNull();
  });
});

describe("ResourceChanges", () => {
  it("says plainly that changes to the kind aren't recorded, instead of none since then", () => {
    state.changes = [];
    state.unrecorded = ["deployments"];
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ResourceChanges kind="deployment" namespace="shop" name="api" /></MemoryRouter></QueryClientProvider>);
    expect(screen.getByText("KubeGlass doesn't record changes to deployments in this namespace: its credentials for this cluster may not list them here. Changes made to this object don't show here.")).toBeInTheDocument();
    expect(screen.getByText("No changes to show")).toBeInTheDocument();
    expect(screen.queryByText(/No changes recorded since then/)).toBeNull();
    expect(screen.queryByText(/The record starts/)).toBeNull();
  });

  it("shows one object's changes with their fields", () => {
    state.unrecorded = undefined;
    state.changes = [{ id: 2, time: minutesAgo(4), action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "shop", name: "api", manager: "kubectl-set", fields: [{ path: "spec.template.spec.containers[api].image", old: "api:1.0", new: "api:1.1" }] }];
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ResourceChanges kind="deployment" namespace="shop" name="api" /></MemoryRouter></QueryClientProvider>);
    expect(state.queries.at(-1)).toMatchObject({ resource: "deployments", namespace: "shop", name: "api", automatic: true });
    const list = screen.getByRole("list", { name: "Changes to this object" });
    expect(list).toHaveTextContent("by kubectl-set");
    expect(list).toHaveTextContent("Image of api");
  });

  it("says how many updates a folded change stands for, and from when automatic changes are kept", () => {
    state.unrecorded = undefined;
    state.automaticSince = minutesAgo(120);
    state.changes = [{
      id: 3, time: minutesAgo(9), until: minutesAgo(2), count: 4, automatic: true, action: "updated", group: "apps", resource: "deployments", kind: "Deployment",
      namespace: "shop", name: "api", manager: "kube-controller-manager", fields: [{ path: "spec.replicas", old: "2", new: "6" }],
    }];
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ResourceChanges kind="deployment" namespace="shop" name="api" /></MemoryRouter></QueryClientProvider>);
    expect(screen.getByText(/The record of automatic changes starts 2h ago/)).toBeInTheDocument();
    const list = screen.getByRole("list", { name: "Changes to this object" });
    expect(list).toHaveTextContent("2m ago");
    expect(list).toHaveTextContent("automatic4 updates");
    expect(list).toHaveTextContent("Replicas2→to6");
  });
});
