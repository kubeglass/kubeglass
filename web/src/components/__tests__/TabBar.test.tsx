// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { TabBar, type TabItem } from "@/components/ui/TabBar";

const TABS: TabItem[] = [
  { id: "pods", label: "Pods" },
  { id: "services", label: "Services" },
  { id: "ingress", label: "Ingress" },
];

describe("TabBar", () => {
  it("renders all tabs", () => {
    render(<TabBar tabs={TABS} activeTab="pods" onTabChange={() => {}} ariaLabel="Resources" />);
    expect(screen.getByRole("tablist")).toBeTruthy();
    expect(screen.getAllByRole("tab")).toHaveLength(3);
  });

  it("marks active tab as selected", () => {
    render(<TabBar tabs={TABS} activeTab="services" onTabChange={() => {}} ariaLabel="Resources" />);
    const active = screen.getByRole("tab", { selected: true });
    expect(active).toBeTruthy();
    expect(active.textContent).toContain("Services");
  });

  it("sets aria-label on tablist", () => {
    render(<TabBar tabs={TABS} activeTab="pods" onTabChange={() => {}} ariaLabel="Resource tabs" />);
    expect(screen.getByRole("tablist")).toHaveAttribute("aria-label", "Resource tabs");
  });

  it("calls onTabChange when tab is clicked", async () => {
    const user = userEvent.setup();
    const onTabChange = vi.fn();
    render(<TabBar tabs={TABS} activeTab="pods" onTabChange={onTabChange} ariaLabel="Resources" />);
    await user.click(screen.getByRole("tab", { name: "Services" }));
    expect(onTabChange).toHaveBeenCalledWith("services");
  });

  it("navigates tabs with ArrowRight", async () => {
    const user = userEvent.setup();
    const onTabChange = vi.fn();
    render(<TabBar tabs={TABS} activeTab="pods" onTabChange={onTabChange} ariaLabel="Resources" />);
    const firstTab = screen.getByRole("tab", { name: "Pods" });
    firstTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(onTabChange).toHaveBeenCalledWith("services");
  });

  it("navigates tabs with ArrowLeft (wraps around)", async () => {
    const user = userEvent.setup();
    const onTabChange = vi.fn();
    render(<TabBar tabs={TABS} activeTab="pods" onTabChange={onTabChange} ariaLabel="Resources" />);
    const firstTab = screen.getByRole("tab", { name: "Pods" });
    firstTab.focus();
    await user.keyboard("{ArrowLeft}");
    expect(onTabChange).toHaveBeenCalledWith("ingress");
  });

  it("navigates to first tab on Home", async () => {
    const user = userEvent.setup();
    const onTabChange = vi.fn();
    render(<TabBar tabs={TABS} activeTab="ingress" onTabChange={onTabChange} ariaLabel="Resources" />);
    const lastTab = screen.getByRole("tab", { name: "Ingress" });
    lastTab.focus();
    await user.keyboard("{Home}");
    expect(onTabChange).toHaveBeenCalledWith("pods");
  });

  it("navigates to last tab on End", async () => {
    const user = userEvent.setup();
    const onTabChange = vi.fn();
    render(<TabBar tabs={TABS} activeTab="pods" onTabChange={onTabChange} ariaLabel="Resources" />);
    const firstTab = screen.getByRole("tab", { name: "Pods" });
    firstTab.focus();
    await user.keyboard("{End}");
    expect(onTabChange).toHaveBeenCalledWith("ingress");
  });

  it("renders count badge", () => {
    const tabs: TabItem[] = [{ id: "pods", label: "Pods", count: 42 }];
    render(<TabBar tabs={tabs} activeTab="pods" onTabChange={() => {}} ariaLabel="Resources" />);
    expect(screen.getByText("42")).toBeTruthy();
  });

  it("caps count display at 999+", () => {
    const tabs: TabItem[] = [{ id: "pods", label: "Pods", count: 1500 }];
    render(<TabBar tabs={tabs} activeTab="pods" onTabChange={() => {}} ariaLabel="Resources" />);
    expect(screen.getByText("999+")).toBeTruthy();
  });

  it("renders health dot", () => {
    const tabs: TabItem[] = [{ id: "pods", label: "Pods", count: 5, health: "error" }];
    const { container } = render(
      <TabBar tabs={tabs} activeTab="pods" onTabChange={() => {}} ariaLabel="Resources" />,
    );
    expect(container.querySelector(".bg-status-error")).toBeTruthy();
  });

  it("renders group separator", () => {
    const tabs: TabItem[] = [
      { id: "pods", label: "Pods" },
      { id: "logs", label: "Logs", groupSeparator: true },
    ];
    const { container } = render(
      <TabBar tabs={tabs} activeTab="pods" onTabChange={() => {}} ariaLabel="Resources" />,
    );
    expect(container.querySelector("[aria-hidden='true']")).toBeTruthy();
  });

  it("applies pill variant by default", () => {
    render(<TabBar tabs={TABS} activeTab="pods" onTabChange={() => {}} ariaLabel="Resources" />);
    const tab = screen.getByRole("tab", { selected: true });
    expect(tab.className).toContain("rounded-md");
  });

  it("applies underline variant", () => {
    render(
      <TabBar tabs={TABS} activeTab="pods" onTabChange={() => {}} ariaLabel="R" variant="underline" />,
    );
    const tab = screen.getByRole("tab", { selected: true });
    expect(tab.className).toContain("border-b-2");
  });

  it("renders trailing content", () => {
    render(
      <TabBar
        tabs={TABS}
        activeTab="pods"
        onTabChange={() => {}}
        ariaLabel="Resources"
        trailing={<span data-testid="trailing">Actions</span>}
      />,
    );
    expect(screen.getByTestId("trailing")).toBeTruthy();
  });

  it("sets tabIndex=0 on active tab and -1 on others", () => {
    render(<TabBar tabs={TABS} activeTab="services" onTabChange={() => {}} ariaLabel="Resources" />);
    const tabs = screen.getAllByRole("tab");
    expect(tabs[0]).toHaveAttribute("tabindex", "-1");
    expect(tabs[1]).toHaveAttribute("tabindex", "0");
    expect(tabs[2]).toHaveAttribute("tabindex", "-1");
  });

  it("switches on the page's number keys, except while a view with its own keys has the focus", () => {
    const onTabChange = vi.fn();
    render(
      <>
        <TabBar tabs={TABS} activeTab="pods" onTabChange={onTabChange} ariaLabel="Resources" numberKeys />
        <div data-own-keys=""><button type="button">In the log viewer</button></div>
      </>,
    );
    const press = (index: number) => window.dispatchEvent(new CustomEvent("kubeglass:switch-tab", { detail: { index } }));
    press(1);
    expect(onTabChange).toHaveBeenLastCalledWith("services");
    onTabChange.mockClear();
    screen.getByRole("button", { name: "In the log viewer" }).focus();
    press(2);
    expect(onTabChange).not.toHaveBeenCalled();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(
      <>
        <TabBar
          tabs={TABS}
          activeTab="pods"
          onTabChange={() => {}}
          ariaLabel="Resource tabs"
          getPanelId={(id) => `tabpanel-${id}`}
        />
        {/* Matching panels so aria-controls references are valid */}
        <div id="tabpanel-pods" role="tabpanel">Pods content</div>
        <div id="tabpanel-services" role="tabpanel" hidden>Services content</div>
        <div id="tabpanel-ingress" role="tabpanel" hidden>Ingress content</div>
      </>,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
