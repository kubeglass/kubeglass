// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, createRoutesFromElements, Outlet, Route, RouterProvider, useParams } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

import type { ProblemRow } from "@/hooks/cluster/useProblems";
import { useLeaveBlocker } from "@/hooks/ui/useLeaveBlocker";
import type { Row } from "@/kinds/types";
import { setLeaveGuard } from "@/lib/leave-guard";
import { useAppStore } from "@/stores/appStore";
import { useTerminalStore } from "@/stores/terminalStore";
import type { PermissionCheck, PermissionResult } from "@/types";

interface ObjectsMock { problems?: ProblemRow[]; problemsResult?: object; rows: Row[]; refused?: string[]; failed?: string[]; pending: boolean; error: unknown; canI: (c: PermissionCheck) => PermissionResult | undefined; checks: PermissionCheck[]; batch: (c: PermissionCheck) => boolean; binding?: string; forwards: boolean; asked: PermissionCheck[][] }
const { state } = vi.hoisted((): { state: ObjectsMock } => ({
  state: { rows: [], pending: false, error: null, canI: (c) => ({ ...c, allowed: true }), checks: [], batch: () => true, forwards: false, asked: [] },
}));
vi.mock("@/hooks/operations/usePortForwards", async (orig) => ({ ...(await orig<object>()), usePortForwardAvailable: () => state.forwards }));
vi.mock("@/hooks/security/can-i", () => ({
  askCanI: (checks: PermissionCheck[]) => {
    state.asked.push(checks);
    return Promise.resolve({ user: "me", results: checks.map((c) => ({ ...c, allowed: state.batch(c), requiredBinding: state.batch(c) ? undefined : state.binding })) });
  },
}));
vi.mock("@/hooks/security/useCanI", () => ({
  useCanIResult: (c: PermissionCheck) => {
    state.checks.push(c);
    return state.canI(c);
  },
}));
vi.mock("@/components/dialogs/CreateResourceDialog", () => ({
  CreateResourceDialog: ({ initialTemplateKey }: { initialTemplateKey?: string }) => <div role="dialog">create {initialTemplateKey}</div>,
}));
vi.mock("@/kinds/useObjects", async (orig) => ({
  ...(await orig<object>()),
  useObjects: () => ({ data: state.pending ? undefined : { rows: state.rows, refused: state.refused, failed: state.failed }, isLoading: false, error: state.error, live: true, pollMs: 30_000, updatedAt: 0, refetch: () => {} }),
}));
const { usageAgain, usage } = vi.hoisted((): { usageAgain: Mock; usage: { data: unknown; isFetching?: boolean; isPending?: boolean; isPlaceholderData?: boolean } } => ({ usageAgain: vi.fn(), usage: { data: undefined } }));
vi.mock("@/hooks/cluster/useProblems", async (orig) => {
  const real = await orig<{ useProblems: (ns: string, enabled?: boolean) => unknown }>();
  return { ...real, useProblems: (ns: string, enabled?: boolean) => state.problemsResult ?? (state.problems ? { data: { data: state.problems }, isPending: false, failureCount: 0 } : real.useProblems(ns, enabled)) };
});
vi.mock("@/hooks/observability/useMetrics", async (orig) => ({
  ...(await orig<object>()),
  useNamespacePodMetrics: () => usage,
  useUsageAgainWhereListed: usageAgain,
}));

import { ConfirmProvider } from "@/components/dialogs/ConfirmDialog";
import { kubeToast } from "@/components/notifications/Toast";

import ResourceListPage from "../ResourceListPage";

function Detail() {
  const p = useParams();
  return <div>detail {p.ns}/{p.name}</div>;
}

/** The app's blocker, as App has it: route changes ask before they drop the pane's unsaved work. */
function Blocking() {
  useLeaveBlocker();
  return <Outlet />;
}

function renderList(path = "/resources/pods") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(createRoutesFromElements(
    <Route element={<Blocking />}>
      <Route path="/resources/pods" element={<ResourceListPage kindName="pods" />} />
      <Route path="/resources/pods/:ns/:name" element={<Detail />} />
      <Route path="/resources/namespaces" element={<ResourceListPage kindName="namespaces" />} />
      <Route path="/resources/namespaces/:name" element={<Detail />} />
      <Route path="/resources/events" element={<ResourceListPage kindName="events" />} />
    </Route>,
  ), { initialEntries: [path] });
  return Object.assign(render(
    <QueryClientProvider client={qc}>
      <RouterProvider router={router} />
      <ConfirmProvider />
    </QueryClientProvider>,
  ), { router });
}

const pod = (name: string, ns: string, labels: Record<string, string>, summary: Row["summary"]): Row => ({
  obj: { apiVersion: "v1", kind: "Pod", metadata: { name, namespace: ns, uid: name, labels, creationTimestamp: new Date().toISOString() }, spec: { nodeName: "n1" } },
  summary,
});

