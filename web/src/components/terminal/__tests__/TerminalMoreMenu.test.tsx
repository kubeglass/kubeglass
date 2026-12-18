// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The More menu's panel height choice: the way to resize the dock
 * without dragging its top edge (WCAG 2.5.7).
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTerminalStore } from "@/stores/terminalStore";

import { TerminalMoreMenu } from "../TerminalMoreMenu";
import { clampPanelHeight, maxPanelHeight, MIN_PANEL_HEIGHT, panelHeightFor, panelSizeOf } from "../terminalSizes";

const initial = useTerminalStore.getState();
let innerHeight: number;

beforeEach(() => {
  innerHeight = window.innerHeight;
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 1000 });
  useTerminalStore.setState({ panelHeight: 300, isFullscreen: false });
});

afterEach(() => {
  Object.defineProperty(window, "innerHeight", { configurable: true, value: innerHeight });
  useTerminalStore.setState(initial, true);
});

function renderMenu(onClose = vi.fn(), onSettings = vi.fn()) {
  render(
    <TerminalMoreMenu
      onQuickCmds={vi.fn()}
      onColonCmds={vi.fn()}
      onHistory={vi.fn()}
      onRecording={vi.fn()}
      onSettings={onSettings}
      onClose={onClose}
      showQuickCmds={false}
      showColonCmds={false}
      showHistory={false}
      activeSessionId={null}
    />,
  );
  return onClose;
}

describe("panel heights", () => {
  it("are shares of the window", () => {
    expect(panelHeightFor("small")).toBe(250);
    expect(panelHeightFor("medium")).toBe(400);
    expect(panelHeightFor("large")).toBe(600);
  });

  it("stay between the panel's least and greatest height", () => {
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 300 });
    expect(maxPanelHeight()).toBe(200);
    expect(panelHeightFor("small")).toBe(MIN_PANEL_HEIGHT);
    expect(panelHeightFor("large")).toBe(180);
    expect(clampPanelHeight(50)).toBe(MIN_PANEL_HEIGHT);
    expect(clampPanelHeight(900)).toBe(200);
  });

  it("name a height that is one of them, and nothing for a dragged one", () => {
    expect(panelSizeOf(400)).toBe("medium");
    expect(panelSizeOf(601)).toBe("large");
    expect(panelSizeOf(333)).toBeNull();
  });
});

describe("TerminalMoreMenu panel height", () => {
  it("offers small, medium and large as a group of radios", () => {
    renderMenu();
    const group = screen.getByRole("group", { name: "Dock height" });
    const radios = screen.getAllByRole("menuitemradio");
    expect(radios.map((r) => r.textContent)).toEqual(["Small", "Medium", "Large"]);
    for (const radio of radios) expect(group.contains(radio)).toBe(true);
  });

  it("ticks none when the panel was dragged to another height", () => {
    renderMenu();
    for (const radio of screen.getAllByRole("menuitemradio")) {
      expect(radio.getAttribute("aria-checked")).toBe("false");
    }
  });

  it("checks the size the panel is", () => {
    useTerminalStore.setState({ panelHeight: 600 });
    renderMenu();
    expect(screen.getByRole("menuitemradio", { name: "Large" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitemradio", { name: "Small" }).getAttribute("aria-checked")).toBe("false");
  });

  it("sets and keeps the height chosen with a click, and closes", () => {
    const onClose = renderMenu();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Large" }));
    expect(useTerminalStore.getState().panelHeight).toBe(600);
    expect(onClose).toHaveBeenCalled();
    // The store saves panelHeight, so the choice outlasts a reload like a dragged height.
    const saved = JSON.parse(localStorage.getItem("kubeglass-terminal-store") ?? "{}") as { state?: { panelHeight?: number } };
    expect(saved.state?.panelHeight).toBe(600);
  });

  it("leaves full screen for the height chosen", () => {
    useTerminalStore.setState({ panelHeight: 250, isFullscreen: true });
    renderMenu();
    expect(screen.getByRole("menuitemradio", { name: "Small" }).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Small" }));
    expect(useTerminalStore.getState().isFullscreen).toBe(false);
    expect(useTerminalStore.getState().panelHeight).toBe(250);
  });
});

describe("TerminalMoreMenu settings", () => {
  it("sends Terminal settings to Settings, where the terminal's preferences are", () => {
    const onSettings = vi.fn();
    const onClose = renderMenu(vi.fn(), onSettings);
    fireEvent.click(screen.getByRole("menuitem", { name: "Terminal settings" }));
    expect(onSettings).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
});
