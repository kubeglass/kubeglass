// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Escape closes a popup on an object's page and leaves the page where it is. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/kube-query/resource-hooks", async (orig) => ({
  ...(await orig<object>()),
  useDashboardSummary: () => ({ data: undefined, isPlaceholderData: false }),
}));
vi.mock("@/hooks/ui/useMediaQuery", async (orig) => ({ ...(await orig<object>()), useWideScreen: () => false }));
vi.mock("@/hooks/ui/useIsMobile", () => ({ useIsMobile: () => false }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get: vi.fn(() => new Promise(() => {})) } }));

import { useDetailKeys } from "@/components/detail/detailKeys";
import { ResourceHoverCard } from "@/components/detail/ResourceHoverCard";
import { Breadcrumb } from "@/components/layout/Breadcrumb";
import { Sidebar } from "@/components/layout/Sidebar";
import { ResourcePeekView } from "@/components/resources/ResourcePeekView";
import { useAppStore } from "@/stores/appStore";

const up = vi.fn();
const handlers = { up };

function Page({ children }: { children: ReactNode }) {
  useDetailKeys(true, handlers);
  return <>{children}</>;
}

function show(children: ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter><Page>{children}</Page></MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => up.mockReset());
afterEach(() => vi.useRealTimers());

describe("Escape on a popup of an object's page", () => {
  it("closes the breadcrumb's list of siblings, and the page stays", () => {
    show(<Breadcrumb items={[{ label: "Pods", siblings: [{ label: "Pods", path: "/p", active: true }, { label: "Deployments", path: "/d" }] }, { label: "web-1" }]} />);
    fireEvent.click(screen.getByRole("button", { name: /Pods/ }));
    const option = screen.getByRole("option", { name: /Deployments/ });
    option.focus();
    fireEvent.keyDown(option, { key: "Escape" });
    expect(screen.queryByRole("option", { name: /Deployments/ })).toBeNull();
    expect(up).not.toHaveBeenCalled();
    // Escape again, with nothing open, goes up to the list.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(up).toHaveBeenCalledOnce();
  });

  it("closes a hover card, and the page stays", () => {
    vi.useFakeTimers();
    show(<ResourceHoverCard kind="Pod" name="web-1" namespace="shop"><span>web-1</span></ResourceHoverCard>);
    fireEvent.mouseEnter(screen.getByText("web-1"));
    act(() => { vi.advanceTimersByTime(300); });
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(up).not.toHaveBeenCalled();
  });

  it("closes the sidebar opened over the page, and the page stays", () => {
    useAppStore.setState({ sidebarChoice: "rail", sidebarOpen: true });
    show(<Sidebar />);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(useAppStore.getState().sidebarOpen).toBe(false);
    expect(up).not.toHaveBeenCalled();
  });

  // Same as the hover card's (6c7e8e92): the page's window listener ran before the peek's.
  it("closes a reference's peek, gives the focus back to its chip, and the page stays", () => {
    show(<ResourcePeekView references={[{ kind: "ConfigMap", name: "web-config", line: 12, yamlPath: "spec.volumes[0].configMap.name", refType: "configMapRef" }]} namespace="shop" />);
    const chip = screen.getByRole("button", { name: /web-config/ });
    fireEvent.click(chip);
    expect(screen.getByLabelText(/web-config/)).toBeInTheDocument();
    chip.focus();
    fireEvent.keyDown(chip, { key: "Escape" });
    expect(screen.queryByLabelText(/web-config/)).toBeNull();
    expect(up).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(chip);
    fireEvent.keyDown(chip, { key: "Escape" });
    expect(up).toHaveBeenCalledOnce();
  });
});