describe("ResourceListPage", () => {
  // jsdom lays nothing out; give elements a size so the virtual list renders rows.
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
    useAppStore.setState({ currentNamespace: "all", readOnly: false } as never);
    localStorage.clear();
    state.canI = (c) => ({ ...c, allowed: true });
    state.checks = [];
    state.pending = false;
    state.error = null;
    state.refused = undefined;
    state.failed = undefined;
    Object.assign(usage, { data: undefined, isFetching: false, isPending: false, isPlaceholderData: false });
    state.problems = undefined;
    state.problemsResult = undefined;
    state.rows = [
      pod("web-1", "shop", { app: "web" }, { tone: "error", state: "CrashLoopBackOff", ready: "0/1", restarts: 12, problem: "CrashLoop", container: "main", message: "back-off 5m0s" }),
      pod("api-1", "shop", { app: "api" }, { tone: "ok", state: "Running", ready: "1/1" }),
    ];
  });

  it("shows each object as a link with its status and what's wrong", () => {
    renderList();
    const link = screen.getByRole("link", { name: "web-1" });
    expect(link).toHaveAttribute("href", "/resources/pods/shop/web-1");
    const row = link.closest("[role=row]") as HTMLElement;
    expect(within(row).getByText("CrashLoopBackOff")).toBeInTheDocument();
    expect(row).toHaveTextContent(/Crash-looping · main · 12 restarts in \d+s · back-off 5m0s/);
    expect(within(row).getByRole("link", { name: "shop" })).toHaveAttribute("href", "/resources/pods?ns=shop");
  });

  // The viewer's All namespaces said "27 items" from two of its three allowed
  // namespaces, kube-system's 403 dropped without a word.
  it("names the allowed namespaces the list leaves out", () => {
    state.refused = ["kube-system"];
    state.failed = ["gone", "lost"];
    renderList();
    expect(screen.getByText("Your user isn't allowed to list Pods in kube-system, so the list leaves it out. Couldn't list Pods in gone and lost, so the list leaves them out.")).toBeInTheDocument();
  });

  // metrics-server down: every pod's CPU and memory read "–" without a word.
  it("names the allowed namespaces whose usage couldn't be read", () => {
    usage.data = Object.assign(new Map(), { failed: ["gone", "lost"] });
    renderList();
    expect(screen.getByText("Couldn't read the CPU and memory of the pods in gone and lost.")).toBeInTheDocument();
  });

  // Without metrics-server every pod's CPU and memory read "–", two columns of dashes.
  it("leaves out CPU and memory while no pod has usage, and keeps them while it is on its way", () => {
    usage.data = new Map();
    const none = renderList();
    expect(screen.queryByRole("columnheader", { name: "CPU" })).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Memory" })).toBeNull();
    none.unmount();
    Object.assign(usage, { data: undefined, isFetching: true, isPending: true });
    const reading = renderList();
    expect(screen.getByRole("columnheader", { name: "CPU" })).toBeInTheDocument();
    reading.unmount();
    // Another namespace's usage, shown until this one's comes, matches no row here.
    Object.assign(usage, { data: new Map([["other/x", { cpuCores: 1, memoryBytes: 1 }]]), isPending: false, isPlaceholderData: true });
    const previous = renderList();
    expect(screen.getByRole("columnheader", { name: "Memory" })).toBeInTheDocument();
    previous.unmount();
    Object.assign(usage, { data: new Map([["shop/api-1", { podName: "api-1", namespace: "shop", cpuCores: 0.01, cpuUsagePercent: 10, memoryBytes: 2 ** 20, memoryUsagePercent: 5 }]]), isFetching: false, isPlaceholderData: false });
    renderList();
    expect(screen.getByRole("columnheader", { name: "CPU" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Memory" })).toBeInTheDocument();
  });

  // After a RoleBinding the list read kube-system's pods, and their usage stayed "–" for five minutes.
  it("tells the usage which allowed namespaces the list can't read, so it asks again where it now can", () => {
    state.pending = true;
    const first = renderList();
    expect(usageAgain).toHaveBeenLastCalledWith("all", undefined);
    first.unmount();
    state.pending = false;
    state.refused = ["kube-system"];
    const second = renderList();
    expect(usageAgain).toHaveBeenLastCalledWith("all", ["kube-system"]);
    second.unmount();
    state.refused = undefined;
    renderList();
    expect(usageAgain).toHaveBeenLastCalledWith("all", []);
  });

  // Open the list put the fold's 1,000 names in the address; now the fold's key, and the list says what it shows.
  it("shows only a fold's objects from Needs attention, says so, and shows all again", async () => {
    const pending = { tone: "error", state: "Pending", problem: "Unschedulable" } as Row["summary"];
    state.problems = [{
      group: "", version: "v1", resource: "pods", kind: "Pod", namespace: "batch", name: "job-1", uid: "job-1", count: 2,
      summary: { tone: "error", state: "Pending", problem: "Unschedulable" }, alike: { key: "Unschedulable/1f2e", names: ["job-1", "job-2"] },
    }];
    state.rows = [pod("job-1", "batch", {}, pending), pod("job-2", "batch", {}, pending), pod("job-3", "batch", {}, pending), { ...pod("job-1", "other", {}, pending), obj: { ...pod("job-1", "other", {}, pending).obj, metadata: { name: "job-1", namespace: "other", uid: "other-job-1" } } }];
    const { router } = renderList("/resources/pods?fold=Unschedulable%2F1f2e");
    expect(await screen.findByText("From Needs attention: 2 pods can't be scheduled.")).toBeInTheDocument();
    // The live region is the note, not its button, which it read out with each change of the count.
    const note = screen.getByRole("status", { name: "" });
    expect(note).toHaveTextContent(/^From Needs attention: 2 pods can't be scheduled\.$/);
    expect(within(note).queryByRole("button")).toBeNull();
    expect(screen.getAllByRole("link", { name: "job-1" }).map((a) => a.getAttribute("href"))).toEqual(["/resources/pods/batch/job-1"]);
    expect(screen.getByRole("link", { name: "job-2" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "job-3" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(await screen.findByRole("link", { name: "job-3" })).toBeInTheDocument();
    expect(router.state.location.search).not.toContain("fold");
  });

  // On a cluster that didn't answer, it said "Finding…" for as long as Problems kept trying.
  it("says it couldn't read Needs attention once Problems has failed, while it still tries", async () => {
    state.problemsResult = { data: undefined, isError: false, isPending: true, failureCount: 1 };
    renderList("/resources/pods?fold=Unschedulable%2F1f2e");
    expect(await screen.findByText("Needs attention couldn't be read to find the group, so every object shows.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "api-1" })).toBeInTheDocument();
  });

  // After another namespace was picked, the fold wasn't in its Problems, and the note said its problem had ended.
  it("drops the fold when another namespace is picked", async () => {
    const pending = { tone: "error", state: "Pending", problem: "Unschedulable" } as Row["summary"];
    state.problems = [{
      group: "", version: "v1", resource: "pods", kind: "Pod", namespace: "batch", name: "job-1", uid: "job-1", count: 2,
      summary: { tone: "error", state: "Pending", problem: "Unschedulable" }, alike: { key: "Unschedulable/1f2e", names: ["job-1", "job-2"] },
    }];
    state.rows = [pod("job-1", "batch", {}, pending), pod("job-2", "batch", {}, pending), pod("web-1", "shop", {}, pending)];
    const { router } = renderList("/resources/pods?fold=Unschedulable%2F1f2e");
    expect(await screen.findByText("From Needs attention: 2 pods can't be scheduled.")).toBeInTheDocument();
    await act(async () => { useAppStore.setState({ currentNamespace: "batch" }); });
    expect(router.state.location.search).toContain("fold");
    state.problems = [];
    await act(async () => { useAppStore.setState({ currentNamespace: "shop" }); });
    await waitFor(() => expect(router.state.location.search).not.toContain("fold"));
    expect(screen.queryByText(/^The group from Needs attention is gone/)).toBeNull();
  });

  it("says when the fold it was opened for is gone, and shows every object", async () => {
    state.problems = [];
    renderList("/resources/pods?fold=Unschedulable%2F1f2e");
    expect(await screen.findByText(/^The group from Needs attention is gone/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "api-1" })).toBeInTheDocument();
  });

  it("filters by label and narrows to the objects that need attention", () => {
    renderList();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "app=api" } });
    expect(screen.queryByRole("link", { name: "web-1" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "api-1" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /1 needs attention/ }));
    expect(screen.queryByRole("link", { name: "api-1" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "web-1" })).toBeInTheDocument();
  });

  it("moves with j and k in the order shown and opens with Enter", () => {
    renderList();
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: "k" });
    // Worst first: web-1 is crash-looping, api-1 runs.
    expect(document.querySelector("[data-focused]")).toHaveTextContent("web-1");
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: "Enter" });
    expect(screen.getByText("detail shop/api-1")).toBeInTheDocument();
  });

  it("offers Create when RBAC allows it in the namespace, and says why not otherwise", async () => {
    useAppStore.setState({ currentNamespace: "shop" } as never);
    renderList();
    expect(state.checks.at(-1)).toEqual({ verb: "create", resource: "pods", group: "", namespace: "shop" });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("create pods");
  });

  it("disables Create with the reason when RBAC denies it", () => {
    state.canI = (c) => ({ ...c, allowed: false, requiredBinding: "You need a RoleBinding that grants create on pods." });
    renderList();
    const create = screen.getByRole("button", { name: "Create" });
    expect(create).toHaveAttribute("aria-disabled", "true");
    expect(document.getElementById(create.getAttribute("aria-describedby") ?? "")).toHaveTextContent("You can't create Pods in default.");
    fireEvent.click(create);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("reads !term, /regex/ and -l, and says how in the box", () => {
    renderList();
    const box = screen.getByRole("searchbox");
    fireEvent.change(box, { target: { value: "!Running" } });
    expect(screen.queryByRole("link", { name: "api-1" })).toBeNull();
    expect(screen.getByRole("link", { name: "web-1" })).toBeInTheDocument();
    expect(screen.getByText("Not")).toBeInTheDocument();
    fireEvent.change(box, { target: { value: "/^api-\\d$/" } });
    expect(screen.queryByRole("link", { name: "web-1" })).toBeNull();
    expect(screen.getByText("Regex")).toBeInTheDocument();
    fireEvent.change(box, { target: { value: "-l app in (web" } });
    expect(screen.getByText("Bad selector")).toBeInTheDocument();
    fireEvent.change(box, { target: { value: "-l app in (web)" } });
    expect(screen.getByText("Selector")).toBeInTheDocument();
  });

  it("z shows only what needs attention and w the wide columns", () => {
    renderList();
    fireEvent.keyDown(document, { key: "z" });
    expect(screen.queryByRole("link", { name: "api-1" })).toBeNull();
    fireEvent.keyDown(document, { key: "z" });
    expect(screen.getByRole("link", { name: "api-1" })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Pod IP" })).toBeNull();
    fireEvent.keyDown(document, { key: "w" });
    expect(screen.getByRole("columnheader", { name: "Pod IP" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "w" });
    expect(screen.queryByRole("columnheader", { name: "Pod IP" })).toBeNull();
  });

  // Events have no status, so z left none; k9s's Ctrl-Z on events keeps Warning and Error ones.
  it("z shows only the Warning events on Events, which the button counts", () => {
    const event = (name: string, type: string, reason: string): Row => ({
      obj: { apiVersion: "v1", kind: "Event", metadata: { name, namespace: "shop", uid: name, creationTimestamp: new Date().toISOString() }, type, reason, message: reason, involvedObject: { apiVersion: "v1", kind: "Pod", namespace: "shop", name: "web-1" } },
    });
    state.rows = [event("web-1.1", "Warning", "BackOff"), event("web-1.2", "Normal", "Pulled")];
    renderList("/resources/events");
    expect(screen.getByRole("button", { name: /1 needs attention/ })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "z" });
    expect(screen.getByRole("link", { name: "BackOff" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Pulled" })).toBeNull();
    fireEvent.keyDown(document, { key: "z" });
    expect(screen.getByRole("link", { name: "Pulled" })).toBeInTheDocument();
  });

  it("sorts restarts highest first with Shift-R, and the other way again", () => {
    state.rows = [
      pod("a", "shop", {}, { tone: "ok", state: "Running", ready: "1/1", restarts: 3 }),
      pod("b", "shop", {}, { tone: "ok", state: "Running", ready: "1/1", restarts: 40 }),
      pod("c", "shop", {}, { tone: "ok", state: "Running", ready: "1/1" }),
    ];
    renderList();
    const names = () => screen.getAllByRole("link").filter((l) => l.hasAttribute("data-row-link") && l.textContent !== "shop").map((l) => l.textContent);
    fireEvent.keyDown(document, { key: "R", shiftKey: true });
    expect(names()).toEqual(["b", "a", "c"]);
    fireEvent.keyDown(document, { key: "R", shiftKey: true });
    expect(names()).toEqual(["c", "a", "b"]);
  });

  it("Shift-Space selects the rows from the last one picked", () => {
    state.rows = ["a", "b", "c", "d"].map((n) => pod(n, "shop", {}, { tone: "ok", state: "Running", ready: "1/1" }));
    renderList();
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: " " });
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: " ", shiftKey: true });
    expect(screen.getByText("3 selected")).toBeInTheDocument();
    expect([...document.querySelectorAll("[role=row][aria-selected=true] a.kg-list-link")].map((a) => a.textContent)).toEqual(["a", "b", "c"]);
  });

  it("opens a row's menu on a right-click and on Shift+F10, with the keys on the right", () => {
    renderList();
    fireEvent.contextMenu(screen.getByRole("link", { name: "web-1" }));
    const menu = screen.getByRole("menu", { name: "Actions for web-1" });
    expect(within(menu).getByRole("menuitem", { name: /^Logs\s*l$/ })).toHaveAttribute("aria-keyshortcuts", "l");
    expect(within(menu).getByRole("menuitem", { name: /Force delete/ })).toHaveAttribute("aria-keyshortcuts", "Shift+K");
    fireEvent.keyDown(within(menu).getAllByRole("menuitem")[0]!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: "F10", shiftKey: true });
    expect(screen.getByRole("menu", { name: "Actions for api-1" })).toBeInTheDocument();
  });

  it("Shift-K asks to force-delete the pod with no grace period", async () => {
    renderList();
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: "K", shiftKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Force delete Pod web-1?" });
    expect(within(dialog).getByLabelText("Grace period (seconds)")).toHaveValue("0");
  });

  it("Shift-L opens the focused pod's logs in the dock and Shift-E its YAML, and j goes on in the list", async () => {
    useTerminalStore.setState({ sessions: [], activeSessionId: null, isPanelOpen: false });
    renderList();
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: "L", shiftKey: true });
    // Once the server says the user may read its logs.
    await waitFor(() => expect(useTerminalStore.getState().sessions).toHaveLength(1));
    fireEvent.keyDown(document, { key: "E", shiftKey: true });
    const tabs = useTerminalStore.getState().sessions;
    expect(tabs.map((s) => [s.type, s.namespace, s.pod ?? s.object?.name])).toEqual([["pod-logs", "shop", "web-1"], ["yaml-edit", "shop", "web-1"]]);
    expect(tabs[1]!.object).toMatchObject({ kind: "Pod", plural: "pods", group: "", namespace: "shop" });
    expect(useTerminalStore.getState().isPanelOpen).toBe(true);
    // The same keys again go to the tabs already open.
    fireEvent.keyDown(document, { key: "L", shiftKey: true });
    expect(useTerminalStore.getState().sessions).toHaveLength(2);
    fireEvent.keyDown(document, { key: "j" });
    expect(document.querySelector("[data-focused]")).toHaveTextContent("api-1");
    useTerminalStore.setState({ sessions: [], activeSessionId: null, isPanelOpen: false });
  });

  it("disables a pod's Shell, with why, where the user may not exec in its namespace", async () => {
    state.batch = (c) => !(c.subresource === "exec" && c.namespace === "shop");
    state.rows = [pod("web-1", "shop", {}, { tone: "ok", state: "Running" }), pod("api-1", "dev", {}, { tone: "ok", state: "Running" })];
    try {
      renderList();
      const rowOf = (name: string) => screen.getByRole("link", { name }).closest("[role=row]") as HTMLElement;
      await waitFor(() => expect(within(rowOf("web-1")).getByRole("button", { name: /Shell/ })).toBeDisabled());
      expect(within(rowOf("web-1")).getByRole("button", { name: /^Permission denied/ })).toBeInTheDocument();
      expect(within(rowOf("api-1")).getByRole("button", { name: /Shell/ })).toBeEnabled();
    } finally {
      state.batch = () => true;
    }
  });

  it("says why, instead of opening anything, when s, l, p, Shift-L or Shift-F asks for what the user may not do in the pod's namespace", async () => {
    const refused = vi.spyOn(kubeToast, "refused").mockImplementation(() => {});
    state.batch = (c) => c.namespace !== "shop" || !["exec", "log", "portforward"].includes(c.subresource ?? "");
    state.canI = (c) => ({ ...c, allowed: true });
    state.rows = [pod("web-1", "shop", {}, { tone: "ok", state: "Running" })];
    state.forwards = true;
    useTerminalStore.setState({ sessions: [], activeSessionId: null, isPanelOpen: false });
    try {
      renderList();
      const row = screen.getByRole("link", { name: "web-1" }).closest("[role=row]") as HTMLElement;
      // The row's buttons say why too.
      await waitFor(() => expect(within(row).getByRole("button", { name: /Shell/ })).toBeDisabled());
      expect(within(row).getByRole("button", { name: /Logs/ })).toBeDisabled();
      fireEvent.keyDown(document, { key: "j" });
      for (const key of ["s", "l", "p", "L", "F"]) fireEvent.keyDown(document, { key, shiftKey: key === "L" || key === "F" });
      await waitFor(() => expect(refused).toHaveBeenCalledTimes(5));
      // Each as its answer comes.
      expect(refused.mock.calls.map(([title]) => title).sort()).toEqual([
        "You don't have permission to open a shell in pods",
        "You don't have permission to port-forward to pods",
        "You don't have permission to view pod logs",
        "You don't have permission to view pod logs",
        "You don't have permission to view pod logs",
      ]);
      expect(screen.getByRole("heading", { name: "Pods" })).toBeInTheDocument();
      expect(screen.queryByText(/^detail /)).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(useTerminalStore.getState().sessions).toEqual([]);
    } finally {
      state.batch = () => true;
      state.forwards = false;
      refused.mockRestore();
    }
  });

  it("gives the reason the server has for a refused key, as the button's tooltip does", async () => {
    const refused = vi.spyOn(kubeToast, "refused").mockImplementation(() => {});
    const binding = "Ask for a RoleBinding that grants create on pods/exec in shop.";
    state.batch = (c) => c.subresource !== "exec";
    state.binding = binding;
    state.rows = [pod("web-1", "shop", {}, { tone: "ok", state: "Running" })];
    try {
      renderList();
      fireEvent.keyDown(document, { key: "j" });
      fireEvent.keyDown(document, { key: "s" });
      await waitFor(() => expect(refused).toHaveBeenCalledWith("You don't have permission to open a shell in pods", binding));
    } finally {
      state.batch = () => true;
      state.binding = undefined;
      refused.mockRestore();
    }
  });

  // A viewer was offered Delete, Force delete and Edit YAML on every row, and the keys opened their dialogs.
  it("says in a row's menu why a refused action is off, and its key says why instead of opening a dialog", async () => {
    const refused = vi.spyOn(kubeToast, "refused").mockImplementation(() => {});
    const reads = new Set(["get", "list", "watch"]);
    state.batch = (c) => c.namespace !== "shop" || reads.has(c.verb);
    state.rows = [pod("web-1", "shop", {}, { tone: "ok", state: "Running" }), pod("api-1", "dev", {}, { tone: "ok", state: "Running" })];
    try {
      renderList();
      const rowOf = (name: string) => screen.getByRole("link", { name }).closest("[role=row]") as HTMLElement;
      fireEvent.click(within(rowOf("web-1")).getByRole("button", { name: "More actions" }));
      const menu = await screen.findByRole("menu");
      const item = (name: RegExp) => within(menu).getByRole("menuitem", { name });
      await waitFor(() => expect(item(/^Delete/)).toHaveAttribute("aria-disabled", "true"));
      expect(item(/^Delete/)).toHaveAccessibleDescription("Needs permission to delete pods in shop");
      expect(item(/^Force delete/)).toHaveAccessibleDescription("Needs permission to delete pods in shop");
      // The YAML editor saves with a patch.
      expect(item(/^Edit YAML/)).toHaveAccessibleDescription("Needs permission to patch pods in shop");
      expect(item(/^Logs\s*l$/)).not.toHaveAttribute("aria-disabled");
      // Choosing it does nothing, and the menu stays.
      fireEvent.click(item(/^Delete/));
      expect(screen.getByRole("menu")).toBeInTheDocument();
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.keyDown(item(/^Delete/), { key: "Escape" });

      // Another namespace's row may.
      fireEvent.click(within(rowOf("api-1")).getByRole("button", { name: "More actions" }));
      const other = await screen.findByRole("menu");
      await waitFor(() => expect(state.asked.some((b) => b.some((c) => c.namespace === "dev" && c.verb === "delete"))).toBe(true));
      expect(within(other).getByRole("menuitem", { name: /^Delete/ })).not.toHaveAttribute("aria-disabled");
      fireEvent.keyDown(within(other).getAllByRole("menuitem")[0]!, { key: "Escape" });

      fireEvent.keyDown(document, { key: "j" });
      expect(document.querySelector("[data-focused]")).toHaveTextContent("web-1");
      fireEvent.keyDown(document, { key: "d", ctrlKey: true });
      fireEvent.keyDown(document, { key: "K", shiftKey: true });
      fireEvent.keyDown(document, { key: "e" });
      await waitFor(() => expect(refused).toHaveBeenCalledTimes(3));
      expect(refused.mock.calls.map(([title]) => title)).toEqual([
        "You don't have permission to delete pods",
        "You don't have permission to delete pods",
        "You don't have permission to patch pods",
      ]);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByText(/^detail /)).toBeNull();
    } finally {
      state.batch = () => true;
      refused.mockRestore();
    }
  });

  it("asks about a namespace's rows once, not once per row, and by name only for what the namespace refuses", async () => {
    state.batch = (c) => c.verb !== "delete" || c.name === "web-2";
    state.rows = [1, 2, 3].map((n) => pod(`web-${n}`, "shop", {}, { tone: "ok", state: "Running" }));
    state.asked = [];
    try {
      renderList();
      const rowOf = (name: string) => screen.getByRole("link", { name }).closest("[role=row]") as HTMLElement;
      for (const name of ["web-1", "web-2", "web-3"]) {
        fireEvent.click(within(rowOf(name)).getByRole("button", { name: "More actions" }));
        const menu = await screen.findByRole("menu");
        const del = within(menu).getByRole("menuitem", { name: /^Delete/ });
        // A Role that names web-2 lets the user delete it.
        if (name === "web-2") await waitFor(() => expect(state.asked.some((b) => b.some((c) => c.name === "web-2"))).toBe(true));
        else await waitFor(() => expect(del).toHaveAttribute("aria-disabled", "true"));
        expect(del.hasAttribute("aria-disabled")).toBe(name !== "web-2");
        fireEvent.keyDown(del, { key: "Escape" });
      }
      const rowBatches = state.asked.filter((b) => b.some((c) => c.verb === "delete"));
      expect(rowBatches.filter((b) => b.every((c) => !c.name))).toHaveLength(1);
      expect(rowBatches.filter((b) => b.some((c) => c.name)).map((b) => b[0]!.name)).toEqual(["web-1", "web-2", "web-3"]);
    } finally {
      state.batch = () => true;
    }
  });

  it("offers no shell for a pod that has finished", () => {
    state.rows = [{ ...pod("done-1", "shop", {}, { tone: "neutral", state: "Completed", ready: "0/1" }), obj: { ...pod("done-1", "shop", {}, undefined).obj, status: { phase: "Succeeded" } } }];
    renderList();
    const row = screen.getByRole("link", { name: "done-1" }).closest("[role=row]") as HTMLElement;
    expect(within(row).getByRole("button", { name: /Logs/ })).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: /Shell/ })).toBeNull();
  });

  it("shows the favorite namespaces by the filter, on keys 0 to 9", () => {
    useAppStore.setState({ currentContext: "kind", recentNamespaces: { kind: ["shop", "web"] }, pinnedNamespaces: [] } as never);
    renderList();
    const chips = screen.getByRole("group", { name: "Namespaces on keys 0 to 9" });
    expect(chips).toHaveTextContent("0all1shop2web");
    fireEvent.keyDown(document, { key: "2" });
    expect(useAppStore.getState().currentNamespace).toBe("web");
    // A namespace keeps its number, as in k9s: 2 is web whatever was picked last.
    expect(chips).toHaveTextContent("0all1shop2web");
    fireEvent.keyDown(document, { key: "1" });
    expect(useAppStore.getState().currentNamespace).toBe("shop");
    expect(chips).toHaveTextContent("0all1shop2web");
    fireEvent.click(within(chips).getByRole("button", { name: /all/ }));
    expect(useAppStore.getState().currentNamespace).toBe("all");
  });

  it("Enter on a namespace switches to it and goes back to the list before", () => {
    state.rows = [{ obj: { apiVersion: "v1", kind: "Namespace", metadata: { name: "shop", uid: "ns-shop", creationTimestamp: new Date().toISOString() } }, summary: { tone: "neutral", state: "Active" } }];
    renderList("/resources/namespaces");
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: "Enter" });
    expect(useAppStore.getState().currentNamespace).toBe("shop");
    expect(screen.getByRole("heading", { name: "Pods" })).toBeInTheDocument();
  });

  it("says when nothing matches and offers to clear the filter", () => {
    renderList("/resources/pods?q=nothing-like-this");
    expect(screen.getByText(/Nothing matches/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(screen.getByRole("link", { name: "web-1" })).toBeInTheDocument();
  });
});

