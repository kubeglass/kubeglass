// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { apiClient, ApiError } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";

interface Query { data?: unknown; error?: unknown; isPending?: boolean }
interface Other { cluster: string; data?: unknown; isLoading: boolean; error: Error | null; refetch?: () => void }
interface Mocks { context?: string; problems: Query; summary: Query; changes: Query; metrics: Query; contexts: Query; others: Other[]; scope: string; podsAsked: boolean[] }
const { m } = vi.hoisted((): { m: Mocks } => ({ m: { problems: {}, summary: {}, changes: {}, metrics: {}, contexts: {}, others: [], scope: "namespace", podsAsked: [] } }));
const q = (x: Query) => ({ data: x.data, error: x.error ?? null, isPending: x.isPending ?? (!x.data && !x.error), refetch: vi.fn(), dataUpdatedAt: 0 });

vi.mock("@/hooks/cluster/useKnownContext", () => ({ useKnownContext: () => m.context }));
vi.mock("@/hooks/cluster/useProblems", async (orig) => ({
  ...(await orig<object>()),
  useProblems: () => q(m.problems),
  useClustersProblems: () => ({ data: undefined }),
  useOtherClustersProblems: () => m.others,
}));
vi.mock("@/lib/list-clusters", async (orig) => ({
  ...(await orig<object>()),
  useListClusters: () => ({ all: [m.context, ...m.others.map((o) => o.cluster)], others: m.others.map((o) => o.cluster) }),
}));
// Each namespace's request as it would go alone: lib/per-namespace's tests cover sending them as one.
vi.mock("@/lib/per-namespace", async () => {
  const { apiClient } = await import("@/lib/api");
  return { getInNamespace: (pathFor: (ns: string) => string, ns: string, opts?: object) => apiClient.get(pathFor(ns), opts) };
});
vi.mock("@/hooks/cluster/useProblemInbox", () => ({ useProblemInbox: () => ({ markSeen: () => undefined, rows: [] }) }));
vi.mock("@/hooks/kube-query/resource-hooks", async (orig) => ({
  ...(await orig<object>()),
  useContexts: () => q(m.contexts),
  useClusterInfo: () => ({ data: undefined }),
  useDashboardSummary: () => q(m.summary),
  useNodes: () => ({ data: undefined }),
  usePods: (_ns: string, opts?: { enabled?: boolean }) => {
    m.podsAsked.push(opts?.enabled ?? true);
    return { data: undefined };
  },
}));
vi.mock("@/hooks/observability/useChanges", async (orig) => ({ ...(await orig<object>()), useChanges: () => q(m.changes) }));
vi.mock("@/hooks/observability/useMetrics", () => ({ useClusterMetrics: () => q(m.metrics) }));
vi.mock("@/contexts/CapabilityProfileContext", () => ({ useProfile: () => ({ loading: false, scope: m.scope }) }));
vi.mock("@/components/dashboard/OverviewExtras", () => ({ PinnedNamespaces: () => null, RecentlyOpened: () => null, RollingOut: () => null, WorthALook: () => null }));

import { OverviewPage } from "../OverviewPage";

const renderPage = () => render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><OverviewPage /></MemoryRouter></QueryClientProvider>);

const summary = { nodes: { total: 1, ready: 1 }, pods: { total: 43, running: 42, pending: 0, failed: 0, succeeded: 1, crashLooping: 0, needAttention: 0 }, deployments: { total: 1, available: 1, degraded: 0 }, events: { total: 0, warnings: 0 } };
const deploy = { id: 1, time: new Date().toISOString(), action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "shop", name: "api", fields: [{ path: "spec.template.spec.containers[api].image", old: "ghcr.io/shop/api:2.4.0", new: "ghcr.io/shop/api:2.4.1" }] };

