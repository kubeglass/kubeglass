// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api";
import type { DriftPolicy } from "@/types/inventory";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  createError: null as Error | null,
  policies: [] as DriftPolicy[],
}));

vi.mock("@/hooks/operations/useDrift", () => ({
  useDriftPolicies: () => ({ data: mocks.policies, isLoading: false, isError: false, refetch: vi.fn(), dataUpdatedAt: 0 }),
  useDriftResults: () => ({ data: [], isLoading: false, isError: false, refetch: vi.fn(), dataUpdatedAt: 0 }),
  useCreateDriftPolicy: () => ({ mutate: mocks.create, isPending: false, error: mocks.createError }),
  useDeleteDriftPolicy: () => ({ mutate: vi.fn(), isPending: false }),
  useRunDriftPolicy: () => ({ mutate: vi.fn(), isPending: false }),
  useAdHocDriftScan: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/kube-query/resource-hooks", () => ({
  useContexts: () => ({ data: [{ name: "prod" }, { name: "staging" }, { name: "dev" }] }),
}));

import DriftPage from "../govern/DriftPage";

function openDialog() {
  render(<MemoryRouter><DriftPage /></MemoryRouter>);
  fireEvent.click(screen.getByRole("button", { name: "New policy" }));
  return screen.getByRole("dialog");
}

beforeEach(() => {
  mocks.create.mockReset();
  mocks.createError = null;
  mocks.policies = [];
});

const policy = (over: Partial<DriftPolicy>): DriftPolicy => ({
  id: "p", name: "prod-vs-staging", resourceSelectors: [], referenceCluster: "prod", targetClusters: ["staging"],
  enabled: true, createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z", ...over,
});

describe("PolicyRow", () => {
  // A policy an older KubeGlass saved with a schedule this one can't read
  // never runs: the list says so, with the server's reason.
  it("says why a policy's schedule never runs", () => {
    mocks.policies = [
      policy({ id: "a", schedule: "0-60/5 * * * *", scheduleError: `"60" in the minute "0-60/5" isn't 0-59` }),
      policy({ id: "b", name: "prod-vs-dev", schedule: "@daily" }),
    ];
    render(<MemoryRouter><DriftPage /></MemoryRouter>);
    expect(screen.getByText(`This schedule never runs: "60" in the minute "0-60/5" isn't 0-59`)).toBeInTheDocument();
    expect(screen.getAllByText(/never runs/)).toHaveLength(1);
  });
});

describe("CreatePolicyDialog", () => {
  // A target that becomes the reference is hidden from the targets, so it
  // must leave them too, or the policy compares the cluster with itself.
  it("drops a target picked as the reference", () => {
    const dialog = openDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Policy name" }), { target: { value: "prod-vs-staging" } });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "staging" }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: "dev" }));
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Reference cluster" }), { target: { value: "staging" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create policy" }));

    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ referenceCluster: "staging", targetClusters: ["dev"] }), expect.anything());
  });

  // robfig/cron's descriptors, which CronJobs take too, are schedules.
  it("takes a descriptor such as @daily as the schedule", () => {
    const dialog = openDialog();
    const schedule = within(dialog).getByRole("textbox", { name: "Schedule (cron, optional)" });
    fireEvent.change(schedule, { target: { value: "@daily" } });
    expect(schedule).toBeValid();
    expect(within(dialog).queryByText(/^Format:/)).toBeNull();
    fireEvent.change(schedule, { target: { value: "0 9 * *" } });
    expect(schedule).toBeInvalid();
    expect(within(dialog).getByText(/^Format:/)).toBeInTheDocument();
  });

  it("says why the server refused the policy, in the dialog", () => {
    mocks.createError = new ApiError(400, "Bad Request", { error: "validation_error", message: `Schedule: the day of week "FOO" isn't 0-7 or SUN-SAT` });
    const dialog = openDialog();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(`Schedule: the day of week "FOO" isn't 0-7 or SUN-SAT`);
  });
});
