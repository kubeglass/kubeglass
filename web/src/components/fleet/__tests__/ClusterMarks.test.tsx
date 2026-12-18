// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { EnvironmentBadge } from "@/components/cluster/EnvironmentBadge";
import { ClusterColorPicker, ClusterMarkTags } from "@/components/fleet/ClusterMarks";
import { useReadOnly } from "@/hooks/security/usePermissions";
import { CLUSTER_COLORS, colorFromName } from "@/lib/cluster-colors";
import { useAppStore } from "@/stores/appStore";

afterEach(() => useAppStore.setState({ currentContext: "", clusterMarks: {} }));

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
const readOnly = () => renderHook(() => useReadOnly(), { wrapper }).result.current;

describe("ClusterMarks", () => {
  it("guesses production from the name until the user says otherwise", () => {
    render(<p data-testid="tags"><ClusterMarkTags name="shop-prod-eu" /></p>);
    expect(screen.getByTestId("tags")).toHaveTextContent("Production");
    act(() => useAppStore.getState().setClusterMark("shop-prod-eu", { production: false }));
    expect(useAppStore.getState().clusterMarks["shop-prod-eu"]).toEqual({ production: false });
    expect(screen.getByTestId("tags")).toHaveTextContent("");
  });

  it("marks a cluster read-only, which hides changes there and nowhere else", () => {
    useAppStore.setState({ currentContext: "lab" });
    render(<p data-testid="tags"><ClusterMarkTags name="lab" /></p>);
    act(() => useAppStore.getState().setClusterMark("lab", { readOnly: true }));
    expect(screen.getByTestId("tags")).toHaveTextContent("Read-only");
    expect(readOnly()).toBe(true);
    useAppStore.setState({ currentContext: "other" });
    expect(readOnly()).toBe(false);
  });

  it("lets the user pick the cluster's color in place of the one its name picks", () => {
    render(<ClusterColorPicker name="shop-prod-eu" />);
    const colors = screen.getByRole("radiogroup", { name: "Color of shop-prod-eu" });
    expect(within(colors).getAllByRole("radio")).toHaveLength(CLUSTER_COLORS.length);
    expect(within(colors).getByRole("radio", { checked: true })).toHaveAccessibleName(new RegExp(colorFromName("shop-prod-eu"), "i"));
    fireEvent.click(within(colors).getByRole("radio", { name: "Red" }));
    expect(useAppStore.getState().clusterMarks["shop-prod-eu"]).toEqual({ color: "red" });
    expect(within(colors).getByRole("radio", { checked: true })).toHaveAccessibleName("Red");
  });

  const stripe = () => document.querySelector("[data-production-stripe]");

  it("draws the production border from the mark, not only the name", () => {
    useAppStore.setState({ currentContext: "shop-prod" });
    const { rerender } = render(<EnvironmentBadge><p>page</p></EnvironmentBadge>);
    expect(stripe()).not.toBeNull();
    useAppStore.getState().setClusterMark("shop-prod", { production: false });
    rerender(<EnvironmentBadge><p>page</p></EnvironmentBadge>);
    expect(stripe()).toBeNull();
    useAppStore.setState({ currentContext: "lab" });
    useAppStore.getState().setClusterMark("lab", { production: true });
    rerender(<EnvironmentBadge><p>page</p></EnvironmentBadge>);
    expect(stripe()).not.toBeNull();
  });

  // It was a region named "Production environment" around <main>, which may be in no other landmark (axe).
  it("is no landmark around the page", () => {
    useAppStore.setState({ currentContext: "shop-prod" });
    render(<EnvironmentBadge><main aria-label="Page content">page</main></EnvironmentBadge>);
    expect(screen.queryByRole("region")).toBeNull();
    expect(screen.getByRole("main").parentElement).not.toHaveAttribute("role");
  });

  it("keeps the page mounted when the stripe comes and goes", () => {
    useAppStore.setState({ currentContext: "shop-prod" });
    const { rerender } = render(<EnvironmentBadge><p>page</p></EnvironmentBadge>);
    const page = screen.getByText("page");
    useAppStore.setState({ currentContext: "lab" });
    rerender(<EnvironmentBadge><p>page</p></EnvironmentBadge>);
    expect(stripe()).toBeNull();
    expect(screen.getByText("page")).toBe(page);
  });
});
