// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@/components/dialogs/ConfirmDialog";
import type { Row, Summary } from "@/kinds/types";
import { apiClient, ApiError } from "@/lib/api";
import { setLeaveGuard } from "@/lib/leave-guard";

const { state } = vi.hoisted(() => ({
  state: {
    // The rule misreads assertions inside vi.hoisted; this one sets the type tests assign to.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    rows: {} as Record<string, Row[]>,
    problems: [] as unknown[],
    changes: [] as unknown[],
    // What GET /api/v1/changes answers for a namespace, besides its changes: an error, or never (undefined).
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    answers: {} as Record<string, Record<string, unknown> | Error | undefined>,
    readOnly: false,
    // A list that is still loading (undefined) or failed, by resource.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    lists: {} as Record<string, Error | undefined>,
    // How the lists of a namespace other than the first fail, by namespace.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    listsIn: {} as Record<string, Error>,
  },
}));
// Each namespace's request as it would go alone: lib/per-namespace's tests cover sending them as one.
vi.mock("@/lib/per-namespace", async () => {
  const { apiClient } = await import("@/lib/api");
  return { getInNamespace: (pathFor: (ns: string) => string, ns: string, opts?: object) => apiClient.get(pathFor(ns), opts) };
});
vi.mock("@/kinds/useObjects", async (orig) => ({
  ...(await orig<object>()),
  useObjects: (kind?: { resource: string }, scope?: { namespace?: string }) => {
    const resource = kind?.resource ?? "";
    if (resource in state.lists) {
      const error = state.lists[resource] ?? null;
      return { data: undefined, isLoading: !error, error, live: false, updatedAt: 0, refetch: () => {} };
    }
    const rows = (state.rows[resource] ?? []).filter((r) => !scope?.namespace || r.obj.metadata.namespace === scope.namespace);
    return { data: { rows }, isLoading: false, error: null, live: true, updatedAt: 0, refetch: () => {} };
  },
}));
vi.mock("@/hooks/cluster/useNamespacesData", async (orig) => ({
  ...(await orig<object>()),
  useNamespacesProblems: () => ({ rows: state.problems, unavailable: [], unavailableIn: {}, unanswered: [], isLoading: false, loading: [], error: null }),
}));
vi.mock("@/hooks/security/usePermissions", async (orig) => ({
  ...(await orig<object>()),
  useReadOnly: () => state.readOnly,
}));
vi.mock("@/components/logs/WorkloadLogs", () => ({
  WorkloadLogs: ({ kind, name }: { kind: string; name: string }) => <div>merged logs of {kind} {name}</div>,
}));
vi.mock("@/components/map/MapView", () => ({
  MapView: ({ namespace, grouping, scopeLabel, include }: { namespace: string; grouping: boolean; scopeLabel: string; include: (n: { kind: string; name: string }) => boolean }) => (
    <div data-testid="map">
      {`map of ${scopeLabel} in ${namespace}, grouping ${String(grouping)}: `}
      {[["Deployment", "web"], ["Pod", "web-5d8f-a"], ["Service", "web"], ["Deployment", "api"]].filter(([kind, name]) => include({ kind: kind!, name: name! })).map(([kind, name]) => `${kind}/${name}`).join(" ")}
    </div>
  ),
}));

import ApplicationPage from "../ApplicationPage";

// Each namespace's changes, and the lists of namespaces other than the first, as the server answers them.
const realGet = apiClient.get.bind(apiClient);
const answerChanges = ((path: string, opts?: object) => {
  const ns = new URLSearchParams(path.split("?")[1]).get("namespace") ?? "";
  if (path.startsWith("/api/v1/objects/")) {
    if (state.listsIn[ns]) return Promise.reject(state.listsIn[ns]);
    const resource = path.split("?")[0]!.split("/")[6] ?? "";
    return Promise.resolve({ data: (state.rows[resource] ?? []).filter((r) => r.obj.metadata.namespace === ns).map((r) => r.obj) });
  }
  if (!path.startsWith("/api/v1/changes?")) return realGet(path, opts);
  const answer = ns in state.answers ? state.answers[ns] : {};
  if (answer instanceof Error) return Promise.reject(answer);
  if (!answer) return new Promise(() => {});
  const changes = state.changes.filter((c) => (c as { namespace?: string }).namespace === ns);
  return Promise.resolve({ data: { changes, total: changes.length, since: "2026-10-01T00:00:00Z", history: { state: "done" }, ...answer } });
}) as typeof apiClient.get;

