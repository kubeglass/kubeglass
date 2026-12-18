// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** No two sidebar items read the same in any language, such as German's "Cluster" for both Clusters and the Cluster kinds. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/kube-query/resource-hooks", async (orig) => ({
  ...(await orig<object>()),
  useDashboardSummary: () => ({ data: undefined, isPlaceholderData: false }),
}));
vi.mock("@/hooks/ui/useMediaQuery", async (orig) => ({ ...(await orig<object>()), useWideScreen: () => true }));
vi.mock("@/hooks/ui/useIsMobile", () => ({ useIsMobile: () => false }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get: vi.fn(() => new Promise(() => {})) } }));

import { Sidebar } from "@/components/layout/Sidebar";
import { I18nProvider, SUPPORTED_LOCALES } from "@/i18n";
import { useAppStore } from "@/stores/appStore";

describe("sidebar labels", () => {
  it.each(SUPPORTED_LOCALES.map((l) => l.code))("are all different in %s", async (code) => {
    useAppStore.setState({ sidebarChoice: "expanded", sidebarOpen: false });
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <I18nProvider locale={code}><Sidebar /></I18nProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(document.documentElement.lang).toBe(code));
    const labels = [...container.querySelectorAll("aside a, aside button")]
      .map((el) => el.textContent?.trim() ?? "")
      .filter(Boolean);
    // Pages, kind categories and the open category's kinds.
    expect(labels.length).toBeGreaterThan(12);
    expect(labels.filter((l, i) => labels.indexOf(l) !== i)).toEqual([]);
  });
});
