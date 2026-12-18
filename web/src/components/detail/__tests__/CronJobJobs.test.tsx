// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Row } from "@/kinds/types";
import { ApiError } from "@/lib/api";
import type { CronJob } from "@/types/kubernetes";

const list = vi.hoisted(() => {
  const state: { rows: unknown[]; error: Error | null; scope: unknown } = { rows: [], error: null, scope: undefined };
  return state;
});
vi.mock("@/kinds/useObjects", () => ({
  useObjects: (_kind: unknown, scope: unknown) => {
    list.scope = scope;
    return { data: list.error ? undefined : { rows: list.rows }, isLoading: false, error: list.error, refetch: vi.fn() };
  },
}));

import { CronJobJobs } from "../CronJobJobs";

const cronJob = { metadata: { name: "nightly", namespace: "batch", uid: "cj-1" }, spec: { schedule: "0 2 * * *" } } as unknown as CronJob;
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

function job(name: string, ageMinutes: number, owner?: { uid: string; controller?: boolean }, state = "Complete"): Row {
  return {
    obj: {
      apiVersion: "batch/v1",
      kind: "Job",
      metadata: {
        name, namespace: "batch", uid: `job-${name}`, creationTimestamp: minutesAgo(ageMinutes),
        ownerReferences: owner ? [{ apiVersion: "batch/v1", kind: "CronJob", name: "nightly", ...owner }] : undefined,
      },
      status: { startTime: minutesAgo(ageMinutes), completionTime: minutesAgo(ageMinutes - 2), succeeded: 1 },
    },
    summary: { tone: state === "Failed" ? "error" : "ok", state, ready: "1/1" },
  };
}

const wrap = (ui: ReactNode) => <QueryClientProvider client={new QueryClient()}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>;

describe("CronJobJobs", () => {
  beforeEach(() => {
    list.rows = [];
    list.error = null;
  });

  it("lists the Jobs whose owner references name the CronJob, controller or not, newest first", () => {
    list.rows = [
      job("nightly-29100", 600, { uid: "cj-1", controller: true }),
      // Started from the CronJob by another tool, without the controller flag.
      job("nightly-manual-1", 30, { uid: "cj-1" }, "Failed"),
      job("other-29100", 10, { uid: "cj-2", controller: true }),
      job("by-hand", 5),
    ];
    render(wrap(<CronJobJobs cronJob={cronJob} />));

    expect(list.scope).toEqual({ namespace: "batch" });
    expect(screen.getByRole("heading", { name: "Jobs (2)" })).toBeInTheDocument();
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByRole("link", { name: "nightly-manual-1" })).toHaveAttribute("href", "/resources/jobs/batch/nightly-manual-1");
    expect(within(rows[0]!).getByText("Failed")).toBeInTheDocument();
    expect(within(rows[1]!).getByRole("link", { name: "nightly-29100" })).toBeInTheDocument();
    expect(within(rows[1]!).getByText("1/1")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("2m")).toBeInTheDocument();
    expect(screen.queryByText("other-29100")).toBeNull();
    expect(screen.queryByText("by-hand")).toBeNull();
  });

  it("shows the newest 20 and links the rest to the Jobs list", () => {
    list.rows = Array.from({ length: 23 }, (_, i) => job(`nightly-${i}`, 60 * (i + 1), { uid: "cj-1", controller: true }));
    render(wrap(<CronJobJobs cronJob={cronJob} />));

    expect(screen.getAllByRole("row").slice(1)).toHaveLength(20);
    expect(screen.getByRole("link", { name: "3 more in the Jobs list" })).toHaveAttribute("href", "/resources/jobs?ns=batch");
  });

  it("says when there are none, and when the user may not list Jobs", () => {
    const { unmount } = render(wrap(<CronJobJobs cronJob={cronJob} />));
    expect(screen.getByText("No Jobs from this CronJob now.")).toBeInTheDocument();
    unmount();

    list.error = new ApiError(403, "Forbidden", { error: { code: "forbidden", message: "jobs is forbidden" } });
    render(wrap(<CronJobJobs cronJob={cronJob} />));
    expect(screen.getByText("You may not list Jobs in batch.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });
});
