// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, renderHook, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useAllowedNamespaces } from "@/hooks/kube-query/resource-hooks";
import { useAppStore } from "@/stores/appStore";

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

const names = (n: number) => Array.from({ length: n }, (_, i) => `ns-${String(i).padStart(3, "0")}`);

function renderSettings() {
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={["/settings"]}><SettingsPage /></MemoryRouter></QueryClientProvider>);
  fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), { target: { value: "allowed namespaces" } });
}

afterEach(() => {
  useAppStore.setState({ currentContext: "", allowedNamespacesByContext: {} });
});

// The box's only label was its hint, so its name was "One namespace per line",
// and a voice user saying "Allowed namespaces" couldn't reach it (WCAG 2.5.3).
describe("Allowed namespaces box", () => {
  it("is named by its setting, with the hint as its description", () => {
    useAppStore.setState({ currentContext: "lab" });
    renderSettings();
    const box = screen.getByRole("textbox", { name: "Allowed namespaces" });
    expect(box).toHaveAccessibleDescription("One namespace per line");
  });
});

// The server takes at most 100 in a request's namespaces (Images, Rollouts,
// Rightsizing, Certificates, Timeline, search). Where the browser keeps the
// setting nothing limited it, and 101 broke those pages and the palette.
describe("Allowed namespaces, at most 100", () => {
  it("won't save more than 100, and says why", () => {
    useAppStore.setState({ currentContext: "lab" });
    renderSettings();
    fireEvent.change(screen.getByRole("textbox", { name: "Allowed namespaces" }), { target: { value: names(101).join("\n") } });
    expect(screen.getByText(/101 namespaces: KubeGlass takes at most 100/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("uses the first 100 of a list saved earlier with more, and Settings says so", () => {
    useAppStore.setState({ currentContext: "lab", allowedNamespacesByContext: { lab: names(101) } });
    const { result, rerender } = renderHook(() => useAllowedNamespaces());
    expect(result.current).toEqual(names(100));
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
    renderSettings();
    expect(screen.getByText(/Only the first 100 of these are used/)).toBeInTheDocument();
  });
});
