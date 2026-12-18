// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Settings › Open in its own window gives the steps of the browser in use.
 * It told everyone to use Safari's File menu, which iPhones and iPads don't
 * have, and Firefox, which can't install a site, nothing.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/settings/useClusterServerSettings", () => ({
  useClusterServerSettings: () => ({ data: { clusters: {}, editable: true }, error: null }),
  useSetClusterPrometheus: () => ({ mutate: vi.fn(), isPending: false, error: null }),
}));
vi.mock("@/hooks/settings/useSettings", () => ({
  useSettings: () => ({ data: { is_local: true, editable: true, settings: [] }, isLoading: false, isError: false, error: null, refetch: vi.fn() }),
  useUpdateSettings: () => ({ mutate: vi.fn(), isPending: false }),
  useResetSetting: () => ({ mutate: vi.fn(), isPending: false }),
}));

import SettingsPage from "@/pages/SettingsPage";

function renderAs(userAgent: string, maxTouchPoints = 0) {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
  // jsdom has no maxTouchPoints.
  Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, get: () => maxTouchPoints });
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={["/settings"]}><SettingsPage /></MemoryRouter></QueryClientProvider>);
}

afterEach(() => vi.restoreAllMocks());

describe("Settings › Open in its own window", () => {
  it("tells an iPad, whose Safari says it is a Mac, to use Share › Add to Home Screen", () => {
    renderAs("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15", 5);
    expect(screen.getByText(/tap Share, then Add to Home Screen/)).toBeInTheDocument();
    expect(screen.queryByText(/File › Add to Dock/)).toBeNull();
  });

  it("tells Firefox it can't, and what to do instead", () => {
    renderAs("Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:144.0) Gecko/20100101 Firefox/144.0");
    expect(screen.getByText(/^Firefox can't install sites as apps/)).toBeInTheDocument();
    expect(screen.queryByText(/File › Add to Dock/)).toBeNull();
  });

  it("tells Safari on a Mac to use File › Add to Dock, and Chrome to use its own install", () => {
    renderAs("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15");
    expect(screen.getByText(/in Safari choose File › Add to Dock/)).toBeInTheDocument();
  });

  it("tells Chrome and Edge where they offer it, without Safari's menu", () => {
    renderAs("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36");
    expect(screen.getByText(/Chrome and Edge offer it in the address bar/)).toBeInTheDocument();
    expect(screen.queryByText(/File › Add to Dock/)).toBeNull();
  });
});