let uid = 0;
const row = (apiVersion: string, kind: string, name: string, extra: Record<string, unknown>, summary?: Summary): Row => {
  const { metadata, ...rest } = extra as { metadata?: Record<string, unknown> };
  return { obj: { apiVersion, kind, metadata: { name, namespace: "shop", uid: `u${uid++}`, creationTimestamp: "2026-10-01T00:00:00Z", ...metadata }, ...rest }, summary };
};
const deployment = (name: string, meta: Record<string, unknown>, podLabels: Record<string, string>, summary: Summary) =>
  row("apps/v1", "Deployment", name, {
    metadata: meta,
    spec: { replicas: 2, template: { metadata: { labels: podLabels }, spec: { containers: [{ image: `ghcr.io/acme/${name}:1.4.0` }] } } },
    status: { readyReplicas: 1 },
  }, summary);
const pod = (name: string, owner: string, hash: string, summary: Summary) =>
  row("v1", "Pod", name, {
    metadata: { labels: { "pod-template-hash": hash }, ownerReferences: [{ apiVersion: "apps/v1", kind: "ReplicaSet", name: `${owner}-${hash}`, uid: "rs", controller: true }] },
    spec: { nodeName: "node-1", containers: [{ name: "app" }] },
    status: { phase: "Running" },
  }, summary);

const crash: Summary = { tone: "error", state: "CrashLoopBackOff", ready: "0/1", restarts: 5, problem: "CrashLoop", container: "app", message: "back-off 5m0s" };

// The address's query, as the page last left it.
const shown = { search: "" };
function Where() {
  const { search } = useLocation();
  useEffect(() => { shown.search = search; }, [search]);
  return null;
}

function renderPage(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/apps/:namespace/:name" element={<><ApplicationPage /><Where /></>} />
        </Routes>
      </MemoryRouter>
      <ConfirmProvider />
    </QueryClientProvider>,
  );
}

