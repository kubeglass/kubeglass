// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ToolbarPopover } from "../ToolbarPopover";

/** A 24 px toolbar button whose top edge is `top` px down the window. */
function anchorAt(top: number) {
  const anchor = document.createElement("button");
  anchor.getBoundingClientRect = () => ({ top, bottom: top + 24, left: 1000, right: 1024, width: 24, height: 24, x: 1000, y: top, toJSON: () => ({}) });
  return { current: anchor };
}

/** Opens `height` px of content from a button `top` px down a 900 px window; 600 is where the dock's toolbar sits. */
function renderWithContent(height: number, top = 600) {
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(height);
  render(
    <ToolbarPopover anchorRef={anchorAt(top)} open onClose={() => {}}>
      <div>menu</div>
    </ToolbarPopover>,
  );
  return screen.getByText("menu").parentElement!;
}

let innerHeight: number;
beforeEach(() => {
  innerHeight = window.innerHeight;
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
});
afterEach(() => {
  Object.defineProperty(window, "innerHeight", { configurable: true, value: innerHeight });
  vi.restoreAllMocks();
});

/** A menu in a popover from a button in the page, as the Shell tab's More menu is. */
function MenuIn({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <ToolbarPopover anchorRef={menuAnchor} open={open} onClose={onClose}>
      <div role="menu" aria-label="More terminal actions">
        <button role="menuitem">Search</button>
        <button role="menuitem" disabled>Clear</button>
        <button role="menuitemradio" aria-checked>Small</button>
        <button role="menuitem">Settings</button>
      </div>
    </ToolbarPopover>
  );
}
const menuAnchor = { current: null as HTMLButtonElement | null };

describe("ToolbarPopover", () => {
  // Its menus took no focus and had no arrow keys, so the keyboard couldn't use them.
  it("works a menu in it as a menu button's: the first item, the arrows, Home and End, and back to the button", async () => {
    const button = document.createElement("button");
    button.textContent = "More";
    document.body.appendChild(button);
    menuAnchor.current = button;
    const onClose = vi.fn();
    const { rerender } = render(<MenuIn open onClose={onClose} />);
    expect(screen.getByText("Search")).toHaveFocus();
    fireEvent.keyDown(screen.getByText("Search"), { key: "ArrowDown" });
    expect(screen.getByText("Small")).toHaveFocus();
    fireEvent.keyDown(screen.getByText("Small"), { key: "End" });
    expect(screen.getByText("Settings")).toHaveFocus();
    fireEvent.keyDown(screen.getByText("Settings"), { key: "ArrowDown" });
    expect(screen.getByText("Search")).toHaveFocus();
    fireEvent.keyDown(screen.getByText("Search"), { key: "ArrowUp" });
    expect(screen.getByText("Settings")).toHaveFocus();
    fireEvent.keyDown(screen.getByText("Settings"), { key: "Home" });
    expect(screen.getByText("Search")).toHaveFocus();
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.keyDown(screen.getByText("Search"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    rerender(<MenuIn open={false} onClose={onClose} />);
    expect(button).toHaveFocus();
    // Tab closes it, from the button, so Tab goes on from there.
    rerender(<MenuIn open onClose={onClose} />);
    fireEvent.keyDown(screen.getByText("Search"), { key: "Tab" });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(button).toHaveFocus();
    button.remove();
  });

  // Esc closes the menu only: the maximized Shell tab, whose Esc restores its size, leaves a press something took.
  it("takes the Esc that closes it", async () => {
    const onClose = vi.fn();
    render(<ToolbarPopover anchorRef={anchorAt(100)} open onClose={onClose}><button>Recording</button></ToolbarPopover>);
    // It listens from the next tick, so the click that opened it doesn't close it.
    await new Promise((r) => setTimeout(r, 0));
    const press = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    screen.getByText("Recording").dispatchEvent(press);
    expect(onClose).toHaveBeenCalledOnce();
    expect(press.defaultPrevented).toBe(true);
  });

  it("opens below its button when the content fits there", () => {
    const popover = renderWithContent(200);
    expect(popover.style.top).toBe("628px");
    expect(popover.style.bottom).toBe("");
  });

  it("opens above when the content doesn't fit below and there is more room above", () => {
    const popover = renderWithContent(400);
    expect(popover.style.bottom).toBe("304px");
    expect(popover.style.top).toBe("");
    expect(popover.style.maxHeight).toBe("588px");
  });

  it("stays below when there is more room below, and scrolls", () => {
    const popover = renderWithContent(800, 200);
    expect(popover.style.top).toBe("228px");
    expect(popover.style.maxHeight).toBe("664px");
  });
});
