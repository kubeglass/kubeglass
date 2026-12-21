// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type * as PermissionsModule from "@/hooks/security/usePermissions";
import type { UpdateStatus } from "@/hooks/settings/useUpdates";
import { OPEN_UPDATE_EVENT } from "@/lib/app-events";

const mocks = vi.hoisted(() => ({
  update: vi.fn(),
  check: vi.fn(),
  admin: { value: true },
  status: { value: undefined as UpdateStatus | undefined },
  pending: { value: false },
}));

vi.mock("@/hooks/security/usePermissions", async (importOriginal) => ({
  ...(await importOriginal<typeof PermissionsModule>()),
  useWhoAmI: () => ({ data: { user: "admin", groups: [], authMode: "local", isAdmin: mocks.admin.value } }),
}));

vi.mock("@/hooks/settings/useUpdates", () => ({
  useUpdateStatus: () => ({ data: mocks.status.value, isError: false }),
  useCheckForUpdates: () => ({ mutate: mocks.check, isPending: mocks.pending.value }),
}));

vi.mock("@/hooks/settings/useSettings", () => ({
  useSettings: () => ({
    data: {
      is_local: true,
      editable: true,
      settings: [{
        key: "update_check", label: "Check for updates", description: "server text", category: "Updates",
        value: true, default: true, source: "default", type: "bool", editable: true, requires_restart: false,
      }],
    },
    isLoading: false, isError: false, error: null, refetch: vi.fn(),
  }),
  useUpdateSettings: () => ({ mutate: mocks.update, isPending: false }),
  useResetSetting: () => ({ mutate: vi.fn(), isPending: false }),
}));

import SettingsPage from "@/pages/SettingsPage";

const DOCS = "https://kubeglass.com/docs/getting-started/installation/#upgrading";

function status(over: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    enabled: true, release: true, current: "1.0.1", latest: "1.0.1", available: false,
    checkedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
    install: { method: "homebrew", docsUrl: DOCS },
    ...over,
  };
}

const renderPage = () => render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={["/settings"]}><SettingsPage /></MemoryRouter></QueryClientProvider>);

afterEach(() => {
  mocks.admin.value = true;
  mocks.status.value = undefined;
  mocks.pending.value = false;
  vi.clearAllMocks();
});

describe("Settings and updates", () => {
  it("turns the daily check on and off under Server", () => {
    renderPage();
    const server = screen.getByRole("region", { name: "Server" });
    expect(within(server).getByText("Check for updates")).toBeInTheDocument();
    expect(server).toHaveTextContent("Once a day, ask GitHub whether a newer KubeGlass is out, and show admins how to update. Nothing about your clusters is sent.");
    fireEvent.click(within(server).getByRole("switch", { name: "Check for updates" }));
    expect(mocks.update).toHaveBeenCalledWith({ update_check: false });
  });

  it("says when the last check found this is the newest release, and checks again on request", () => {
    mocks.status.value = status();
    renderPage();
    const about = screen.getByRole("region", { name: "About" });
    expect(about).toHaveTextContent("You have the newest release. Checked 2m ago.");
    expect(within(about).queryByRole("button", { name: "How to update" })).not.toBeInTheDocument();
    fireEvent.click(within(about).getByRole("button", { name: "Check now" }));
    expect(mocks.check).toHaveBeenCalledOnce();
  });

  it("offers the steps when a newer release is out", () => {
    mocks.status.value = status({ latest: "1.1.0", available: true });
    const opened = vi.fn();
    window.addEventListener(OPEN_UPDATE_EVENT, opened);
    renderPage();
    const about = screen.getByRole("region", { name: "About" });
    expect(about).toHaveTextContent("KubeGlass 1.1.0 is out. Checked 2m ago.");
    fireEvent.click(within(about).getByRole("button", { name: "How to update" }));
    expect(opened).toHaveBeenCalledOnce();
    window.removeEventListener(OPEN_UPDATE_EVENT, opened);
  });

  it("has no Check now while checks are off, and says where to turn them on", () => {
    mocks.status.value = status({ enabled: false });
    renderPage();
    const about = screen.getByRole("region", { name: "About" });
    expect(about).toHaveTextContent("Checks are off. Turn on Check for updates under Server to have them.");
    expect(within(about).queryByRole("button", { name: "Check now" })).not.toBeInTheDocument();
  });

  it("shows a check in progress", () => {
    mocks.status.value = status();
    mocks.pending.value = true;
    renderPage();
    expect(within(screen.getByRole("region", { name: "About" })).getByRole("button", { name: "Checking…" })).toBeDisabled();
  });

  it("has no Updates row for someone who isn't an admin", () => {
    mocks.admin.value = false;
    mocks.status.value = status();
    renderPage();
    expect(within(screen.getByRole("region", { name: "About" })).queryByText("Updates")).not.toBeInTheDocument();
  });
});
