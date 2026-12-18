// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

const fleetState = {
  tourCompleted: true,
  visitCount: 2,
};

vi.mock("@/stores/fleetStore", () => ({
  useFleetStore: (selector: (state: typeof fleetState) => unknown) => selector(fleetState),
}));

import { OnboardingTooltips, tipsPage } from "../OnboardingTooltips";

describe("OnboardingTooltips", () => {
  beforeEach(() => {
    localStorage.clear();
    fleetState.tourCompleted = true;
    fleetState.visitCount = 2;
  });

  it("shows relevant dashboard tips only during early visits", () => {
    render(<OnboardingTooltips pathname="/" />);

    expect(screen.getByText(/Search for anything/i)).toBeInTheDocument();
    expect(screen.getByText(/^1\/\d+$/)).toBeInTheDocument();
  });

  it("stays hidden after the onboarding visit window", () => {
    fleetState.visitCount = 6;

    render(<OnboardingTooltips pathname="/" />);

    expect(screen.queryByText(/Search for anything/i)).not.toBeInTheDocument();
  });

  it("does not show dashboard tips on unrelated pages", () => {
    render(<OnboardingTooltips pathname="/settings" />);

    expect(screen.queryByText(/Search for anything/i)).not.toBeInTheDocument();
  });

  it("dismisses the current tip", async () => {
    const user = userEvent.setup();

    render(<OnboardingTooltips pathname="/" />);

    await user.click(screen.getByRole("button", { name: /Got it/i }));

    expect(screen.queryByText(/Search for anything/i)).not.toBeInTheDocument();
  });

  it("does not throw when the onboarding visit window closes after render", () => {
    const { rerender, container } = render(<OnboardingTooltips pathname="/" />);

    expect(screen.getByText(/Search for anything/i)).toBeInTheDocument();

    fleetState.visitCount = 6;

    expect(() => {
      rerender(<OnboardingTooltips pathname="/" />);
    }).not.toThrow();

    expect(container).toBeEmptyDOMElement();
  });

  it("does not throw when a previously unrelated page becomes eligible for tips", () => {
    const { rerender } = render(<OnboardingTooltips pathname="/settings" />);

    expect(screen.queryByText(/Search for anything/i)).not.toBeInTheDocument();

    expect(() => {
      rerender(<OnboardingTooltips pathname="/" />);
    }).not.toThrow();

    expect(screen.getByText(/Search for anything/i)).toBeInTheDocument();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(<OnboardingTooltips pathname="/" />);
    expect(await axe(container, {
      rules: {
        "color-contrast": { enabled: false },
      },
    })).toHaveNoViolations();
  });

  // Next tip read "2/1", and the j/k tip waited for a "workloads" page that no address shows.
  it("counts the page's tips as it goes through them", async () => {
    const user = userEvent.setup();
    render(<OnboardingTooltips pathname="/" />);
    expect(screen.getByText("1/2")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Next tip/i }));
    expect(screen.getByText("2/2")).toBeInTheDocument();
    expect(screen.getByText("The dock")).toBeInTheDocument();
  });

  it("shows the list keys on a list, without a count for one tip", () => {
    render(<OnboardingTooltips pathname="/resources/pods" />);
    expect(screen.getByText(/Use j and k/)).toBeInTheDocument();
    expect(screen.queryByText("1/1")).toBeNull();
  });

  it("knows a list from the kinds index and an object's page", () => {
    expect(tipsPage("/")).toBe("dashboard");
    expect(tipsPage("/resources/pods")).toBe("resource-list");
    expect(tipsPage("/resources/deployments.apps")).toBe("resource-list");
    expect(tipsPage("/resources")).toBe("resources");
    expect(tipsPage("/resources/pods/shop/web-1")).toBe("resources");
    expect(tipsPage("/resources/nodes/node-1")).toBe("resources");
    expect(tipsPage("/settings")).toBe("settings");
  });
});
