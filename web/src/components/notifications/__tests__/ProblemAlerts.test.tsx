// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AlertRow, ProblemRow } from "@/hooks/cluster/useProblems";
import { clearUserChanges, noteUserChange } from "@/lib/user-changes";
import { useAppStore } from "@/stores/appStore";

const { state, toast } = vi.hoisted(() => ({
  state: { rows: [] as ProblemRow[], alerts: [] as AlertRow[], unanswered: [] as string[], settled: false },
  toast: { error: vi.fn(), warning: vi.fn() },
}));
vi.mock("@/hooks/cluster/useProblemInbox", async (orig) => ({
  ...(await orig<object>()),
  useProblemInbox: () => ({ cluster: "prod", rows: state.rows, alerts: state.alerts, unanswered: state.unanswered, unavailable: [], settled: state.settled }),
}));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));

import { type AlertMemory, ProblemAlerts, problemsToTell, SETTLE_MS, TOLD_AGAIN_AFTER } from "@/components/notifications/ProblemAlerts";
import { ALERTS_KNOWN_KEY } from "@/hooks/cluster/useProblemInbox";

const client = new QueryClient();
const ui = (): ReactNode => <QueryClientProvider client={client}><MemoryRouter><ProblemAlerts /></MemoryRouter></QueryClientProvider>;