describe("OverviewPage", () => {
  beforeEach(() => {
    m.context = "colima";
    m.problems = { data: { data: [] } };
    m.summary = { data: summary };
    m.changes = { data: { changes: [deploy] } };
    m.metrics = { data: { cpu: { cpuUsagePercent: 34 }, memory: { memoryUsagePercent: 61 } } };
    m.contexts = { data: [{ name: "colima", isCurrent: true }] };
    m.others = [];
    m.scope = "namespace";
    m.podsAsked = [];
    useAppStore.setState({ currentNamespace: "all", recentNamespaces: {}, allowedNamespacesByContext: {} });
  });

  it("lists the problems of every cluster lists show, each with its cluster, and says which didn't answer", () => {
    const problem = (name: string, tone: string, cluster?: string) => ({
      group: "apps", version: "v1", resource: "deployments", kind: "Deployment", namespace: "shop", name, uid: name, count: 1, cluster,
      summary: { tone, state: "x", problem: "RolloutStuck", since: new Date(Date.now() - 600_000).toISOString() },
    });
    useAppStore.setState({ currentContext: "colima" });
    m.problems = { data: { data: [problem("web", "warn")] } };
    m.others = [
      { cluster: "lab-eu", isLoading: false, error: null, data: { data: [problem("api", "error", "lab-eu")] } },
      { cluster: "offline", isLoading: false, error: new ApiError(502, "Bad Gateway", { error: "api_unreachable", message: "unreachable" }) },
    ];
    renderPage();
    // Counted in the clusters that answered; the one that didn't says so below.
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("2 things need attention in 2 clusters");
    const covered = screen.getByRole("list", { name: "Clusters in this list" });
    expect(covered).toHaveTextContent("offlineThe cluster's API server didn't answer.");
    // Errors first: lab-eu's api, then this cluster's web.
    const names = screen.getAllByRole("link").filter((l) => ["api", "web"].includes(l.textContent ?? "")).map((l) => [l.textContent, l.getAttribute("href")]);
    expect(names).toEqual([["api", "/resources/deployments/shop/api?ctx=lab-eu"], ["web", "/resources/deployments/shop/web"]]);
    expect(screen.getAllByTitle("lab-eu")).toHaveLength(2);
  });

  it("puts a critical alert that names no object above the warnings", () => {
    const warn = (name: string, minutes: number) => ({
      group: "policy", version: "v1", resource: "poddisruptionbudgets", kind: "PodDisruptionBudget", namespace: "shop", name, uid: name, count: 1,
      summary: { tone: "warn", state: "x", problem: "PDBBlocking", since: new Date(Date.now() - minutes * 60_000).toISOString() },
    });
    m.problems = { data: { data: [warn("pdb-a", 5 * 1440), warn("pdb-b", 60)], alerts: [{ name: "KubeAPIErrorsHigh", tone: "error", severity: "critical", since: new Date(Date.now() - 37 * 60 * 60_000).toISOString(), labels: {} }] } };
    renderPage();
    const items = screen.getAllByRole("listitem").map((li) => li.textContent ?? "").filter((x) => /pdb-a|pdb-b|KubeAPIErrorsHigh/.test(x));
    expect(items.map((x) => x.match(/pdb-a|pdb-b|KubeAPIErrorsHigh/)![0])).toEqual(["KubeAPIErrorsHigh", "pdb-b", "pdb-a"]);
  });

  it("tells a user who may not list anything cluster-wide what it couldn't check, and offers the namespaces they used", () => {
    useAppStore.setState({ currentContext: "colima", currentNamespace: "all", recentNamespaces: { colima: ["kg-mail"] } });
    m.contexts = { data: [{ name: "colima", isCurrent: true, namespace: "team-a" }] };
    m.problems = { data: { data: [], unavailable: ["pods", "deployments", "statefulsets", "jobs", "nodes", "namespaces"] } };
    renderPage();
    expect(screen.queryByText("Nothing needs attention")).toBeNull();
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("Couldn't check pods, deployments and 4 more");
    expect(screen.getByText("Couldn't check all namespaces")).toBeInTheDocument();
    expect(screen.getByText(/isn't allowed to list pods, deployments, statefulsets, jobs, nodes, namespaces in every namespace/)).toBeInTheDocument();
    // Not a healthy day, so no deploys either.
    expect(screen.queryByText("Last deploys")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "kg-mail" }));
    expect(useAppStore.getState().currentNamespace).toBe("kg-mail");
    expect(screen.getByRole("button", { name: "team-a" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Choose a namespace" })).toBeInTheDocument();
  });

  it("says the cluster didn't answer for a kind, apart from what the user may not list, and asks again", () => {
    useAppStore.setState({ currentContext: "colima", currentNamespace: "all" });
    m.problems = { data: { data: [], unavailable: [], unanswered: ["jobs"] } };
    renderPage();
    expect(screen.queryByText("Nothing needs attention")).toBeNull();
    expect(screen.getAllByText("No answer for jobs")).toHaveLength(2);
    expect(screen.getByText("The cluster didn't answer when KubeGlass listed jobs, so their problems aren't counted. Asking again may find them. Nothing else it read needs attention.")).toBeInTheDocument();
    expect(screen.queryByText(/isn't allowed/)).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("says which kinds it couldn't check when only some are forbidden, and that the rest is fine", () => {
    useAppStore.setState({ currentContext: "colima", currentNamespace: "all" });
    m.problems = { data: { data: [], unavailable: ["nodes"] } };
    renderPage();
    expect(screen.queryByText("Nothing needs attention")).toBeNull();
    expect(screen.getAllByText("Couldn't check nodes")).toHaveLength(2);
    expect(screen.getByText("Your user isn't allowed to list nodes. Nothing else it read needs attention.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Choose a namespace" })).toBeNull();
  });

  it("says which allowed namespaces it couldn't check, never that nothing needs attention", () => {
    useAppStore.setState({ currentContext: "colima", currentNamespace: "all", allowedNamespacesByContext: { colima: ["team-a", "team-b"] } });
    m.problems = { data: { data: [], unavailable: [], notChecked: ["team-b"] } };
    renderPage();
    expect(screen.queryByText("Nothing needs attention")).toBeNull();
    expect(screen.getAllByText("Couldn't check team-b")).toHaveLength(2);
    expect(screen.getByText("Nothing needs attention in the namespaces that answered.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("says when the rate limit is why it couldn't check namespaces", () => {
    useAppStore.setState({ currentContext: "colima", currentNamespace: "all", allowedNamespacesByContext: { colima: ["team-a", "team-b"] } });
    m.problems = { data: { data: [], unavailable: [], notChecked: ["team-b"], notCheckedRateLimited: true } };
    const { unmount } = renderPage();
    expect(screen.getAllByText("Couldn't check team-b within KubeGlass's rate limit")).toHaveLength(2);
    unmount();
    m.problems = { data: { data: [{ group: "", version: "v1", resource: "pods", kind: "Pod", namespace: "team-a", name: "web", uid: "u1", count: 1, summary: { tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop" } }], notChecked: ["team-b"], notCheckedRateLimited: true } };
    renderPage();
    expect(screen.getByText("Couldn't check team-b within KubeGlass's rate limit; the next check asks again.")).toBeInTheDocument();
  });

  it("names the namespaces it couldn't check under the problems it found", () => {
    useAppStore.setState({ currentContext: "colima", currentNamespace: "all" });
    m.problems = { data: { data: [{ group: "", version: "v1", resource: "pods", kind: "Pod", namespace: "team-a", name: "web", uid: "u1", count: 1, summary: { tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop" } }], notChecked: ["team-b"] } };
    renderPage();
    expect(screen.getByText("Couldn't check team-b.")).toBeInTheDocument();
  });

  // "606 things need attention" turned into "6 things need attention" when one namespace's answer was refused.
  it("says in the headline how many of the allowed namespaces it checked when some didn't answer", () => {
    const allowed = Array.from({ length: 50 }, (_, i) => `team-${i}`);
    useAppStore.setState({ currentContext: "colima", currentNamespace: "all", allowedNamespacesByContext: { colima: allowed } });
    const web = (ns: string) => ({ group: "", version: "v1", resource: "pods", kind: "Pod", namespace: ns, name: "web", uid: `u-${ns}`, count: 1, summary: { tone: "error" as const, state: "CrashLoopBackOff", problem: "CrashLoop" } });
    m.problems = { data: { data: allowed.slice(0, 6).map(web), notChecked: ["team-48", "team-49", "team-47"] } };
    renderPage();
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("6 things need attention in 47 of 50 namespaces");
  });

  it("doesn't say nothing needs attention while other clusters' problems are loading or didn't come", () => {
    useAppStore.setState({ currentContext: "colima", currentNamespace: "all" });
    m.others = [{ cluster: "lab-eu", isLoading: true, error: null }];
    const { unmount } = renderPage();
    expect(screen.queryByText("Nothing needs attention")).toBeNull();
    expect(screen.getAllByText("Still checking 1 cluster").length).toBeGreaterThan(0);
    expect(screen.getByText("Nothing needs attention in the cluster checked so far.")).toBeInTheDocument();
    unmount();

    const refetch = vi.fn();
    m.others = [{ cluster: "lab-eu", isLoading: false, error: new ApiError(502, "Bad Gateway", { error: "api_unreachable", message: "unreachable" }), refetch }];
    renderPage();
    expect(screen.queryByText("Nothing needs attention")).toBeNull();
    expect(screen.getAllByText("Couldn't check 1 of 2 clusters").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refetch).toHaveBeenCalled();
    expect(screen.queryByText("Last deploys")).toBeNull();
  });

  it("says it couldn't check for problems when the check fails, never that nothing needs attention", () => {
    m.problems = { error: new ApiError(503, "Service Unavailable", undefined) };
    renderPage();
    expect(screen.getAllByText("Couldn't check for problems").length).toBeGreaterThan(0);
    expect(screen.queryByText("Nothing needs attention")).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    // Not a healthy day, so no deploys either.
    expect(screen.queryByText("Last deploys")).toBeNull();
  });

  it("shows skeletons while it loads: no made-up cluster name, no all good, no \"nothing has changed\"", () => {
    m.context = undefined;
    m.problems = {};
    m.summary = {};
    m.changes = {};
    m.metrics = { isPending: true };
    renderPage();
    expect(screen.getByText("Loading the cluster")).toBeInTheDocument();
    expect(screen.queryByText("default-context")).toBeNull();
    expect(screen.queryByText("Nothing needs attention")).toBeNull();
    expect(screen.queryByText(/^No rollouts, Helm releases or config writes/)).toBeNull();
    expect(screen.getAllByRole("status", { name: "Loading" }).length).toBeGreaterThanOrEqual(2);
  });

  // The title said "colima" while the cluster chip beside it said the name given to it, "Laptop k3s".
  it("titles the cluster by the name it was given, as the cluster chip does, with its context name beside it", () => {
    useAppStore.setState({ clusterMarks: { colima: { displayName: "Laptop k3s" } } });
    renderPage();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Laptop k3s");
    expect(screen.getByText("colima")).toBeInTheDocument();
    useAppStore.setState({ clusterMarks: {} });
  });

  it("on a healthy day counts every pod and lists the last deploys", () => {
    renderPage();
    expect(screen.getAllByText("Nothing needs attention").length).toBeGreaterThan(0);
    expect(screen.getByText("42 running, 1 completed")).toBeInTheDocument();
    expect(screen.getByText("Last deploys")).toBeInTheDocument();
    expect(screen.getByText("2.4.0 → 2.4.1")).toBeInTheDocument();
    expect(screen.getByText("34% used")).toBeInTheDocument();
  });

  it("counts what pods request against the nodes only from every pod, not the allowed namespaces' pods", () => {
    m.scope = "cluster-admin";
    renderPage();
    expect(m.podsAsked.at(-1)).toBe(true);
    m.podsAsked = [];
    useAppStore.setState({ currentContext: "colima", allowedNamespacesByContext: { colima: ["shop"] } });
    renderPage();
    expect(m.podsAsked.length).toBeGreaterThan(0);
    expect(m.podsAsked.every((asked) => !asked)).toBe(true);
  });

  it("says the Cluster card counts every namespace when one is picked", () => {
    useAppStore.setState({ currentNamespace: "shop" });
    renderPage();
    const card = screen.getByRole("region", { name: /Cluster/ });
    expect(card).toHaveTextContent("Every namespace, not only shop");
    // Nodes are the cluster's: in a namespace only its pods and workloads are checked.
    expect(screen.getByText("No pod or workload in shop has a problem.")).toBeInTheDocument();
    expect(card).toHaveTextContent("42 running, 1 completed");
  });

  it("says KubeGlass can't record changes when it may list no kind in every namespace, not that nothing changed", () => {
    m.changes = { data: { changes: [], unrecorded: ["deployments", "statefulsets", "daemonsets", "cronjobs", "services", "ingresses", "configmaps", "secrets", "horizontalpodautoscalers"] } };
    renderPage();
    expect(screen.queryByText(/^No rollouts, Helm releases or config writes/)).toBeNull();
    expect(screen.getByText(/^KubeGlass can't record changes in this cluster/)).toBeInTheDocument();
  });

  // "Nothing has changed" next to "KubeGlass doesn't record changes to secrets" would contradict it.
  it("names the kinds it doesn't record when it may list only some in any namespace, and not that nothing changed", () => {
    m.changes = { data: { changes: [], unrecorded: ["secrets"], history: { state: "done" } } };
    renderPage();
    expect(screen.getByText("No changes to show.")).toBeInTheDocument();
    expect(screen.queryByText(/^No rollouts, Helm releases or config writes/)).toBeNull();
    expect(screen.getByText("KubeGlass doesn't record changes to secrets: its credentials here may not list them in any namespace it knows of.")).toBeInTheDocument();
  });

  it("in a namespace, says which kinds it doesn't record there, and not that nothing changed", () => {
    useAppStore.setState({ currentNamespace: "shop" });
    m.changes = { data: { changes: [], unrecorded: ["deployments"], partlyRecorded: [{ resource: "deployments", namespaces: [] }], history: { state: "done", unread: ["helmreleases"] } } };
    renderPage();
    const panel = screen.getByRole("region", { name: /Recent changes/ });
    expect(panel).toHaveTextContent("KubeGlass doesn't record changes to deployments in this namespace: its credentials for this cluster may not list them here.");
    expect(screen.getByText("No changes to show. KubeGlass couldn't read Helm releases from the cluster's records, so some changes from before it started may be missing.")).toBeInTheDocument();
    expect(panel).not.toHaveTextContent(/Nothing has changed|No rollouts/);
  });

  it("says nothing changed in a namespace where it records every kind", () => {
    useAppStore.setState({ currentNamespace: "shop" });
    m.changes = { data: { changes: [], unrecorded: [], partlyRecorded: [{ resource: "secrets", namespaces: ["shop"] }], history: { state: "done" } } };
    renderPage();
    expect(screen.getByText(/^No rollouts, Helm releases or config writes/)).toBeInTheDocument();
  });

  it("names the namespaces it records when its credentials allow only some, and not that nothing changed", () => {
    m.changes = { data: { changes: [], unrecorded: [], partlyRecorded: [{ resource: "secrets", namespaces: ["shop", "pay"] }], history: { state: "done" } } };
    renderPage();
    expect(screen.getByText("KubeGlass records changes to secrets only in shop and pay: its credentials here may not list them in other namespaces.")).toBeInTheDocument();
    expect(screen.getByText("No changes to show.")).toBeInTheDocument();
    expect(screen.queryByText(/^No rollouts, Helm releases or config writes/)).toBeNull();
  });

  // As the Timeline covers them: not the cluster's changes, which the user may not see.
  it("on every namespace with allowed namespaces set, shows their changes and what KubeGlass records in them", async () => {
    useAppStore.setState({ currentContext: "colima", currentNamespace: "all", allowedNamespacesByContext: { colima: ["shop", "pay"] } });
    m.changes = { data: { changes: [], unrecorded: [], history: { state: "done" } } };
    const asked: string[] = [];
    const real = apiClient.get.bind(apiClient);
    const get = vi.spyOn(apiClient, "get").mockImplementation((path: string, opts?: object) => {
      if (!path.startsWith("/api/v1/changes")) return real(path, opts);
      asked.push(path);
      const ns = new URLSearchParams(path.split("?")[1]).get("namespace");
      return Promise.resolve({
        data: {
          changes: ns === "shop" ? [deploy] : [], total: 0, since: "", history: { state: "done" },
          unrecorded: ns === "pay" ? ["secrets"] : [], partlyRecorded: ns === "shop" ? [{ resource: "secrets", namespaces: ["shop"] }] : [],
        },
      });
    });
    try {
      renderPage();
      const panel = screen.getByRole("region", { name: /Recent changes/ });
      expect(await within(panel).findByText("KubeGlass records changes to secrets only in shop: its credentials here may not list them in other namespaces.")).toBeInTheDocument();
      expect(within(panel).getByRole("link", { name: "Deployment/api" })).toBeInTheDocument();
      expect(panel).toHaveTextContent("shop · ");
      expect(asked.sort()).toEqual(["/api/v1/changes?namespace=pay&limit=50", "/api/v1/changes?namespace=shop&limit=50"]);
    } finally {
      get.mockRestore();
    }
  });

  it("names each change's namespace across the cluster, as across the allowed namespaces, and not in a namespace", () => {
    const { unmount } = renderPage();
    const panel = () => screen.getByRole("region", { name: /Recent changes/ });
    expect(within(panel()).getByRole("link", { name: "Deployment/api" })).toBeInTheDocument();
    expect(panel()).toHaveTextContent("shop · ");
    unmount();
    useAppStore.setState({ currentNamespace: "shop" });
    renderPage();
    expect(within(panel()).getByRole("link", { name: "Deployment/api" })).toBeInTheDocument();
    expect(panel()).not.toHaveTextContent("shop · ");
  });

  it("says nothing is in the cluster's records only once it has read them", () => {
    m.changes = { data: { changes: [], history: { state: "reading" } } };
    const { unmount } = renderPage();
    expect(screen.getByText(/^Nothing yet: KubeGlass is still reading the cluster's records/)).toBeInTheDocument();
    unmount();
    m.changes = { data: { changes: [], history: { state: "done", unread: ["replicasets", "helmreleases"] } } };
    const unread = renderPage();
    expect(screen.getByText(/couldn't read ReplicaSets and Helm releases from the cluster's records/)).toBeInTheDocument();
    expect(screen.queryByText(/^No rollouts, Helm releases or config writes/)).toBeNull();
    unread.unmount();
    m.changes = { data: { changes: [] } };
    renderPage();
    expect(screen.getByText("Nothing has changed since KubeGlass started watching this cluster.")).toBeInTheDocument();
  });

  it("says when recent changes couldn't load instead of that nothing changed", () => {
    m.changes = { error: new TypeError("Failed to fetch") };
    renderPage();
    expect(screen.getByText("Couldn't load recent changes")).toBeInTheDocument();
    expect(screen.queryByText(/^No rollouts, Helm releases or config writes/)).toBeNull();
  });
});