describe("ResourceListPage beside a pane", () => {
  const matchMedia = window.matchMedia;
  beforeAll(() => {
    // A wide screen.
    window.matchMedia = ((query: string) => ({ ...matchMedia(query), matches: query.includes("min-width: 1280px") }));
  });
  afterAll(() => { window.matchMedia = matchMedia; });
  beforeEach(() => {
    useAppStore.setState({ currentNamespace: "all", detailPane: true } as never);
    state.rows = [
      pod("web-1", "shop", { app: "web" }, { tone: "ok", state: "Running", ready: "1/1" }),
      pod("api-1", "shop", { app: "api" }, { tone: "ok", state: "Running", ready: "1/1" }),
    ];
  });

  it("opens a clicked object beside the list, follows the keys and closes on Escape", async () => {
    renderList();
    fireEvent.click(screen.getByRole("link", { name: "web-1" }));
    expect(await screen.findByRole("complementary", { name: "Pod web-1" })).toBeInTheDocument();
    expect(screen.queryByText("detail shop/web-1")).toBeNull();

    // Sorted by name, api-1 is above web-1.
    fireEvent.keyDown(document, { key: "k" });
    expect(await screen.findByRole("complementary", { name: "Pod api-1" }, { timeout: 2000 })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("leaves a click with a modifier to the browser, and Enter opens the object's own page", () => {
    renderList();
    fireEvent.click(screen.getByRole("link", { name: "web-1" }), { metaKey: true });
    expect(screen.queryByRole("complementary")).toBeNull();
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: "Enter" });
    expect(screen.getByText("detail shop/api-1")).toBeInTheDocument();
  });

  it("opens the next pod's logs unfiltered, on the tab the last one was on", async () => {
    const { router } = renderList("/resources/pods?sel=shop%2Fweb-1&tab=logs&container=app&filter=timeout&level=ERROR&lines=2000&at=2026-10-11T09%3A00%3A00Z");
    await screen.findByRole("complementary", { name: "Pod web-1" });
    fireEvent.keyDown(document, { key: "k" });
    await screen.findByRole("complementary", { name: "Pod api-1" }, { timeout: 2000 });
    const params = new URLSearchParams(router.state.location.search);
    expect(params.get("sel")).toBe("shop/api-1");
    expect(params.get("tab")).toBe("logs");
    for (const k of ["container", "filter", "level", "lines", "at"]) expect(params.has(k)).toBe(false);
  });

  it("follows the keys, not the pointer", async () => {
    renderList();
    fireEvent.click(screen.getByRole("link", { name: "web-1" }));
    await screen.findByRole("complementary", { name: "Pod web-1" });
    // The pointer passing over another row leaves the cursor, and the pane, where the click put them.
    fireEvent.mouseMove(screen.getByRole("link", { name: "api-1" }).closest("[role=row]")!);
    expect(document.querySelector("[data-focused]")).toHaveTextContent("web-1");
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.getByRole("complementary", { name: "Pod web-1" })).toBeInTheDocument();
  });
});

