// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AlertRow, ProblemRow, ProblemsData } from "@/hooks/cluster/useProblems";
import { ApiError } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";

interface InboxState { rows: ProblemRow[]; answer: Partial<ProblemsData>; error: unknown; refetch: ReturnType<typeof vi.fn> }
const { state } = vi.hoisted((): { state: InboxState } => ({ state: { rows: [], answer: {}, error: null, refetch: vi.fn() } }));
vi.mock("@/hooks/cluster/useProblems", async (orig) => ({
  ...(await orig<object>()),
  useProblems: () => (state.error
    ? { data: undefined, isLoading: false, error: state.error, refetch: state.refetch }
    : { data: { data: state.rows, ...state.answer }, isLoading: false, error: null, refetch: state.refetch }),
  useClustersProblems: () => ({ data: [
    { context: "prod", reachable: true, counts: { error: 1, warn: 0 } },
    { context: "staging", reachable: true, counts: { error: 0, warn: 2 } },
    { context: "dev", reachable: true, counts: { error: 0, warn: 0 } },
  ] }),
}));

import { ProblemInbox } from "@/components/notifications/ProblemInbox";
import { ALERTS_KNOWN_KEY, inboxKey } from "@/hooks/cluster/useProblemInbox";

const row = (name: string, problem: string): ProblemRow => ({
  group: "apps", version: "v1", resource: "deployments", kind: "Deployment", namespace: "shop", name, uid: name, count: 1,
  summary: { tone: "error", state: problem, problem },
});