describe("ApplicationPage", () => {
  beforeEach(() => {
    state.readOnly = false;
    state.lists = {};
    state.listsIn = {};
    state.answers = {};
    vi.spyOn(apiClient, "get").mockImplementation(answerChanges);
    state.rows = {
      deployments: [
        deployment("web", { labels: { app: "web" } }, { app: "web" }, { tone: "error", state: "Degraded", ready: "1/2" }),
        deployment("web-podinfo", { labels: { "helm.sh/chart": "podinfo-6.7.0" }, annotations: { "meta.helm.sh/release-name": "web" } }, { app: "podinfo" }, { tone: "ok", state: "Available", ready: "1/1" }),
        deployment("api", { labels: { app: "api" } }, { app: "api" }, { tone: "error", state: "Degraded", ready: "0/1", problem: "Unavailable" }),
      ],
      pods: [
        pod("web-5d8f-a", "web", "5d8f", { tone: "ok", state: "Running", ready: "1/1", restarts: 0 }),
        pod("web-5d8f-b", "web", "5d8f", crash),
        pod("api-77c9-x", "api", "77c9", crash),
      ],
      services: [row("v1", "Service", "web", { spec: { type: "ClusterIP", selector: { app: "web" }, ports: [{ port: 80, protocol: "TCP" }] } })],
      ingresses: [row("networking.k8s.io/v1", "Ingress", "public", { spec: { rules: [{ host: "shop.example.com", http: { paths: [{ backend: { service: { name: "web" } } }] } }] } })],
    };
    state.problems = [
      { group: "apps", version: "v1", resource: "deployments", kind: "Deployment", namespace: "shop", name: "web", uid: "p1", summary: crash, owner: { group: "apps", kind: "Deployment", name: "web" }, count: 1 },
      { group: "apps", version: "v1", resource: "deployments", kind: "Deployment", namespace: "shop", name: "api", uid: "p2", summary: { tone: "error", state: "Degraded", problem: "Unavailable" }, count: 1 },
    ];
    state.changes = [
      { id: 2, time: "2026-10-01T02:00:00Z", action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "shop", name: "web", fields: [{ path: "spec.replicas", old: "1", new: "2" }] },
      { id: 1, time: "2026-10-01T01:00:00Z", action: "updated", resource: "configmaps", kind: "ConfigMap", namespace: "shop", name: "api-config", fields: [{ path: "data.LEVEL", old: "info", new: "debug" }] },
    ];
  });

  it("says whether it works and where it comes from", () => {
    renderPage("/apps/shop/web");
    expect(screen.getByRole("heading", { level: 1, name: "web" })).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("Partly working: 1 of 2 pods are ready.");
    expect(screen.getByText("app=web")).toBeInTheDocument();
    // The Helm release that shares its name says which chart it is.
    expect(screen.getByRole("link", { name: "Helm release web, chart podinfo" })).toHaveAttribute("href", "/apps/shop/web?source=helm");
    expect(screen.getByRole("link", { name: "Applications" })).toHaveAttribute("href", "/apps");
  });

  // Its heading was an h3: jumping by headings found none for the page.
  it("has a page heading when no workload could be listed", () => {
    const down = new ApiError(500, "Internal Server Error", { error: "internal", message: "etcd timeout" });
    state.lists = { deployments: down, statefulsets: down, daemonsets: down, cronjobs: down };
    renderPage("/apps/shop/web");
    expect(screen.getByRole("heading", { level: 1, name: "Couldn't load this application's workloads" })).toBeInTheDocument();
  });

  it("says its pods are loading, or couldn't be listed, instead of that none are running", () => {
    state.problems = [];
    state.rows.deployments = [deployment("web", { labels: { app: "web" } }, { app: "web" }, { tone: "ok", state: "Available", ready: "2/2" })];
    state.lists = { pods: undefined };
    const { unmount } = renderPage("/apps/shop/web");
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("Checking its pods…");
    expect(screen.queryByText(/No pods/)).toBeNull();
    unmount();

    state.lists = { pods: new ApiError(403, "Forbidden", { error: "forbidden", message: "pods is forbidden" }) };
    renderPage("/apps/shop/web");
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("Couldn't check its pods: your user isn't allowed to list them.");
    const pods = screen.getByRole("region", { name: /Pods/ });
    expect(within(pods).getByText("Couldn't list the pods")).toBeInTheDocument();
    expect(screen.queryByText(/No pods/)).toBeNull();
  });

  it("lists only its own problems, workloads, pods, addresses and changes", async () => {
    renderPage("/apps/shop/web");
    const attention = screen.getByRole("region", { name: /Needs attention/ });
    expect(within(attention).getByText("Crash-looping")).toBeInTheDocument();
    expect(within(attention).queryByText("api")).not.toBeInTheDocument();

    const workloads = screen.getByRole("list", { name: "Workloads" });
    expect(within(workloads).getByRole("link", { name: "web" })).toHaveAttribute("href", "/resources/deployments/shop/web");
    expect(within(workloads).queryByText("web-podinfo")).not.toBeInTheDocument();

    const pods = screen.getByRole("list", { name: "Pods" });
    expect(within(pods).getAllByRole("listitem").map((li) => li.querySelector("a")?.textContent)).toEqual(["web-5d8f-b", "web-5d8f-a"]);
    expect(within(pods).getByRole("link", { name: "Logs of web-5d8f-b" })).toHaveAttribute("href", "/resources/pods/shop/web-5d8f-b?tab=logs");
    expect(within(pods).getByRole("link", { name: "Shell in web-5d8f-b" })).toHaveAttribute("href", "/resources/pods/shop/web-5d8f-b?tab=shell");

    const addresses = screen.getByRole("region", { name: "Addresses" });
    expect(within(addresses).getByRole("link", { name: "shop.example.com" })).toHaveAttribute("href", "http://shop.example.com");
    expect(within(addresses).getByRole("link", { name: "web" })).toHaveAttribute("href", "/resources/services/shop/web");
    expect(addresses).toHaveTextContent("80/TCP");

    const changes = screen.getByRole("region", { name: /Recent changes/ });
    expect(await within(changes).findByRole("link", { name: "Deployment/web" })).toBeInTheDocument();
    expect(changes).not.toHaveTextContent("api-config");

    expect(await screen.findByText("merged logs of Deployment web")).toBeInTheDocument();
  });

  it("opens another workload's logs unfiltered", async () => {
    // web has a second workload, so the logs have two to pick from.
    state.rows.deployments!.push(deployment("web-worker", { labels: { "app.kubernetes.io/part-of": "web" } }, { app: "web-worker" }, { tone: "ok", state: "Available", ready: "1/1" }));
    renderPage("/apps/shop/web?logs=shop%2FDeployment%2Fweb&filter=timeout&level=ERROR&container=app");
    expect(await screen.findByText("merged logs of Deployment web")).toBeInTheDocument();
    const picker = screen.getByRole("combobox", { name: "Show the logs of" });
    const other = [...(picker as HTMLSelectElement).options].find((o) => o.value !== "shop/Deployment/web")!.value;
    fireEvent.change(picker, { target: { value: other } });
    await waitFor(() => expect(new URLSearchParams(shown.search).get("logs")).toBe(other));
    for (const k of ["filter", "level", "container"]) expect(new URLSearchParams(shown.search).has(k)).toBe(false);
  });

  it("restarts its workloads after a confirm that lists them", async () => {
    const post = vi.spyOn(apiClient, "post").mockResolvedValue(undefined);
    renderPage("/apps/shop/web");
    fireEvent.click(screen.getByRole("button", { name: "Restart" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Restart web?");
    expect(dialog).toHaveTextContent("Deployment web");
    fireEvent.click(within(dialog).getByRole("button", { name: "Restart" }));
    await vi.waitFor(() => expect(post).toHaveBeenCalledWith("/api/v1/namespaces/shop/deployments/web/restart?group=apps", undefined, { cluster: undefined }));
    post.mockRestore();
  });

  // As on a Deployment's own page: a user who may not patch it is told so
  // before pressing, instead of a confirmation whose restart then fails.
  it("turns Restart off with the reason when the user may not restart its workloads", async () => {
    const post = vi.spyOn(apiClient, "post").mockImplementation((path: string, body?: unknown) => {
      if (path !== "/api/v1/authz/can-i") return Promise.resolve(undefined);
      const { checks } = body as { checks: { verb: string; resource: string }[] };
      return Promise.resolve({ data: { user: "jane", results: checks.map((c) => ({ ...c, allowed: c.verb !== "patch", requiredBinding: "Needs a Role that allows patch on deployments in shop" })) } });
    });
    renderPage("/apps/shop/web");
    const off = await screen.findByRole("button", { name: "Permission denied: restart deployments" });
    expect(off).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(within(off).getByRole("button", { name: "Restart" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(post.mock.calls.filter(([path]) => path.endsWith("/restart?group=apps"))).toHaveLength(0);
    post.mockRestore();
  });

  it("offers Upgrade and Roll back for a Helm release, and no changes in read-only mode", () => {
    const { unmount } = renderPage("/apps/shop/web?source=helm");
    expect(screen.getByRole("link", { name: "Helm release web" })).toBeInTheDocument();
    expect(screen.getByText("podinfo").parentElement).toHaveTextContent("Chart podinfo");
    expect(screen.getByRole("link", { name: /Upgrade/ })).toHaveAttribute("href", "/apps?tab=helm&release=shop%2Fweb");
    expect(screen.getByRole("link", { name: /Roll back/ })).toHaveAttribute("href", "/apps?tab=helm&release=shop%2Fweb&view=history");
    unmount();

    state.readOnly = true;
    renderPage("/apps/shop/web?source=helm");
    expect(screen.queryByRole("button", { name: "Restart" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Upgrade/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Shell in/ })).not.toBeInTheDocument();
  });

  it("has a Map tab with only the application's objects", async () => {
    renderPage("/apps/shop/web");
    const tabs = screen.getByRole("tablist", { name: "Views of web" });
    expect(within(tabs).getByRole("tab", { name: /Overview/ })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(within(tabs).getByRole("tab", { name: /Map/ }));
    expect(await screen.findByTestId("map")).toHaveTextContent("map of web in shop, grouping false: Deployment/web Pod/web-5d8f-a Service/web");
    expect(screen.queryByRole("list", { name: "Workloads" })).not.toBeInTheDocument();
  });

  it("asks before another tab closes the map with unsaved work in its pane", async () => {
    renderPage("/apps/shop/web?tab=map");
    await screen.findByTestId("map");
    setLeaveGuard("edits", {
      page: "pane", tab: "yaml",
      ask: { title: "Discard your YAML edits?", description: "", confirmLabel: "Discard edits", cancelLabel: "Keep editing" },
      onDiscard: () => setLeaveGuard("edits", null),
    });
    try {
      const overview = within(screen.getByRole("tablist", { name: "Views of web" })).getByRole("tab", { name: /Overview/ });
      fireEvent.click(overview);
      fireEvent.click(within(await screen.findByRole("dialog", { name: "Discard your YAML edits?" })).getByRole("button", { name: "Keep editing" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(screen.getByTestId("map")).toBeInTheDocument();
      fireEvent.click(overview);
      fireEvent.click(within(await screen.findByRole("dialog", { name: "Discard your YAML edits?" })).getByRole("button", { name: "Discard edits" }));
      await waitFor(() => expect(screen.queryByTestId("map")).toBeNull());
    } finally {
      setLeaveGuard("edits", null);
    }
  });

  describe("its changes", () => {
    const changesPanel = () => screen.getByRole("region", { name: /Recent changes/ });
    const EVERY_KIND = ["deployments", "statefulsets", "daemonsets", "cronjobs", "services", "ingresses", "configmaps", "secrets", "horizontalpodautoscalers"];

    it("says which kinds KubeGlass doesn't record in its namespace, and not that none of its objects changed", async () => {
      state.changes = [];
      state.answers = { shop: { unrecorded: ["deployments"], partlyRecorded: [{ resource: "deployments", namespaces: [] }] } };
      renderPage("/apps/shop/web");
      expect(await within(changesPanel()).findByText("No changes to show.")).toBeInTheDocument();
      expect(changesPanel()).toHaveTextContent("KubeGlass doesn't record changes to deployments in this namespace: its credentials for this cluster may not list them here.");
      expect(changesPanel()).not.toHaveTextContent(/None of its objects changed/);
    });

    it("says so under its changes too", async () => {
      state.answers = { shop: { unrecorded: ["secrets"], partlyRecorded: [{ resource: "secrets", namespaces: [], leftOut: ["shop"], leftOutCount: 3 }] } };
      renderPage("/apps/shop/web");
      expect(await within(changesPanel()).findByRole("link", { name: "Deployment/web" })).toBeInTheDocument();
      expect(changesPanel()).toHaveTextContent(
        "KubeGlass doesn't record changes to secrets in this namespace: its credentials for this cluster allow more namespaces than it watches one by one, and this one is left out.",
      );
    });

    it("says it can't record changes there in one line, not that nothing changed", async () => {
      state.changes = [];
      state.answers = { shop: { unrecorded: EVERY_KIND } };
      renderPage("/apps/shop/web");
      expect(await within(changesPanel()).findByText("KubeGlass can't record changes in this namespace: its credentials for this cluster may not list what it records here.")).toBeInTheDocument();
      expect(changesPanel()).not.toHaveTextContent(/changed|No changes to show/);
    });

    // An Argo CD application in shop and pay.
    const inShopAndPay = () => {
      const store = (ns: string, name: string) => deployment(name, { namespace: ns, labels: { "argocd.argoproj.io/instance": "store" } }, { app: name }, { tone: "ok", state: "Available", ready: "1/1" });
      state.rows.deployments = [...state.rows.deployments!, store("shop", "store-web"), store("pay", "store-pay")];
      state.changes = [{ id: 3, time: "2026-10-01T03:00:00Z", action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "shop", name: "store-web", fields: [{ path: "spec.replicas", old: "1", new: "2" }] }];
      return "/apps/shop/store?source=argocd&in=pay";
    };

    it("in several namespaces, says which kinds it records in some of them only, and which records it couldn't read in any", async () => {
      state.answers = {
        shop: {
          unrecorded: ["secrets"], partlyRecorded: [{ resource: "deployments", namespaces: ["shop"] }],
          history: { state: "done", unread: ["helmreleases"], partlyRead: [{ resource: "replicasets", namespaces: ["shop"] }] },
        },
        pay: {
          unrecorded: ["deployments", "secrets"], partlyRecorded: [{ resource: "deployments", namespaces: [] }],
          history: { state: "done", unread: ["helmreleases", "replicasets"], partlyRead: [{ resource: "replicasets", namespaces: [] }] },
        },
      };
      renderPage(inShopAndPay());
      await waitFor(() => expect(document.querySelector("header")).toHaveTextContent("Namespaces pay, shop"));
      expect(await within(changesPanel()).findByText(/KubeGlass doesn't record changes to secrets in these namespaces/)).toHaveTextContent(
        "KubeGlass doesn't record changes to secrets in these namespaces: its credentials for this cluster may not list them there. "
        + "KubeGlass records changes to deployments only in shop: its credentials here may not list them in other namespaces.",
      );
      // ReplicaSets are read where Deployments are recorded, which goes without saying.
      expect(within(changesPanel()).getByText("KubeGlass couldn't read Helm releases from the cluster's records, so some changes from before it started may be missing.")).toBeInTheDocument();
      expect(changesPanel()).not.toHaveTextContent(/ReplicaSets/);
    });

    it("says nothing of what is recorded while a namespace's changes are on their way", async () => {
      state.answers = { shop: { unrecorded: ["secrets"] }, pay: undefined };
      renderPage(inShopAndPay());
      await waitFor(() => expect(document.querySelector("header")).toHaveTextContent("Namespaces pay, shop"));
      expect(await within(changesPanel()).findByRole("link", { name: "Deployment/store-web" })).toBeInTheDocument();
      expect(changesPanel()).not.toHaveTextContent(/KubeGlass/);
    });

    it("shows that its changes are loading, not that none changed", () => {
      state.answers = { shop: undefined };
      renderPage("/apps/shop/web");
      expect(within(changesPanel()).getByRole("status", { name: "Loading" })).toBeInTheDocument();
      expect(changesPanel()).not.toHaveTextContent(/changed/);
    });

    it("names a namespace whose changes didn't come, and doesn't count it as recording nothing", async () => {
      const path = inShopAndPay();
      state.changes = [];
      state.answers = { shop: { unrecorded: ["secrets"] }, pay: new TypeError("Failed to fetch") };
      renderPage(path);
      expect(await within(changesPanel()).findByText("Couldn't load the changes in pay:")).toBeInTheDocument();
      expect(within(changesPanel()).getByText("No changes to show.")).toBeInTheDocument();
      expect(changesPanel()).not.toHaveTextContent(/doesn't record|records changes|can't record/);
    });

    // The header names shop only: "these namespaces" would say otherwise.
    it("leaves out a namespace in= names where the user may not list workloads, and says so", async () => {
      state.listsIn = { pay: new ApiError(403, "Forbidden", { error: "forbidden", message: "your Kubernetes permissions do not allow listing deployments here" }) };
      state.answers = { shop: { unrecorded: ["secrets"] }, pay: { unrecorded: EVERY_KIND } };
      renderPage("/apps/shop/web?in=pay");
      expect(await screen.findByText("Your user isn't allowed to list workloads in pay, so this page leaves it out.")).toBeInTheDocument();
      expect(document.querySelector("header")).toHaveTextContent("Namespace shop");
      expect(document.querySelector("header")).not.toHaveTextContent(/Namespaces|pay, shop/);
      expect(await within(changesPanel()).findByText(/^KubeGlass doesn't record changes to secrets in this namespace/)).toBeInTheDocument();
      expect(changesPanel()).not.toHaveTextContent(/these namespaces|only in shop/);
      expect(apiClient.get).not.toHaveBeenCalledWith(expect.stringContaining("/api/v1/changes?namespace=pay"), expect.anything());
    });

    it("says which namespaces in= names it couldn't list workloads in", async () => {
      state.listsIn = { pay: new TypeError("Failed to fetch") };
      renderPage("/apps/shop/web?in=pay");
      // After the one retry kubeRetry allows a failure that isn't the user's.
      expect(await screen.findByText("Couldn't list workloads in pay, so this page leaves it out.", {}, { timeout: 3000 })).toBeInTheDocument();
    });

    it("says its changes couldn't be loaded when no namespace's came", async () => {
      state.answers = { shop: new TypeError("Failed to fetch") };
      renderPage("/apps/shop/web");
      expect(await within(changesPanel()).findByText("Couldn't load recent changes")).toBeInTheDocument();
      expect(within(changesPanel()).getByRole("button", { name: "Try again" })).toBeInTheDocument();
      expect(changesPanel()).not.toHaveTextContent(/changed|record/);
    });
  });

  it("says when there's no such application and where to look", () => {
    renderPage("/apps/shop/nothing");
    expect(screen.getByRole("heading", { name: "No application called nothing in shop" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Show applications in shop" })).toHaveAttribute("href", "/apps?ns=shop");
  });
});
