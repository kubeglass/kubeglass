// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ProblemRow } from "@/hooks/cluster/useProblems";

const rows: ProblemRow[] = [{
  group: "apps", version: "v1", resource: "deployments", kind: "Deployment", namespace: "shop", name: "mailer", uid: "uid-mailer",
  summary: { tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop", container: "mailer" }, count: 1,
  from: { kind: "Pod", name: "mailer-7d9f-abc" },
  change: { id: 3, time: new Date(Date.now() - 20 * 60_000).toISOString(), action: "updated", resource: "configmaps", kind: "ConfigMap", namespace: "shop", name: "mailer-config", manager: "kubectl-edit", fields: [{ path: "data.SMTP_HOST", old: "smtp.internal", new: "smtp.mail.svc" }] },
}];
vi.mock("@/hooks/cluster/useProblems", () => ({ useProblems: () => ({ data: { data: rows } }) }));
const api = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("@/lib/api", async (orig) => ({
  ...(await orig<object>()),
  // Logs come as text (getText); other reads as JSON.
  apiClient: {
    get: (url: string) => { api.calls.push(url); return Promise.resolve(undefined); },
    getText: (url: string) => { api.calls.push(url); return Promise.resolve("booting\nstarting\nlistening\npanic: dial smtp.mail.svc: no such host\ngoroutine 1 [running]:\nmain.main()\n\t/app/main.go:12 +0x1d\n"); },
  },
}));

import { ProblemBanner, whyLine } from "@/components/detail/ProblemBanner";
import { currentRegistry } from "@/kinds/registry";
import { usePageCommands } from "@/lib/page-commands";

const wrap = (ui: ReactNode) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>
);

const pod = {
  metadata: { name: "mailer-7d9f-abc", namespace: "shop", labels: { "pod-template-hash": "7d9f" }, ownerReferences: [{ kind: "ReplicaSet", name: "mailer-7d9f", controller: true }] },
  // Waiting to restart: its current logs are the last run's.
  status: { containerStatuses: [{ name: "mailer", state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { exitCode: 2 } } }] },
};