const row = (name: string, namespace = "shop"): ProblemRow => ({
  group: "apps", version: "v1", resource: "deployments", kind: "Deployment", namespace, name, uid: name, count: 1,
  summary: { tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop" },
});

describe("ProblemAlerts", () => {
  beforeEach(() => {
    toast.error.mockReset();
    toast.warning.mockReset();
    state.alerts = [];
    state.unanswered = [];
    clearUserChanges();
    useAppStore.setState({ toastsEnabled: true, soundEnabled: false, notifyDesktop: false, quietHoursEnabled: false, currentNamespace: "all", notifyAllNamespaces: false, seenProblems: {} });
  });

  it("keeps what is wrong at the cluster's first answer in this browser as seen, whichever page loads first", () => {
    state.rows = [row("api"), row("web")];
    state.settled = true;
    render(ui());
    expect(useAppStore.getState().seenProblems.prod).toEqual(["Deployment/shop/api/CrashLoop", "Deployment/shop/web/CrashLoop", ALERTS_KNOWN_KEY]);
  });

  it("leaves what was seen before alone", () => {
    useAppStore.setState({ seenProblems: { prod: ["Deployment/shop/api/CrashLoop"] } });
    state.rows = [row("api"), row("web")];
    state.settled = true;
    render(ui());
    expect(useAppStore.getState().seenProblems.prod).toEqual(["Deployment/shop/api/CrashLoop", ALERTS_KNOWN_KEY]);
  });

  it("tells only about the namespace in view, and objects in none, unless every namespace is asked for", () => {
    useAppStore.setState({ currentNamespace: "shop" });
    state.rows = [row("api")];
    state.settled = true;
    const { rerender } = render(ui());
    state.rows = [row("api"), row("flappy", "kg-audit-test")];
    rerender(ui());
    expect(toast.error).not.toHaveBeenCalled();
    state.rows = [row("api"), row("flappy", "kg-audit-test"), { ...row("node-1"), kind: "Node", namespace: undefined }];
    rerender(ui());
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error.mock.calls[0]?.[0]).toContain("node-1");
    act(() => { useAppStore.setState({ notifyAllNamespaces: true }); });
    state.rows = [row("api"), row("flappy", "kg-audit-test"), { ...row("node-1"), kind: "Node", namespace: undefined }, row("mailer", "mail")];
    rerender(ui());
    expect(toast.error).toHaveBeenCalledTimes(2);
    expect(toast.error.mock.calls[1]?.[0]).toContain("mailer");
  });

  it("doesn't tell about an object that flaps again within ten minutes", () => {
    vi.useFakeTimers();
    try {
      state.rows = [row("api")];
      state.settled = true;
      const { rerender } = render(ui());
      state.rows = [row("api"), row("flappy")];
      rerender(ui());
      state.rows = [row("api")];
      rerender(ui());
      state.rows = [row("api"), row("flappy")];
      rerender(ui());
      expect(toast.error).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(TOLD_AGAIN_AFTER);
      state.rows = [row("api")];
      rerender(ui());
      state.rows = [row("api"), row("flappy")];
      rerender(ui());
      expect(toast.error).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a workload whose pod the user just deleted a minute before calling it a problem", () => {
    vi.useFakeTimers();
    try {
      state.rows = [];
      state.settled = true;
      const { rerender } = render(ui());
      noteUserChange("/api/v1/namespaces/shop/pods/web-6f8c9d7b4-x2k4p", "prod");
      state.rows = [row("web")];
      rerender(ui());
      expect(toast.error).not.toHaveBeenCalled();
      // Still Unavailable a minute later: now it is news.
      act(() => { vi.advanceTimersByTime(SETTLE_MS + 100); });
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error.mock.calls[0]?.[0]).toContain("web");
    } finally {
      vi.useRealTimers();
    }
  });

  it("says nothing about a workload that came back while it settled", () => {
    vi.useFakeTimers();
    try {
      state.rows = [];
      state.settled = true;
      const { rerender } = render(ui());
      noteUserChange("/api/v1/namespaces/shop/deployments/web/restart", "prod");
      state.rows = [row("web")];
      rerender(ui());
      state.rows = [];
      rerender(ui());
      act(() => { vi.advanceTimersByTime(SETTLE_MS + 100); });
      expect(toast.error).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes the cluster's first real answer as what was already wrong, and announces what starts after", () => {
    state.rows = [];
    state.settled = false;
    const { rerender } = render(ui());
    // A placeholder or a first load isn't news.
    state.rows = [row("api"), row("web")];
    state.settled = true;
    rerender(ui());
    expect(toast.error).not.toHaveBeenCalled();
    state.rows = [row("api"), row("web"), row("mailer")];
    rerender(ui());
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error.mock.calls[0]?.[0]).toContain("mailer");
  });

  // A volume filling up fired with no toast: alerts that name no object never reached the bell.
  it("tells about an alert that starts firing, as about a problem, and keeps one firing at the first answer as seen", () => {
    const alert = (name: string, namespace?: string): AlertRow => ({ name, tone: "warn", severity: "warning", namespace, labels: { alertname: name } });
    state.rows = [];
    state.alerts = [alert("KubeAPIErrorBudgetBurn")];
    state.settled = true;
    const { rerender } = render(ui());
    expect(useAppStore.getState().seenProblems.prod).toEqual(["Alert//KubeAPIErrorBudgetBurn/alertname=KubeAPIErrorBudgetBurn", ALERTS_KNOWN_KEY]);
    state.alerts = [alert("KubeAPIErrorBudgetBurn"), alert("KubePersistentVolumeFillingUp", "monitoring")];
    rerender(ui());
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.warning.mock.calls[0]?.[0]).toBe("KubePersistentVolumeFillingUp: Firing");
  });

  // Until the Alertmanager answers the server says alerts are unanswered; their first real answer
  // is what was firing already, not news, also for a browser that saw this cluster before.
  it("takes the first answer that has the alerts as what was firing already", () => {
    const alert = (name: string): AlertRow => ({ name, tone: "error", severity: "critical", labels: { alertname: name } });
    const key = (name: string) => `Alert//${name}/alertname=${name}`;
    useAppStore.setState({ seenProblems: { prod: ["Deployment/shop/api/CrashLoop"] } });
    state.rows = [row("api")];
    state.alerts = [];
    state.unanswered = ["alerts"];
    state.settled = true;
    const { rerender } = render(ui());
    state.alerts = [alert("TargetDown"), alert("KubeAPIErrorBudgetBurn")];
    state.unanswered = [];
    rerender(ui());
    expect(toast.error).not.toHaveBeenCalled();
    expect(useAppStore.getState().seenProblems.prod).toEqual(expect.arrayContaining([key("TargetDown"), key("KubeAPIErrorBudgetBurn")]));
    // One that starts after that is news.
    state.alerts = [alert("TargetDown"), alert("KubeAPIErrorBudgetBurn"), alert("NodeFilesystemAlmostOutOfSpace")];
    rerender(ui());
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error.mock.calls[0]?.[0]).toBe("NodeFilesystemAlmostOutOfSpace: Firing");
  });

  // An alert that names an object comes as that object's row (AlertFiring): it was told
  // as started, and New, when the Alertmanager first answered, or answered again after a restart.
  describe("alerts that name an object", () => {
    const alertRow = (name: string): ProblemRow => ({
      group: "", version: "v1", resource: "persistentvolumeclaims", kind: "PersistentVolumeClaim", namespace: "shop", name, uid: name, count: 1,
      summary: { tone: "error", state: "KubePersistentVolumeFillingUp", problem: "AlertFiring" },
    });
    const rowKey = (name: string) => `PersistentVolumeClaim/shop/${name}/AlertFiring`;

    it("aren't told, and are seen, when the Alertmanager first answers", () => {
      state.rows = [row("api")];
      state.unanswered = ["alerts"];
      state.settled = true;
      const { rerender } = render(ui());
      state.rows = [row("api"), alertRow("data-db-0")];
      state.unanswered = [];
      rerender(ui());
      expect(toast.error).not.toHaveBeenCalled();
      expect(useAppStore.getState().seenProblems.prod).toContain(rowKey("data-db-0"));
      // One that starts after that is news.
      state.rows = [row("api"), alertRow("data-db-0"), alertRow("logs-0")];
      rerender(ui());
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error.mock.calls[0]?.[0]).toContain("logs-0");
    });

    it("aren't told again when the server restarts with the tab open", () => {
      state.rows = [row("api"), alertRow("data-db-0")];
      state.settled = true;
      const { rerender } = render(ui());
      state.rows = [row("api")];
      state.unanswered = ["alerts"];
      rerender(ui());
      state.rows = [row("api"), alertRow("data-db-0")];
      state.unanswered = [];
      rerender(ui());
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  // Seeding the alerts once per browser: a seen list with no alert in it may be from a look
  // before the alerts had come, or from a look when none fired; a mark says which.
  it("seeds the alerts once per cluster, so one that started while KubeGlass was closed is New", () => {
    const alert = (name: string): AlertRow => ({ name, tone: "error", severity: "critical", labels: { alertname: name } });
    // Alerts were known at an earlier look, when none fired.
    useAppStore.setState({ seenProblems: { prod: ["Deployment/shop/api/CrashLoop", ALERTS_KNOWN_KEY] } });
    state.rows = [row("api")];
    state.alerts = [alert("TargetDown")];
    state.settled = true;
    render(ui());
    expect(useAppStore.getState().seenProblems.prod).not.toContain("Alert//TargetDown/alertname=TargetDown");
  });

  it("marks that the alerts were known, though none fired, and only once they are", () => {
    state.rows = [row("api")];
    state.unanswered = ["alerts"];
    state.settled = true;
    const { rerender } = render(ui());
    expect(useAppStore.getState().seenProblems.prod).not.toContain(ALERTS_KNOWN_KEY);
    state.unanswered = [];
    rerender(ui());
    expect(useAppStore.getState().seenProblems.prod).toContain(ALERTS_KNOWN_KEY);
  });

  // A problem toast said what started but couldn't take you there.
  it("gives the toast an Open action: the problem for one, the bell for several", () => {
    const at: { path?: string } = {};
    function Where() { at.path = useLocation().pathname; return null; }
    const page = (): ReactNode => <QueryClientProvider client={client}><MemoryRouter initialEntries={["/settings"]}><ProblemAlerts /><Where /></MemoryRouter></QueryClientProvider>;
    useAppStore.setState({ notificationsPanelOpen: false });
    state.rows = [row("api")];
    state.settled = true;
    const { rerender } = render(page());
    state.rows = [row("api"), row("web")];
    rerender(page());
    const [, options] = toast.error.mock.calls[0] as [string, { action: { label: string; onClick: () => void } }];
    expect(options.action.label).toBe("Open");
    act(() => options.action.onClick());
    expect(at.path).toBe("/resources/deployments/shop/web");

    state.rows = [row("api"), row("web"), row("mailer"), row("cart")];
    rerender(page());
    const [title, several] = toast.error.mock.calls[1] as [string, { action: { label: string; onClick: () => void } }];
    expect(title).toBe("2 new problems in prod");
    act(() => several.action.onClick());
    expect(useAppStore.getState().notificationsPanelOpen).toBe(true);
  });

  it("stays quiet in quiet hours", () => {
    useAppStore.setState({ quietHoursEnabled: true, quietHoursStart: "00:00", quietHoursEnd: "23:59" });
    state.rows = [row("api")];
    state.settled = true;
    const { rerender } = render(ui());
    state.rows = [row("api"), row("web")];
    rerender(ui());
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("problemsToTell", () => {
  const memory = (): AlertMemory => ({ told: new Map(), held: new Map() });
  const base = { cluster: "prod", namespace: "all", allNamespaces: false, now: 1_000_000, changedAt: () => undefined };

  it("holds a problem of a Helm release's workload the user just upgraded", () => {
    const m = memory();
    const changedAt = () => base.now - 10_000;
    expect(problemsToTell([row("podinfo-api")], [row("podinfo-api")], m, { ...base, changedAt })).toEqual([]);
    expect([...m.held.values()].map((h) => h.due)).toEqual([base.now - 10_000 + SETTLE_MS]);
    // Due, and still there.
    expect(problemsToTell([], [row("podinfo-api")], m, { ...base, now: base.now + SETTLE_MS, changedAt })).toEqual([row("podinfo-api")]);
    expect(m.held.size).toBe(0);
  });
});
