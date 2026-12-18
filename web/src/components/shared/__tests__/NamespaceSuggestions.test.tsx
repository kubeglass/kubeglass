// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Tests for NamespaceSuggestions - rendering conditions, suggestion buttons,
 * "All namespaces" button, and edge cases.
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

const appState: Record<string, unknown> = {
  currentNamespace: "default",
  setCurrentNamespace: vi.fn(),
};

vi.mock("@/stores/appStore", () => ({
  useAppStore: (sel: (s: Record<string, unknown>) => unknown) => sel(appState),
}));

const namespacesData = {
  data: [
    { metadata: { name: "default" } },
    { metadata: { name: "kube-system" } },
    { metadata: { name: "monitoring" } },
    { metadata: { name: "staging" } },
  ],
};

vi.mock("@/hooks/kube-query/resource-hooks", () => ({
  useNamespaces: () => namespacesData,
}));

vi.mock("@/lib/utils", () => ({
  cn: (...args: unknown[]) =>
    args.flat().filter((a) => typeof a === "string").join(" "),
}));

import { NamespaceSuggestions } from "../NamespaceSuggestions";

describe("NamespaceSuggestions", () => {
  it("returns null when currentNamespace is 'all'", () => {
    appState.currentNamespace = "all";
    const { container } = render(<NamespaceSuggestions />);
    expect(container.firstChild).toBeNull();
    appState.currentNamespace = "default";
  });

  it("returns null when currentNamespace is undefined", () => {
    appState.currentNamespace = "";
    const { container } = render(<NamespaceSuggestions />);
    expect(container.firstChild).toBeNull();
    appState.currentNamespace = "default";
  });

  it("returns null when namespaces has only one entry", () => {
    const orig = namespacesData.data;
    namespacesData.data = [{ metadata: { name: "default" } }];
    const { container } = render(<NamespaceSuggestions />);
    expect(container.firstChild).toBeNull();
    namespacesData.data = orig;
  });

  it("renders suggestion buttons for other namespaces", () => {
    render(<NamespaceSuggestions />);
    expect(screen.getByText("kube-system")).toBeInTheDocument();
    expect(screen.getByText("monitoring")).toBeInTheDocument();
    expect(screen.getByText("staging")).toBeInTheDocument();
    // Current namespace should not appear as suggestion
    expect(screen.queryByText("default")).not.toBeInTheDocument();
  });

  it("renders 'All Namespaces' button", () => {
    render(<NamespaceSuggestions />);
    expect(screen.getByText("All namespaces")).toBeInTheDocument();
  });

  it("calls setCurrentNamespace when suggestion is clicked", async () => {
    const user = userEvent.setup();
    const setNs = vi.fn();
    appState.setCurrentNamespace = setNs;

    render(<NamespaceSuggestions />);
    await user.click(screen.getByText("kube-system"));
    expect(setNs).toHaveBeenCalledWith("kube-system");
  });

  it("calls setCurrentNamespace('all') when All Namespaces is clicked", async () => {
    const user = userEvent.setup();
    const setNs = vi.fn();
    appState.setCurrentNamespace = setNs;

    render(<NamespaceSuggestions />);
    await user.click(screen.getByText("All namespaces"));
    expect(setNs).toHaveBeenCalledWith("all");
  });

  it("respects limit prop", () => {
    render(<NamespaceSuggestions limit={2} />);
    // Should show at most 2 namespace suggestions (excluding current)
    const buttons = screen.getAllByRole("button");
    // limit=2 namespace buttons + 1 "All namespaces" = 3
    expect(buttons.length).toBeLessThanOrEqual(3);
  });

  it("renders 'Try another namespace' label", () => {
    render(<NamespaceSuggestions />);
    expect(screen.getByText("Try another namespace:")).toBeInTheDocument();
  });

  it("skips namespaces with no name", () => {
    const orig = namespacesData.data;
    namespacesData.data = [
      { metadata: { name: "default" } },
      { metadata: { name: undefined } } as unknown as { metadata: { name: string } },
      { metadata: { name: "kube-system" } },
    ];
    render(<NamespaceSuggestions />);
    expect(screen.getByText("kube-system")).toBeInTheDocument();
    namespacesData.data = orig;
  });

  it("applies className prop", () => {
    const { container } = render(<NamespaceSuggestions className="custom-class" />);
    expect(container.querySelector(".custom-class")).toBeTruthy();
  });

  it("returns null when no suggestions after filtering", () => {
    const orig = namespacesData.data;
    namespacesData.data = [
      { metadata: { name: "default" } },
      { metadata: { name: "default" } },
    ];
    const { container } = render(<NamespaceSuggestions />);
    // After filtering current namespace, 0 suggestions -> returns null
    expect(container.firstChild).toBeNull();
    namespacesData.data = orig;
  });

  it("does not throw when namespace suggestions become visible after being hidden", () => {
    appState.currentNamespace = "all";
    const { rerender } = render(<NamespaceSuggestions key="hidden" />);

    expect(screen.queryByText("Try another namespace:")).not.toBeInTheDocument();

    appState.currentNamespace = "default";

    expect(() => {
      rerender(<NamespaceSuggestions key="visible" />);
    }).not.toThrow();

    expect(screen.getByText("Try another namespace:")).toBeInTheDocument();
  });

  it("does not throw when suggestions disappear after namespace changes to all", () => {
    appState.currentNamespace = "default";
    const { rerender, container } = render(<NamespaceSuggestions key="visible" />);

    expect(screen.getByText("Try another namespace:")).toBeInTheDocument();

    appState.currentNamespace = "all";

    expect(() => {
      rerender(<NamespaceSuggestions key="hidden" />);
    }).not.toThrow();

    expect(container.firstChild).toBeNull();
  });
});
