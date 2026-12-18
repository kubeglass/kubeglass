// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RolloutInfo } from "@/hooks/operations/useRollouts";
import { I18nProvider } from "@/i18n";
import type { PermissionCheck, PermissionResult } from "@/types/permissions";

const { api, confirmed, state } = vi.hoisted(() => ({
  api: { post: vi.fn(), get: vi.fn() },
  confirmed: vi.fn(),
  state: { readOnly: false, refused: new Set<string>() },
}));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: api }));
vi.mock("@/components/dialogs/ConfirmDialog", async (orig) => ({ ...(await orig<object>()), confirm: confirmed }));
vi.mock("@/hooks/security/usePermissions", () => ({ useReadOnly: () => state.readOnly }));
// A check is refused when its resource (with /subresource) is in state.refused.
vi.mock("@/hooks/security/useCanI", () => ({
  useCanIResult: (c: PermissionCheck | null): PermissionResult | undefined =>
    c ? { ...c, allowed: !state.refused.has(c.subresource ? `${c.resource}/${c.subresource}` : c.resource) } : undefined,
}));

const paused: RolloutInfo = {
  name: "web", namespace: "shop", strategy: "canary", status: "Paused", desiredReplicas: 3, readyReplicas: 3, updatedReplicas: 1,
  revision: 2, currentStepIndex: 1, createdAt: "2026-10-15T00:00:00Z", generation: 2,
};
vi.mock("@/hooks/operations/useRollouts", async (orig) => ({
  ...(await orig<object>()),
  useRollouts: () => ({ data: { rollouts: [paused], summary: { total: 1, byStatus: {}, byStrategy: {}, canary: 1, blueGreen: 0, progressing: 0, paused: 1 } }, isLoading: false, refetch: vi.fn() }),
}));

import RolloutsPage from "../extend/RolloutsPage";

function renderPage() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={["/apps?tab=rollouts"]}><RolloutsPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

function choose(item: string) {
  fireEvent.click(screen.getByRole("button", { name: "Actions for web" }));
  fireEvent.click(screen.getByRole("menuitem", { name: item }));
}

describe("RolloutsPage actions", () => {
  beforeEach(() => {
    api.post.mockReset().mockResolvedValue({ message: "ok" });
    confirmed.mockReset();
    state.readOnly = false;
    state.refused = new Set();
  });

  it("asks before aborting, and aborts only once confirmed", async () => {
    confirmed.mockResolvedValueOnce(false);
    renderPage();
    choose("Abort");
    await waitFor(() => expect(confirmed).toHaveBeenCalledTimes(1));
    expect(confirmed.mock.calls[0]?.[0]).toMatchObject({ title: "Abort web?", variant: "danger" });
    expect(api.post).not.toHaveBeenCalled();

    confirmed.mockResolvedValueOnce(true);
    choose("Abort");
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/v1/rollouts/shop/web/abort"));
  });

  it("asks before restarting", async () => {
    confirmed.mockResolvedValueOnce(true);
    renderPage();
    choose("Restart");
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/v1/rollouts/shop/web/restart"));
    expect(confirmed.mock.calls[0]?.[0]).toMatchObject({ title: "Restart web?" });
  });

  it("promotes at once, and fully once confirmed, sending full in the body", async () => {
    renderPage();
    choose("Promote");
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/api/v1/rollouts/shop/web/promote", { full: false }));
    expect(confirmed).not.toHaveBeenCalled();

    confirmed.mockResolvedValueOnce(true);
    choose("Promote fully");
    await waitFor(() => expect(api.post).toHaveBeenLastCalledWith("/api/v1/rollouts/shop/web/promote", { full: true }));
  });

  it("offers no actions on a read-only cluster", () => {
    state.readOnly = true;
    renderPage();
    expect(screen.getByText("web")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Actions for web" })).toBeNull();
  });

  it("says why an action RBAC refuses can't run", () => {
    state.refused = new Set(["rollouts/status"]);
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Actions for web" }));
    const abort = screen.getByRole("menuitem", { name: "Abort" });
    expect(abort).toHaveAttribute("aria-disabled", "true");
    expect(abort).toHaveAccessibleDescription("Needs permission to patch rollouts.argoproj.io/status in shop");
    fireEvent.click(abort);
    expect(confirmed).not.toHaveBeenCalled();
    expect(screen.getByRole("menuitem", { name: "Restart" })).not.toHaveAttribute("aria-disabled");
  });
});

describe("RolloutsPage in the user's language", () => {
  // The filter and the cards above said "In Bearbeitung", the row "Progressing".
  it("words each rollout's status as its filter and cards do", { timeout: 30_000 }, async () => {
    render(
      <I18nProvider locale="de">
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter initialEntries={["/apps?tab=rollouts"]}><RolloutsPage /></MemoryRouter>
        </QueryClientProvider>
      </I18nProvider>,
    );
    // The row's status, beside the filter's option and the card's label that already said it.
    const inRow = () => screen.queryAllByText("Pausiert").filter((e) => e.closest('[role="row"]'));
    await waitFor(() => expect(inRow()).toHaveLength(1), { timeout: 15_000 });
    expect(screen.queryByText("Paused")).toBeNull();
    render(<I18nProvider locale="en"><span /></I18nProvider>);
  });
});
