// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";

const { data } = vi.hoisted(() => ({ data: { pods: [] as unknown[], events: [] as unknown[], error: null as Error | null } }));
vi.mock("@/hooks/kube-query", () => ({
  usePods: () => ({ data: data.error ? undefined : data.pods, isLoading: false, error: data.error, refetch: () => {} }),
  useProbeFailureEvents: () => ({ data: data.events }),
}));

import FlakyPage, { exitText } from "../FlakyPage";

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const pod = (name: string, owner: string, restarts: number, exit: { reason: string; exitCode: number; minutes: number }) => ({
  metadata: {
    name, namespace: "shop", creationTimestamp: minutesAgo(2 * 1440),
    labels: { "pod-template-hash": "abc12" },
    ownerReferences: [{ kind: "ReplicaSet", name: `${owner}-abc12`, controller: true }],
  },
  spec: { nodeName: "n1", containers: [{ name: "app" }] },
  status: {
    phase: "Running",
    conditions: [{ type: "Ready", status: "True" }],
    containerStatuses: [{ name: "app", ready: true, restartCount: restarts, state: { running: {} }, lastState: { terminated: { reason: exit.reason, exitCode: exit.exitCode, finishedAt: minutesAgo(exit.minutes) } } }],
  },
});

describe("FlakyPage", () => {
  beforeEach(() => {
    useAppStore.setState({ currentNamespace: "all" });
    data.pods = [
      pod("api-abc12-x", "api", 4, { reason: "Error", exitCode: 1, minutes: 90 }),
      pod("worker-abc12-y", "worker", 20, { reason: "OOMKilled", exitCode: 137, minutes: 100 }),
    ];
    data.events = [];
    data.error = null;
  });

  it("lists the workload that restarts most often first, with how it last stopped", () => {
    render(<MemoryRouter><FlakyPage /></MemoryRouter>);
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("worker");
    expect(rows[0]).toHaveTextContent("about 10 a day");
    expect(rows[0]).toHaveTextContent("Out of memory");
    expect(rows[1]).toHaveTextContent("Error (exit 1)");
  });

  // 14 restarts in a 50-minute-old pod read "about 336 a day".
  it("says how many in how long for a pod younger than a day", () => {
    const young = pod("boom-abc12-z", "boom", 14, { reason: "Error", exitCode: 1, minutes: 2 });
    young.metadata.creationTimestamp = minutesAgo(50);
    data.pods = [young];
    render(<MemoryRouter><FlakyPage /></MemoryRouter>);
    const row = screen.getAllByRole("row").slice(1)[0]!;
    expect(row).toHaveTextContent("14 in 50m");
    expect(row).not.toHaveTextContent("a day");
  });

  // A Deployment's pods: A, 2 days old with 100 restarts, and B, 10 minutes
  // old with 20, the higher rate. The row said "120 in 10m".
  it("says how many in how long for a workload only when all of its pods are younger than a day", () => {
    const old = pod("web-abc12-a", "web", 100, { reason: "Error", exitCode: 1, minutes: 5 });
    const young = pod("web-abc12-b", "web", 20, { reason: "Error", exitCode: 1, minutes: 3 });
    young.metadata.creationTimestamp = minutesAgo(10);
    data.pods = [old, young];
    const { unmount } = render(<MemoryRouter><FlakyPage /></MemoryRouter>);
    const row = screen.getAllByRole("row").slice(1)[0]!;
    expect(row).toHaveTextContent("120 · about");
    expect(row).not.toHaveTextContent("in 10m");
    unmount();

    old.metadata.creationTimestamp = minutesAgo(50);
    render(<MemoryRouter><FlakyPage /></MemoryRouter>);
    expect(screen.getAllByRole("row").slice(1)[0]!).toHaveTextContent("120 in 50m");
  });

  it("opens a workload on its pods, with links to their logs", () => {
    render(<MemoryRouter><FlakyPage /></MemoryRouter>);
    const row = screen.getAllByRole("row").find((r) => r.textContent?.includes("worker"))!;
    fireEvent.click(within(row).getAllByRole("button")[0]!);
    expect(screen.getByRole("link", { name: "worker-abc12-y" })).toHaveAttribute("href", "/resources/pods/shop/worker-abc12-y");
    expect(screen.getAllByRole("link", { name: "Logs" })[0]).toHaveAttribute("href", "/resources/pods/shop/worker-abc12-y?tab=logs");
  });

  // The Overview links a restarting workload to /monitoring?tab=restarts&q=<name>, which the list ignored.
  it("opens filtered by the ?q a link gives", () => {
    render(<MemoryRouter initialEntries={["/monitoring?tab=restarts&q=api"]}><FlakyPage /></MemoryRouter>);
    expect(screen.getByRole("searchbox")).toHaveValue("api");
  });

  it("says nothing is flaky when nothing is", () => {
    data.pods = [];
    render(<MemoryRouter><FlakyPage /></MemoryRouter>);
    expect(screen.getByText(/Nothing restarted in the last day/)).toBeInTheDocument();
  });
});

describe("exitText", () => {
  it("says in one sentence that the pods couldn't be listed", () => {
    data.error = Object.assign(new Error("pods is forbidden"), { status: 403 });
    render(<MemoryRouter><FlakyPage /></MemoryRouter>);
    expect(screen.getByRole("heading", { name: "Couldn't load the pods" })).toBeInTheDocument();
    expect(screen.queryByText(/Access denied to/)).toBeNull();
  });

  it("names common exit codes", () => {
    expect(exitText({ container: "app", finishedAt: "", exitCode: 137, reason: "Error" })).toBe("Killed (exit 137)");
    expect(exitText({ container: "app", finishedAt: "", exitCode: 42, reason: "Error" })).toBe("Error (exit 42)");
  });
});
