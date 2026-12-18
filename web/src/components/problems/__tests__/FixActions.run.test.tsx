// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  post: vi.fn(async () => ({ data: { job: "nightly-manual-1" } })),
  action: vi.fn(),
  success: vi.fn(),
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { post: mocks.post, get: vi.fn() } }));
vi.mock("@/components/dialogs/ConfirmDialog", () => ({ confirm: vi.fn(async () => true) }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { action: mocks.action, success: mocks.success, apiError: vi.fn() } }));
vi.mock("@/hooks/security/can-i", () => ({
  askCanI: (checks: object[]) => Promise.resolve({ user: "me", results: checks.map((c) => ({ ...c, allowed: true })) }),
}));

import { FixActions } from "@/components/problems/FixActions";

function Where() {
  return <span data-testid="at">{useLocation().pathname}</span>;
}

// Run now from a problem names the Job it started, and Open goes to it, as
// Run now on the CronJob's page and in a list do.
describe("FixActions' Run now", () => {
  it("names the Job it started, and Open goes to it", async () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={["/"]}>
          <FixActions subject={{ kind: "CronJob", group: "batch", namespace: "batch", name: "nightly", summary: { tone: "error", state: "Failing", problem: "CronJobFailing" } }} />
          <Routes><Route path="*" element={<Where />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Run now" }));
    await waitFor(() => expect(mocks.action).toHaveBeenCalledWith("Started Job nightly-manual-1", "Open", expect.any(Function)));
    expect(mocks.success).not.toHaveBeenCalled();
    (mocks.action.mock.calls[0]![2] as () => void)();
    await waitFor(() => expect(screen.getByTestId("at")).toHaveTextContent("/resources/jobs/batch/nightly-manual-1"));
  });
});
