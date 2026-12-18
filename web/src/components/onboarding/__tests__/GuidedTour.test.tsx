// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Tests for the GuidedTour component - positioning, navigation, keyboard
 * interaction, accessibility, and edge cases.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fleetState = {
  tourCompleted: false,
  setTourCompleted: vi.fn(),
  visitCount: 1,
  incrementVisitCount: vi.fn(),
};

vi.mock("@/stores/fleetStore", () => ({
  useFleetStore: (selector: (s: Record<string, unknown>) => unknown) => {
    const state: Record<string, unknown> = {
      tourCompleted: fleetState.tourCompleted,
      setTourCompleted: fleetState.setTourCompleted,
      visitCount: fleetState.visitCount,
      incrementVisitCount: fleetState.incrementVisitCount,
    };
    return selector(state);
  },
}));

vi.mock("@/hooks/ui/useIsMobile", () => ({
  useIsMobile: () => false,
}));

const platform = vi.hoisted(() => ({ mac: false }));
vi.mock("@/lib/utils", () => ({
  cn: (...args: unknown[]) =>
    args
      .flat()
      .filter((a) => typeof a === "string")
      .join(" "),
  get isMac() { return platform.mac; },
  isFirefox: false,
}));

vi.mock("@/stores/appStore", () => ({
  useAppStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) =>
      selector({}),
    { getState: () => ({}) },
  ),
}));

import { GuidedTour } from "../GuidedTour";

/** Create a DOM element that the tour targets via `data-tour`. */
function addTourTarget(id: string): HTMLElement {
  const el = document.createElement("div");
  el.setAttribute("data-tour", id);
  el.style.position = "fixed";
  el.style.top = "100px";
  el.style.left = "100px";
  el.style.width = "200px";
  el.style.height = "40px";
  document.body.appendChild(el);
  return el;
}

function removeTourTargets() {
  document.querySelectorAll("[data-tour]").forEach((el) => el.remove());
}

/** Dispatch the custom event that triggers the opt-in tour. */
async function startTour(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event("kubeglass:restart-tour"));
  });
}