/**
 * Unsaved work in the pane (the YAML tab's edits, the values editor's, a
 * file transfer) asks before the list puts another object there or closes
 * it: a click on another row, j and k, Enter and Esc dropped it unasked.
 */
describe("ResourceListPage beside a pane with unsaved work in it", () => {
  const matchMedia = window.matchMedia;
  beforeAll(() => {
    window.matchMedia = ((query: string) => ({ ...matchMedia(query), matches: query.includes("min-width: 1280px") }));
  });
  afterAll(() => { window.matchMedia = matchMedia; });
  beforeEach(() => {
    useAppStore.setState({ currentNamespace: "all", detailPane: true } as never);
    state.rows = [
      pod("web-1", "shop", { app: "web" }, { tone: "ok", state: "Running", ready: "1/1" }),
      pod("api-1", "shop", { app: "api" }, { tone: "ok", state: "Running", ready: "1/1" }),
    ];
  });
  afterEach(() => setLeaveGuard("edits", null));

  /** web-1 in the pane, with YAML edits there; letting them go drops them, as the editor's unmount does. */
  async function editing() {
    renderList();
    fireEvent.click(screen.getByRole("link", { name: "web-1" }));
    await screen.findByRole("complementary", { name: "Pod web-1" });
    setLeaveGuard("edits", {
      page: "pane", tab: "yaml", views: ["", "edit"],
      ask: { title: "Discard your YAML edits?", description: "Your edits to web-1 aren't applied yet.", confirmLabel: "Discard edits", cancelLabel: "Keep editing" },
      onDiscard: () => setLeaveGuard("edits", null),
    });
  }
  // ConfirmDialog answers after its 150 ms exit animation, and only then does
  // the page act on the answer and render again: on a busy machine that takes
  // longer than the testing library's 1 s default.
  const slow = { timeout: 5000 };
  const answer = async (button: "Keep editing" | "Discard edits") => {
    const dialog = await screen.findByRole("dialog", { name: "Discard your YAML edits?" }, slow);
    fireEvent.click(within(dialog).getByRole("button", { name: button }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), slow);
  };

  it("asks before another row's object takes the pane's place, and keeps it when told to", async () => {
    await editing();
    fireEvent.click(screen.getByRole("link", { name: "api-1" }));
    await answer("Keep editing");
    expect(screen.getByRole("complementary", { name: "Pod web-1" })).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector("[data-focused]")).toHaveTextContent("web-1"));

    fireEvent.click(screen.getByRole("link", { name: "api-1" }));
    await answer("Discard edits");
    expect(await screen.findByRole("complementary", { name: "Pod api-1" })).toBeInTheDocument();
  });

  it("asks before j and k move the pane on, and the mark goes back to its object when kept", async () => {
    await editing();
    fireEvent.keyDown(document, { key: "k" });
    await answer("Keep editing");
    expect(screen.getByRole("complementary", { name: "Pod web-1" })).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector("[data-focused]")).toHaveTextContent("web-1"));
    fireEvent.keyDown(document, { key: "k" });
    await answer("Discard edits");
    expect(await screen.findByRole("complementary", { name: "Pod api-1" })).toBeInTheDocument();
  });

  it("asks before Enter opens another page and Esc closes the pane", async () => {
    await editing();
    fireEvent.keyDown(document, { key: "Enter" });
    await answer("Keep editing");
    expect(screen.queryByText("detail shop/web-1")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    await answer("Keep editing");
    expect(screen.getByRole("complementary", { name: "Pod web-1" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await answer("Discard edits");
    await waitFor(() => expect(screen.queryByRole("complementary")).toBeNull(), slow);
  });

  it("switches the namespace with Enter only once the work in the pane is let go", async () => {
    state.rows = ["shop", "web"].map((name) => ({ obj: { apiVersion: "v1", kind: "Namespace", metadata: { name, uid: `ns-${name}`, creationTimestamp: new Date().toISOString() } }, summary: { tone: "neutral", state: "Active" } }));
    renderList("/resources/namespaces");
    fireEvent.click(screen.getByRole("link", { name: "shop" }));
    await screen.findByRole("complementary", { name: "Namespace shop" });
    setLeaveGuard("edits", {
      page: "pane", tab: "yaml",
      ask: { title: "Discard your YAML edits?", description: "", confirmLabel: "Discard edits", cancelLabel: "Keep editing" },
      onDiscard: () => setLeaveGuard("edits", null),
    });
    fireEvent.keyDown(document, { key: "Enter" });
    await answer("Keep editing");
    expect(useAppStore.getState().currentNamespace).toBe("all");
    expect(screen.getByRole("complementary", { name: "Namespace shop" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Enter" });
    await answer("Discard edits");
    expect(await screen.findByRole("heading", { name: "Pods" })).toBeInTheDocument();
    expect(useAppStore.getState().currentNamespace).toBe("shop");
  });

  it("asks before a row's tab key takes the pane's object elsewhere, and not for the editor it is in", async () => {
    await editing();
    // e opens the editor the edits are in.
    fireEvent.keyDown(document, { key: "e" });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(document, { key: "l" });
    await answer("Keep editing");
    expect(screen.getByRole("complementary", { name: "Pod web-1" })).toBeInTheDocument();
  });
});

describe("ResourceListPage before and after the first answer", () => {
  beforeEach(() => {
    useAppStore.setState({ currentNamespace: "all", detailPane: false } as never);
    state.pending = false;
    state.error = null;
    state.rows = [
      pod("web-1", "shop", { app: "web" }, { tone: "ok", state: "Running", ready: "1/1" }),
      pod("api-1", "shop", { app: "api" }, { tone: "ok", state: "Running", ready: "1/1" }),
    ];
  });

  it("shows skeleton rows and no count until the first answer, never that there are none", () => {
    state.pending = true;
    renderList();
    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
    expect(screen.queryByText(/There are no/)).toBeNull();
    expect(screen.queryByText(/\d+ items?/)).toBeNull();
  });

  it("says in plain words why the list couldn't load, with no count", async () => {
    const { ApiError } = await import("@/lib/api");
    state.pending = true;
    state.error = new ApiError(503, "Service Unavailable", undefined);
    renderList();
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load Pods");
    expect(screen.getByText("The proxy or load balancer in front of KubeGlass says it can't handle the request right now.")).toBeInTheDocument();
    expect(screen.queryByText(/API Error 503/)).toBeNull();
    expect(screen.queryByText(/\d+ items?/)).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("blames Act As, not RBAC on the namespaces, when the server refuses the identity picked there", async () => {
    const { ApiError } = await import("@/lib/api");
    state.pending = true;
    state.error = new ApiError(403, "Forbidden", { error: "act_as_forbidden", message: "not allowed to act as this identity: \"ops\"" });
    renderList();
    expect(screen.getByText("You may not act as the user or groups you picked in Act As on this cluster.")).toBeInTheDocument();
    expect(screen.queryByText(/isn't allowed to list these/)).toBeNull();
  });

  it("says a cluster-wide kind the user may not list is cluster-wide, with no namespace to pick", async () => {
    const { ApiError } = await import("@/lib/api");
    state.pending = true;
    state.error = new ApiError(403, "Forbidden", { error: "forbidden", message: "namespaces is forbidden" });
    renderList("/resources/namespaces");
    expect(screen.getByText("You can't list Namespaces")).toBeInTheDocument();
    expect(screen.getByText("Namespaces are cluster-wide, and your Kubernetes user may not list them. Ask a cluster admin for permission to list them.")).toBeInTheDocument();
    expect(screen.queryByText(/Pick a namespace/)).toBeNull();
  });

  it("counts the objects in one noun, in the header and the footer", () => {
    renderList();
    expect(screen.getAllByText("2 items")).toHaveLength(2);
  });
});

/**
 * The page didn't give the list's keys the list's element, so with no
 * cursor j started at the first row however far the list was scrolled, and
 * Page Down moved ten rows, not a screen.
 */
describe("ResourceListPage's keys in a list scrolled down", () => {
  const ROW = 36;
  const HEADER = 33;
  const HEIGHT = 800;
  const box = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 1200, width: 1200, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
  const sizes = (["offsetHeight", "clientHeight"] as const).map((p) => [p, Object.getOwnPropertyDescriptor(HTMLElement.prototype, p)] as const);
  beforeEach(() => {
    useAppStore.setState({ currentNamespace: "all", readOnly: false } as never);
    localStorage.clear();
    state.canI = (c) => ({ ...c, allowed: true });
    state.pending = false;
    state.error = null;
    state.rows = Array.from({ length: 60 }, (_, i) => pod(`pod-${String(i).padStart(3, "0")}`, "shop", {}, { tone: "ok", state: "Running", ready: "1/1" }));
    // The grid is 800 px tall, its header 33 px and its rows 36 px, less its scroll.
    const height = (el: HTMLElement) => (el.getAttribute("role") === "grid" ? HEIGHT : el.matches("[role=row][data-index]") ? ROW : 0);
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get(this: HTMLElement) { return height(this); } });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get(this: HTMLElement) { return height(this); } });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const grid = this.closest<HTMLElement>("[role=grid]");
      if (!grid) return box(0, 0);
      if (this === grid) return box(0, HEIGHT);
      if (this.classList.contains("kg-list-header")) return box(0, HEADER);
      const row = this.closest<HTMLElement>("[role=row][data-index]");
      return row ? box(HEADER + Number(row.dataset.index) * ROW - grid.scrollTop, ROW) : box(0, 0);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const [p, d] of sizes) {
      if (d) Object.defineProperty(HTMLElement.prototype, p, d);
      else Reflect.deleteProperty(HTMLElement.prototype, p);
    }
  });

  it("starts j from the first row on screen, and moves a screen with Page Down", () => {
    renderList();
    const grid = screen.getByRole("grid");
    grid.scrollTop = 20 * ROW;
    fireEvent.scroll(grid);
    fireEvent.keyDown(document.body, { key: "j" });
    expect(document.querySelector("[data-focused]")).toHaveTextContent("pod-020");
    // 800 px of 36 px rows, less the one moved from.
    fireEvent.keyDown(document.body, { key: "PageDown" });
    expect(document.querySelector("[data-focused]")).toHaveTextContent("pod-041");
  });
});