describe("ProblemInbox", () => {
  beforeEach(() => {
    state.rows = [row("api", "CrashLoop"), row("web", "ImagePull")];
    state.answer = {};
    state.error = null;
    state.refetch.mockReset();
    useAppStore.setState({ currentContext: "prod", notificationsPanelOpen: true, seenProblems: { prod: ["Deployment/shop/web/ImagePull"] } });
  });

  it("lists the cluster's problems with the new ones first, and other clusters with problems", () => {
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ProblemInbox /></MemoryRouter></QueryClientProvider>);
    const dialog = screen.getByRole("dialog", { name: "Needs attention" });
    expect(dialog).toHaveAttribute("data-holds-no-change");
    expect(within(dialog).getByText("1 new")).toBeInTheDocument();
    const items = within(screen.getByRole("list", { name: "What needs attention in prod" })).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("apiNew");
    expect(items[1]).toHaveTextContent("web");
    expect(items[1]).not.toHaveTextContent("New");
    expect(within(dialog).getByText("staging")).toBeInTheDocument();
    expect(within(dialog).queryByText("dev")).toBeNull();
  });

  // Closed, it sits past the right edge, and its shadow fell on the page there at every width.
  it("casts its shadow only while it is open", () => {
    useAppStore.setState({ notificationsPanelOpen: false });
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ProblemInbox /></MemoryRouter></QueryClientProvider>);
    const drawer = document.querySelector<HTMLElement>("[role=dialog][aria-labelledby=inbox-title]")!;
    expect(drawer.className).not.toMatch(/\bshadow-2xl\b/);
    act(() => { useAppStore.setState({ notificationsPanelOpen: true }); });
    expect(drawer.className).toMatch(/\bshadow-2xl\b/);
  });

  // Closed, it held every problem on every page: 4,867 of 6,912 elements with 600 problems.
  it("renders its list only while it is open, and while it slides out", () => {
    vi.useFakeTimers();
    try {
      state.rows = Array.from({ length: 100 }, (_, i) => row(`app-${i}`, "CrashLoop"));
      useAppStore.setState({ notificationsPanelOpen: false });
      render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ProblemInbox /></MemoryRouter></QueryClientProvider>);
      const drawer = document.querySelector<HTMLElement>("[role=dialog][aria-labelledby=inbox-title]")!;
      expect(drawer.querySelectorAll("li")).toHaveLength(0);
      act(() => { useAppStore.setState({ notificationsPanelOpen: true }); });
      expect(drawer.querySelectorAll("li")).toHaveLength(100 + 1);
      act(() => { useAppStore.setState({ notificationsPanelOpen: false }); });
      expect(drawer.querySelectorAll("li").length).toBeGreaterThan(0);
      act(() => { vi.advanceTimersByTime(1000); });
      expect(drawer.querySelectorAll("li")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists a row for several alike pods by how many, and opens their list", () => {
    state.rows = [{
      group: "", version: "v1", resource: "pods", kind: "Pod", namespace: "batch", name: "job-29", uid: "uid-job-29", count: 600,
      summary: { tone: "error", state: "Pending", problem: "Unschedulable" },
      alike: { key: "Unschedulable/1f2e", names: ["job-00", "job-01"] },
    }];
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ProblemInbox /></MemoryRouter></QueryClientProvider>);
    const item = within(screen.getByRole("list", { name: "What needs attention in prod" })).getAllByRole("listitem")[0]!;
    expect(item).toHaveTextContent("600 pods can't be scheduled");
    expect(item).not.toHaveTextContent("job-29");
    const open = new URL(within(item).getByRole("link").getAttribute("href")!, "http://x");
    expect([open.pathname, open.searchParams.get("ns"), open.searchParams.get("fold"), open.searchParams.get("q")]).toEqual(["/resources/pods", "batch", "Unschedulable/1f2e", null]);
  });

  // The same fold with other pods in it is the same problem, not a new one.
  it("keys a row for several alike pods by what they share, not the pod it names", () => {
    const fold = (name: string) => ({ kind: "Pod", namespace: "batch", name, summary: { tone: "error", state: "Pending", problem: "Unschedulable" }, alike: { key: "Unschedulable/1f2e", names: [] } } as const);
    expect(inboxKey(fold("job-29"))).toBe(inboxKey(fold("job-31")));
    expect(inboxKey({ ...fold("job-29"), alike: undefined })).not.toBe(inboxKey({ ...fold("job-31"), alike: undefined }));
  });

  it("calls nothing new in a cluster this browser hasn't had an answer from yet", () => {
    useAppStore.setState({ seenProblems: {} });
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ProblemInbox /></MemoryRouter></QueryClientProvider>);
    const dialog = screen.getByRole("dialog", { name: "Needs attention" });
    expect(within(dialog).queryByText("1 new")).toBeNull();
    expect(within(dialog).queryByText("New")).toBeNull();
  });

  it("marks what it showed as seen when it closes", () => {
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ProblemInbox /></MemoryRouter></QueryClientProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    act(() => {});
    expect(useAppStore.getState().seenProblems.prod).toEqual(expect.arrayContaining(["Deployment/shop/api/CrashLoop", "Deployment/shop/web/ImagePull"]));
  });

  it("keeps the mark that alerts were known once when it forgets what went away", () => {
    useAppStore.setState({ seenProblems: { prod: [ALERTS_KNOWN_KEY, "Deployment/shop/gone/CrashLoop"] } });
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ProblemInbox /></MemoryRouter></QueryClientProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    act(() => {});
    const seen = useAppStore.getState().seenProblems.prod;
    expect(seen).toContain(ALERTS_KNOWN_KEY);
    expect(seen).not.toContain("Deployment/shop/gone/CrashLoop");
  });

  // In the seconds after a server restart the answer has no alerts; closing the bell then forgot them, and they came back New.
  it("keeps what it saw of the alerts while the answer has none, unanswered or unavailable", () => {
    const pvc = "PersistentVolumeClaim/shop/data-0/AlertFiring";
    const alert = "Alert//TargetDown/alertname=TargetDown";
    for (const answer of [{ alerts: [], unanswered: ["alerts"] }, { alerts: [], unavailable: ["alerts"] }]) {
      state.answer = answer;
      useAppStore.setState({ notificationsPanelOpen: true, seenProblems: { prod: [ALERTS_KNOWN_KEY, pvc, alert, "Deployment/shop/gone/CrashLoop"] } });
      render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ProblemInbox /></MemoryRouter></QueryClientProvider>);
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      act(() => {});
      const seen = useAppStore.getState().seenProblems.prod;
      expect(seen).toEqual(expect.arrayContaining([ALERTS_KNOWN_KEY, pvc, alert]));
      expect(seen).not.toContain("Deployment/shop/gone/CrashLoop");
      cleanup();
    }
    // With the alerts answered, those that stopped are forgotten.
    state.answer = { alerts: [] };
    useAppStore.setState({ notificationsPanelOpen: true });
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ProblemInbox /></MemoryRouter></QueryClientProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    act(() => {});
    expect(useAppStore.getState().seenProblems.prod).not.toContain(pvc);
  });

  const show = () => render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ProblemInbox /></MemoryRouter></QueryClientProvider>);

  // It said all was well when it couldn't look, beside an Overview that said so.
  it("says it couldn't check, with Retry, when the problems didn't load", () => {
    state.error = new ApiError(403, "Forbidden", { error: "forbidden", message: "pods is forbidden" });
    show();
    const dialog = screen.getByRole("dialog", { name: "Needs attention" });
    expect(within(dialog).queryByText("Nothing needs attention.")).toBeNull();
    expect(within(dialog).getByText("Couldn't check for problems")).toBeInTheDocument();
    state.error = new ApiError(503, "Service Unavailable", { error: "unavailable", message: "no answer" });
    cleanup();
    show();
    fireEvent.click(screen.getByRole("button", { name: /Retry now|Try again/ }));
    expect(state.refetch).toHaveBeenCalled();
  });

  it("says what it couldn't check, in the Overview's words, instead of all good", () => {
    state.rows = [];
    const cases: [Partial<ProblemsData>, string][] = [
      [{ unavailable: ["pods", "deployments"] }, "Couldn't check pods and deployments"],
      [{ unanswered: ["pods"] }, "No answer for pods"],
      [{ notChecked: ["shop", "billing"] }, "Couldn't check shop and billing"],
      [{ notChecked: ["shop"], notCheckedRateLimited: true }, "Couldn't check shop within KubeGlass's rate limit"],
    ];
    for (const [answer, text] of cases) {
      state.answer = answer;
      show();
      const dialog = screen.getByRole("dialog", { name: "Needs attention" });
      expect(within(dialog).getByText(text)).toBeInTheDocument();
      expect(within(dialog).queryByText("Nothing needs attention.")).toBeNull();
      cleanup();
    }
    state.answer = {};
    show();
    expect(screen.getByText("Nothing needs attention.")).toBeInTheDocument();
  });

  // The Overview said 5 things need attention, the bell 4: it left out alerts that name no object.
  it("lists firing alerts that name no object, counts a new one, and marks it seen when it closes", () => {
    const alert: AlertRow = { name: "KubePersistentVolumeFillingUp", tone: "warn", severity: "warning", namespace: "monitoring", labels: { alertname: "KubePersistentVolumeFillingUp", persistentvolumeclaim: "prometheus-data" } };
    state.rows = [];
    state.answer = { alerts: [alert] };
    useAppStore.setState({ seenProblems: { prod: [] } });
    show();
    const dialog = screen.getByRole("dialog", { name: "Needs attention" });
    expect(within(dialog).queryByText("Nothing needs attention.")).toBeNull();
    const items = within(screen.getByRole("list", { name: "What needs attention in prod" })).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("KubePersistentVolumeFillingUpNew");
    expect(items[0]).toHaveTextContent("Firing");
    expect(within(dialog).getByText("1 new")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    act(() => {});
    expect(useAppStore.getState().seenProblems.prod).toHaveLength(1);
  });
});