beforeEach(() => {
  fleetState.tourCompleted = false;
  fleetState.setTourCompleted = vi.fn();
  fleetState.visitCount = 1;
  fleetState.incrementVisitCount = vi.fn();
  platform.mac = false;
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  cleanup();
  removeTourTargets();
  // And what a test added besides, such as a field or a dialog.
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("GuidedTour", () => {
  describe("render", () => {
    it("renders nothing when tour is completed", () => {
      fleetState.tourCompleted = true;
      addTourTarget("sidebar");
      render(<GuidedTour />);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("renders nothing until tour is explicitly started", () => {
      addTourTarget("sidebar");
      render(<GuidedTour />);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("renders a dialog after tour is started via custom event", async () => {
      addTourTarget("sidebar");
      render(<GuidedTour />);
      await startTour();
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });

    it("shows the first visible step title", async () => {
      addTourTarget("sidebar");
      render(<GuidedTour />);
      await startTour();
      expect(screen.getByText("Sidebar navigation")).toBeInTheDocument();
    });

    it("names this computer's keys: ⌘ on a Mac, Ctrl elsewhere", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      addTourTarget("command-palette");
      addTourTarget("terminal");
      render(<GuidedTour />);
      await startTour();
      expect(screen.getByText("Command palette (Ctrl+K)")).toBeInTheDocument();
      expect(screen.getByText(/^Press Ctrl\+K to jump/)).toBeInTheDocument();
      await user.click(screen.getByLabelText("Next step"));
      expect(screen.getByText(/^Press Ctrl\+` for the dock/)).toBeInTheDocument();
      cleanup();

      platform.mac = true;
      render(<GuidedTour />);
      await startTour();
      expect(screen.getByText("Command palette (⌘K)")).toBeInTheDocument();
      expect(screen.queryByText(/Ctrl\+K/)).toBeNull();
      await user.click(screen.getByLabelText("Next step"));
      expect(screen.getByText(/^Press ⌘` for the dock/)).toBeInTheDocument();
    });

    it("renders step progress dots", async () => {
      addTourTarget("sidebar");
      addTourTarget("command-palette");
      render(<GuidedTour />);
      await startTour();
      // Two visible steps -> two progress dots
      const dots = screen
        .getByRole("dialog")
        .querySelectorAll(".rounded-full.transition-all");
      expect(dots.length).toBe(2);
    });
  });

  describe("navigation", () => {
    it("advances to the next step on Next click", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      addTourTarget("sidebar");
      addTourTarget("command-palette");
      render(<GuidedTour />);
      await startTour();

      expect(screen.getByText("Sidebar navigation")).toBeInTheDocument();
      await user.click(screen.getByLabelText("Next step"));
      expect(screen.getByText("Command palette (Ctrl+K)")).toBeInTheDocument();
    });

    it("goes back on Back click", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      addTourTarget("sidebar");
      addTourTarget("command-palette");
      render(<GuidedTour />);
      await startTour();

      await user.click(screen.getByLabelText("Next step"));
      expect(screen.getByText("Command palette (Ctrl+K)")).toBeInTheDocument();

      await user.click(screen.getByLabelText("Previous step"));
      expect(screen.getByText("Sidebar navigation")).toBeInTheDocument();
    });

    it("calls onFinish when Done is clicked on the last step", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const onFinish = vi.fn();
      addTourTarget("sidebar");
      render(<GuidedTour onFinish={onFinish} />);
      await startTour();

      // Only one step visible -> button shows "Finish tour"
      await user.click(screen.getByLabelText("Finish tour"));
      expect(onFinish).toHaveBeenCalledOnce();
      expect(fleetState.setTourCompleted).toHaveBeenCalledWith(true);
    });

    it("skips tour on Skip button click", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const onFinish = vi.fn();
      addTourTarget("sidebar");
      addTourTarget("command-palette");
      render(<GuidedTour onFinish={onFinish} />);
      await startTour();

      await user.click(screen.getByLabelText("Skip tour"));
      expect(onFinish).toHaveBeenCalledOnce();
      expect(fleetState.setTourCompleted).toHaveBeenCalledWith(true);
    });
  });

  describe("keyboard", () => {
    it("ArrowRight advances to the next step", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      addTourTarget("sidebar");
      addTourTarget("command-palette");
      render(<GuidedTour />);
      await startTour();

      await user.keyboard("{ArrowRight}");
      expect(screen.getByText("Command palette (Ctrl+K)")).toBeInTheDocument();
    });

    it("ArrowLeft goes back", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      addTourTarget("sidebar");
      addTourTarget("command-palette");
      render(<GuidedTour />);
      await startTour();

      await user.keyboard("{ArrowRight}");
      await user.keyboard("{ArrowLeft}");
      expect(screen.getByText("Sidebar navigation")).toBeInTheDocument();
    });

    it("Escape dismisses the tour", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const onFinish = vi.fn();
      addTourTarget("sidebar");
      render(<GuidedTour onFinish={onFinish} />);
      await startTour();

      await user.keyboard("{Escape}");
      expect(onFinish).toHaveBeenCalledOnce();
    });
  });

  describe("motion", () => {
    it("scrolls a step's target into view at once with Turn off animations on", async () => {
      document.documentElement.setAttribute("data-a11y-motion", "reduce");
      const scrollIntoView = vi.fn();
      Element.prototype.scrollIntoView = scrollIntoView;
      try {
        const target = addTourTarget("sidebar");
        // Out of the window, so the tour scrolls to it.
        target.getBoundingClientRect = () => ({ top: 2000, left: 100, width: 200, height: 40, bottom: 2040, right: 300, x: 100, y: 2000, toJSON: () => ({}) });
        render(<GuidedTour />);
        await startTour();
        await act(async () => { vi.advanceTimersByTime(500); });
        expect(scrollIntoView).toHaveBeenCalled();
        expect(scrollIntoView.mock.calls.every(([o]) => (o as ScrollIntoViewOptions).behavior !== "smooth")).toBe(true);
      } finally {
        document.documentElement.removeAttribute("data-a11y-motion");
      }
    });
  });

  // The tour took the arrows, Enter and Esc wherever the focus was: a field's caret, its own buttons, a dialog's Esc.
  describe("keys meant for something else", () => {
    it("leaves a text field its arrows and Enter", async () => {
      addTourTarget("sidebar");
      addTourTarget("command-palette");
      const form = document.createElement("form");
      const input = document.createElement("input");
      form.append(input);
      document.body.append(form);
      render(<GuidedTour />);
      await startTour();
      input.focus();
      expect(fireEvent.keyDown(input, { key: "ArrowRight" })).toBe(true);
      expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
      expect(screen.getByText("Sidebar navigation")).toBeInTheDocument();
      form.remove();
    });

    it("leaves Enter on its own buttons, and on the page's, to the button", async () => {
      addTourTarget("sidebar");
      addTourTarget("command-palette");
      const page = document.createElement("button");
      document.body.append(page);
      render(<GuidedTour />);
      await startTour();
      expect(fireEvent.keyDown(screen.getByRole("button", { name: "Skip tour" }), { key: "Enter" })).toBe(true);
      expect(fireEvent.keyDown(page, { key: "Enter" })).toBe(true);
      expect(screen.getByText("Sidebar navigation")).toBeInTheDocument();
      page.remove();
    });

    it("leaves Esc to an open dialog", async () => {
      const onFinish = vi.fn();
      addTourTarget("sidebar");
      const dialog = document.createElement("div");
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      document.body.append(dialog);
      render(<GuidedTour onFinish={onFinish} />);
      await startTour();
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(onFinish).not.toHaveBeenCalled();
      dialog.remove();
    });

    it("has no step without a target: the top bar's search is the command palette's", async () => {
      addTourTarget("search");
      render(<GuidedTour />);
      await startTour();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  describe("state", () => {
    it("skips steps whose target is not in the DOM", async () => {
      // Only add command-palette - sidebar step should be skipped
      addTourTarget("command-palette");
      render(<GuidedTour />);
      await startTour();
      expect(screen.getByText("Command palette (Ctrl+K)")).toBeInTheDocument();
    });

    it("renders nothing when no steps have targets", async () => {
      const onFinish = vi.fn();
      // No data-tour elements in the DOM - nothing to show
      render(<GuidedTour onFinish={onFinish} />);
      await startTour();
      // With no visible steps, the component should not render a dialog
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("restarts on kubeglass:restart-tour custom event", async () => {
      addTourTarget("sidebar");
      addTourTarget("command-palette");
      render(<GuidedTour />);

      // Fire restart event - should call setTourCompleted(false) and reset index
      await act(async () => {
        window.dispatchEvent(new Event("kubeglass:restart-tour"));
      });
      expect(fleetState.setTourCompleted).toHaveBeenCalledWith(false);
    });
  });

  describe("edge cases", () => {
    it("handles target element at viewport edge (right)", async () => {
      const el = addTourTarget("sidebar");
      el.style.left = `${window.innerWidth - 50}px`;
      el.style.top = "100px";
      render(<GuidedTour />);
      await startTour();
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });

    it("handles target element at viewport edge (bottom)", async () => {
      const el = addTourTarget("sidebar");
      el.style.top = `${window.innerHeight - 20}px`;
      el.style.left = "100px";
      render(<GuidedTour />);
      await startTour();
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });

    it("renders close button with accessible label", async () => {
      addTourTarget("sidebar");
      render(<GuidedTour />);
      await startTour();
      expect(screen.getByLabelText("Close tour")).toBeInTheDocument();
    });

    it("has an ARIA live region for screen readers", async () => {
      addTourTarget("sidebar");
      render(<GuidedTour />);
      await startTour();
      const portal = document.querySelector('[aria-live="assertive"]');
      expect(portal).toBeInTheDocument();
    });

    it("renders without onFinish callback", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      addTourTarget("sidebar");
      render(<GuidedTour />);
      await startTour();
      // Should not throw when clicking Done without onFinish
      await user.click(screen.getByLabelText("Finish tour"));
      expect(fleetState.setTourCompleted).toHaveBeenCalledWith(true);
    });
  });

  describe("accessibility", () => {
    it("dialog has aria-label with current step title", async () => {
      addTourTarget("sidebar");
      render(<GuidedTour />);
      await startTour();
      expect(screen.getByRole("dialog")).toHaveAttribute(
        "aria-label",
        "Tour: Sidebar navigation"
      );
    });

    it("buttons have accessible labels", async () => {
      addTourTarget("sidebar");
      addTourTarget("command-palette");
      render(<GuidedTour />);
      await startTour();
      expect(screen.getByLabelText("Previous step")).toBeInTheDocument();
      expect(screen.getByLabelText("Next step")).toBeInTheDocument();
      expect(screen.getByLabelText("Close tour")).toBeInTheDocument();
      expect(screen.getByLabelText("Skip tour")).toBeInTheDocument();
    });
  });

  describe("step navigation edge cases", () => {
    it("Back button is disabled on the first step", async () => {
      addTourTarget("sidebar");
      addTourTarget("command-palette");
      render(<GuidedTour />);
      await startTour();

      const backBtn = screen.getByLabelText("Previous step");
      expect(backBtn).toBeDisabled();
    });

    it("navigates through all available steps", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      addTourTarget("sidebar");
      addTourTarget("command-palette");
      addTourTarget("resource-table");
      render(<GuidedTour />);
      await startTour();

      expect(screen.getByText("Sidebar navigation")).toBeInTheDocument();
      await user.click(screen.getByLabelText("Next step"));
      expect(screen.getByText("Command palette (Ctrl+K)")).toBeInTheDocument();
      await user.click(screen.getByLabelText("Next step"));
      expect(screen.getByText("Table shortcuts")).toBeInTheDocument();

      // Last step -> "Finish tour" label
      expect(screen.getByLabelText("Finish tour")).toBeInTheDocument();
    });

    it("close button dismisses the tour", async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const onFinish = vi.fn();
      addTourTarget("sidebar");
      render(<GuidedTour onFinish={onFinish} />);
      await startTour();

      await user.click(screen.getByLabelText("Close tour"));
      expect(onFinish).toHaveBeenCalledOnce();
    });

    it("auto-finishes when all step targets are removed from DOM", async () => {
      const onFinish = vi.fn();
      render(<GuidedTour onFinish={onFinish} />);

      // No targets in DOM -> auto-finish
      await startTour();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("handles many steps with only some targets present", async () => {
      // Only add a few of the possible steps
      addTourTarget("terminal");
      addTourTarget("search");
      render(<GuidedTour />);
      await startTour();

      // Should show the first available step
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });
  });
});