describe("ProblemBanner", () => {
  beforeEach(() => localStorage.clear());

  it("shows a pod's own problem, its last run's log and its workload's change", async () => {
    render(wrap(
      <ProblemBanner
        kindDef={currentRegistry().resolve("pods")}
        namespace="shop"
        name="mailer-7d9f-abc"
        resource={pod}
        summary={{ tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop", container: "mailer", message: "back-off 5m0s restarting failed container=mailer pod=mailer-7d9f-abc_shop" }}
      />,
    ));
    expect(screen.getByText("Crash-looping")).toBeTruthy();
    expect(screen.queryByText(/back-off 5m0s/)).toBeNull();
    // The line that says why is marked, not the stack trace after it.
    expect((await screen.findByText("panic: dial smtp.mail.svc: no such host")).className).toContain("text-status-error");
    expect(api.calls.find((c) => c.includes("/log"))).toBe("/api/v1/namespaces/shop/pods/mailer-7d9f-abc/log?tailLines=40&container=mailer");
    expect(screen.getByRole("link", { name: "ConfigMap/mailer-config" })).toHaveAttribute("href", "/resources/configmaps/shop/mailer-config?tab=history");
    expect(screen.getByRole("link", { name: "Logs from the last run" })).toHaveAttribute("href", "/resources/pods/shop/mailer-7d9f-abc?tab=logs&container=mailer");
  });

  // On a Deployment's page it opened the merged logs, up to 20 pods' current runs, not the run that crashed.
  it("opens the last run of the pod a workload's problem is from", async () => {
    render(wrap(
      <ProblemBanner
        kindDef={currentRegistry().resolve("deployments")}
        namespace="shop"
        name="mailer"
        resource={{ kind: "Deployment", metadata: { name: "mailer", namespace: "shop" } }}
        summary={{ tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop", container: "mailer" }}
      />,
    ));
    expect(await screen.findByRole("link", { name: "Logs from the last run" })).toHaveAttribute("href", "/resources/pods/shop/mailer-7d9f-abc?tab=logs&container=mailer");
  });

  // Its Revert change had no command in the palette: 46 Tabs from the top of the page.
  it("offers the palette the change it can revert, as its button says it", async () => {
    rows[0]!.change = { ...rows[0]!.change!, revertible: true };
    function Commands() {
      return <ul>{usePageCommands().map((c) => <li key={c.label}>{`${c.label} · ${c.description ?? ""}`}</li>)}</ul>;
    }
    render(wrap(
      <>
        <ProblemBanner kindDef={currentRegistry().resolve("pods")} namespace="shop" name="mailer-7d9f-abc" resource={pod} summary={{ tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop", container: "mailer" }} />
        <Commands />
      </>,
    ));
    expect(await screen.findByText("Revert change · ConfigMap/mailer-config")).toBeInTheDocument();
    rows[0]!.change = { ...rows[0]!.change, revertible: undefined };
  });

  // A row for 600 alike bare pods names the longest-standing one; its page is about that pod alone.
  it("shows a pod its own problem where a row for several alike pods names it", () => {
    rows.push({
      group: "", version: "v1", resource: "pods", kind: "Pod", namespace: "batch", name: "job-29", uid: "uid-job-29", count: 600,
      summary: { tone: "error", state: "Pending", problem: "Unschedulable" }, alike: { key: "Unschedulable/1f2e", names: ["job-29"] },
    });
    try {
      render(wrap(
        <ProblemBanner kindDef={currentRegistry().resolve("pods")} namespace="batch" name="job-29" resource={{ metadata: { name: "job-29", namespace: "batch" } }} summary={{ tone: "error", state: "Pending", problem: "Unschedulable" }} />,
      ));
      expect(screen.getByText("Can't be scheduled")).toBeTruthy();
      expect(screen.queryByText(/600/)).toBeNull();
    } finally {
      rows.pop();
    }
  });

  // A folded pod's page lost the change before its problem, and with it Revert change.
  it("shows a folded pod the change before its problem, and Revert change", () => {
    rows.push({
      group: "", version: "v1", resource: "pods", kind: "Pod", namespace: "batch", name: "job-29", uid: "uid-job-29", count: 600,
      summary: { tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop" }, alike: { key: "CrashLoop/1f2e", names: ["job-03", "job-29"] },
      change: { id: 9, time: new Date(Date.now() - 20 * 60_000).toISOString(), action: "updated", resource: "configmaps", kind: "ConfigMap", namespace: "batch", name: "job-config", manager: "kubectl-edit", revertible: true, fields: [{ path: "data.MODE", old: "a", new: "b" }] },
    });
    try {
      render(wrap(
        <ProblemBanner kindDef={currentRegistry().resolve("pods")} namespace="batch" name="job-03" resource={{ metadata: { name: "job-03", namespace: "batch" } }} summary={{ tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop" }} />,
      ));
      expect(screen.getByRole("link", { name: "ConfigMap/job-config" })).toBeTruthy();
      expect(screen.getAllByRole("button", { name: /Revert change/ }).length).toBeGreaterThan(0);
      expect(screen.queryByText(/600/)).toBeNull();
    } finally {
      rows.pop();
    }
  });

  // A crash-looping native sidecar read as an init container failing although the pod had started.
  it("names a crash-looping native sidecar a sidecar", () => {
    const withSidecar = { ...pod, spec: { initContainers: [{ name: "proxy", restartPolicy: "Always" }], containers: [{ name: "mailer" }] } };
    render(wrap(
      <ProblemBanner kindDef={currentRegistry().resolve("pods")} namespace="shop" name="mailer-7d9f-abc" resource={withSidecar} summary={{ tone: "error", state: "Init:CrashLoopBackOff", problem: "CrashLoop", container: "proxy" }} />,
    ));
    expect(screen.getByText("Crash-looping")).toBeTruthy();
    expect(screen.getByText("sidecar proxy")).toBeTruthy();
  });

  it("shows three lines of the log on the Overview, the rest behind Show more lines, and remembers it", async () => {
    const banner = () => wrap(
      <ProblemBanner
        kindDef={currentRegistry().resolve("pods")}
        namespace="shop"
        name="mailer-7d9f-abc"
        resource={pod}
        summary={{ tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop", container: "mailer" }}
      />
    );
    const { unmount } = render(banner());
    // The line that says why, the two before it and the last; not the rest of the stack trace after it.
    expect(await screen.findByText("panic: dial smtp.mail.svc: no such host")).toBeTruthy();
    expect(screen.getByText("starting")).toBeTruthy();
    expect(screen.getByText("⋯ 2 lines skipped")).toBeTruthy();
    expect(screen.getByText("/app/main.go:12 +0x1d", { exact: false })).toBeTruthy();
    expect(screen.queryByText("booting")).toBeNull();
    expect(screen.queryByText("goroutine 1 [running]:")).toBeNull();
    const more = screen.getByRole("button", { name: "Show more lines" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(more);
    expect(screen.getByText("goroutine 1 [running]:")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show fewer lines" })).toHaveAttribute("aria-expanded", "true");
    unmount();

    // The next banner opens with every line.
    render(banner());
    expect(await screen.findByText("goroutine 1 [running]:")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show fewer lines" }));
    expect(screen.queryByText("goroutine 1 [running]:")).toBeNull();
    expect(localStorage.getItem("kg.problemBanner.moreLines")).toBeNull();
  });

  it("names the Services and alerts it affects on one line that opens them, and remembers it", async () => {
    rows[0] = {
      ...rows[0]!,
      also: [{ summary: { tone: "error", state: "NoReadyEndpoints", problem: "NoReadyEndpoints" }, count: 1, object: { kind: "Service", name: "mailer" } }],
      alerts: [{ name: "KubePodCrashLooping", tone: "error", severity: "critical", summary: "Pod shop/mailer-7d9f-abc is restarting." }],
    };
    const banner = () => wrap(
      <ProblemBanner kindDef={currentRegistry().resolve("deployments")} namespace="shop" name="mailer" resource={{ metadata: { name: "mailer" } }} summary={rows[0]!.summary} />
    );
    const { unmount } = render(banner());
    const also = screen.getByRole("button", { name: "Also: Service mailer has no ready endpoints · Alert KubePodCrashLooping firing" });
    expect(also).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "Service mailer" })).toBeNull();
    // The change before it stays in view, its fix with it.
    expect(screen.getByRole("link", { name: "ConfigMap/mailer-config" })).toBeTruthy();
    fireEvent.click(also);
    expect(also).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById(also.getAttribute("aria-controls")!)).toHaveTextContent("Pod shop/mailer-7d9f-abc is restarting.");
    expect(screen.getByRole("link", { name: "Service mailer" })).toHaveAttribute("href", "/resources/services/shop/mailer");
    unmount();
    render(banner());
    expect(screen.getByRole("link", { name: "Service mailer" })).toBeTruthy();
    rows[0] = { ...rows[0], also: undefined, alerts: undefined };
  });

  it("is one line on the other tabs, with the line that says why and the rest behind Details", async () => {
    render(wrap(
      <ProblemBanner
        kindDef={currentRegistry().resolve("pods")}
        namespace="shop"
        name="mailer-7d9f-abc"
        resource={pod}
        summary={{ tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop", container: "mailer" }}
        compact
      />,
    ));
    expect(await screen.findByText(/panic: dial smtp.mail.svc: no such host/)).toBeTruthy();
    expect(screen.queryByRole("figure")).toBeNull();
    const details = screen.getByRole("button", { name: "Details: Crash-looping" });
    expect(details).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "ConfigMap/mailer-config" })).toBeNull();
    fireEvent.click(details);
    expect(details).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("link", { name: "ConfigMap/mailer-config" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Events" })).toBeTruthy();
  });
});

describe("whyLine", () => {
  it("takes the log's reason line without its time, else the message's first line, else the explanation", () => {
    expect(whyLine(["2026-10-06T10:00:00Z starting", "2026-10-06T10:00:01Z FATAL no such host"], "msg", "expl")).toEqual({ text: "FATAL no such host", quoted: true });
    expect(whyLine([], "Back-off pulling image\nmore", "expl")).toEqual({ text: "Back-off pulling image", quoted: true });
    expect(whyLine(undefined, undefined, "expl")).toEqual({ text: "expl", quoted: false });
  });
});
