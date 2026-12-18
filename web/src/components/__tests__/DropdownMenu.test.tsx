// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { DropdownMenu, type MenuItem } from "@/components/ui/DropdownMenu";

const ITEMS: MenuItem[] = [
  { label: "Edit", onClick: vi.fn() },
  { label: "Duplicate", onClick: vi.fn() },
  { type: "separator" },
  { label: "Delete", onClick: vi.fn(), variant: "danger" },
];

describe("DropdownMenu", () => {
  it("renders trigger but not menu initially", () => {
    render(<DropdownMenu trigger={<button>Actions</button>} items={ITEMS} />);
    expect(screen.getByText("Actions")).toBeTruthy();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens menu on trigger click", async () => {
    const user = userEvent.setup();
    render(<DropdownMenu trigger={<button>Actions</button>} items={ITEMS} />);
    await user.click(screen.getByText("Actions"));
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(screen.getByText("Edit")).toBeTruthy();
    expect(screen.getByText("Delete")).toBeTruthy();
  });

  // A touch screen has no keys to press.
  it("hides an item's key hint on a touch screen", async () => {
    const user = userEvent.setup();
    render(<DropdownMenu trigger={<button>Actions</button>} items={[{ label: "Restart", onClick: vi.fn(), shortcut: "r" }]} />);
    await user.click(screen.getByText("Actions"));
    expect(within(screen.getByRole("menu")).getByText("r")).toHaveClass("pointer-coarse:hidden");
  });

  it("closes menu on Escape", async () => {
    const user = userEvent.setup();
    render(<DropdownMenu trigger={<button>Actions</button>} items={ITEMS} />);
    await user.click(screen.getByText("Actions"));
    expect(screen.getByRole("menu")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  // Esc left the focus on the page, so the next Tab started from the top.
  it("gives the focus back to its trigger on Escape, also from a menu in a portal", async () => {
    const user = userEvent.setup();
    for (const portal of [false, true]) {
      const { unmount } = render(<DropdownMenu trigger={<button>Actions</button>} items={ITEMS} portal={portal} />);
      await user.click(screen.getByText("Actions"));
      expect(screen.getByRole("menu")).toContainElement(document.activeElement as HTMLElement);
      await user.keyboard("{Escape}");
      expect(screen.getByText("Actions")).toHaveFocus();
      unmount();
    }
  });

  // A menu in a portal is hidden until it is placed, and took no focus: Export and a row's ⋯.
  it("puts the focus on the first item of a menu in a portal too", async () => {
    const user = userEvent.setup();
    render(<DropdownMenu trigger={<button>Export</button>} items={ITEMS} portal />);
    screen.getByText("Export").focus();
    await user.keyboard("{Enter}");
    expect(screen.getAllByRole("menuitem")[0]).toHaveFocus();
  });

  // A phone's object menu opened past the screen's edge, and the page scrolled sideways.
  it("keeps a menu in a portal on the screen, whichever way it is aligned", async () => {
    const user = userEvent.setup();
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(390);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(288);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ x: 104, y: 180, width: 36, height: 28 }));
    try {
      for (const [align, left] of [["start", "98px"], ["end", "4px"]] as const) {
        const { unmount } = render(<DropdownMenu trigger={<button>More</button>} items={ITEMS} align={align} portal />);
        await user.click(screen.getByText("More"));
        expect(screen.getByRole("menu").style.left).toBe(left);
        expect(screen.getByRole("menu").style.right).toBe("");
        unmount();
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  // An object's extension Actions menu, not in a portal, opened 38 px past a phone's left edge.
  it("keeps a menu that isn't in a portal on the screen, placed in its trigger's box", async () => {
    const user = userEvent.setup();
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(390);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(288);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ x: 104, y: 180, width: 36, height: 28 }));
    try {
      // End-aligned it would start at 140 - 288 = -148; start-aligned it would end at 392.
      for (const [align, left] of [["end", "-100px"], ["start", "-6px"]] as const) {
        const { unmount } = render(<DropdownMenu trigger={<button>Actions</button>} items={ITEMS} align={align} />);
        await user.click(screen.getByText("Actions"));
        const menu = screen.getByRole("menu");
        expect(menu.style.left).toBe(left);
        expect(menu.style.top).toBe("32px");
        expect(menu.style.position).toBe("");
        expect(menu.style.visibility).toBe("");
        unmount();
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  // A phone fires resize when its address bar collapses or comes back, as the page scrolls.
  it("places a menu that isn't in a portal again when the window resizes, and closes one in a portal", async () => {
    const user = userEvent.setup();
    let screenHeight = 844;
    vi.spyOn(window, "innerHeight", "get").mockImplementation(() => screenHeight);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ x: 20, y: 780, width: 36, height: 28 }));
    try {
      const { unmount } = render(<DropdownMenu trigger={<button>Actions</button>} items={ITEMS} />);
      await user.click(screen.getByText("Actions"));
      expect(screen.getByRole("menu").style.top).toBe("-204px");
      screenHeight = 1100;
      act(() => { window.dispatchEvent(new Event("resize")); });
      expect(screen.getByRole("menu").style.top).toBe("32px");
      unmount();

      render(<DropdownMenu trigger={<button>Actions</button>} items={ITEMS} portal />);
      await user.click(screen.getByText("Actions"));
      expect(screen.getByRole("menu")).toBeInTheDocument();
      act(() => { window.dispatchEvent(new Event("resize")); });
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("opens above its trigger when there's no room below", async () => {
    const user = userEvent.setup();
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(844);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ x: 20, y: 780, width: 36, height: 28 }));
    try {
      render(<DropdownMenu trigger={<button>Actions</button>} items={ITEMS} portal />);
      await user.click(screen.getByText("Actions"));
      expect(screen.getByRole("menu").style.top).toBe("576px");
    } finally {
      vi.restoreAllMocks();
    }
  });

  // A viewer's row menu grew with the reasons under its refused items and ran off the bottom of the window.
  it("keeps a menu in a portal on the screen when it fits neither below nor above, scrolling inside", async () => {
    const user = userEvent.setup();
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(900);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(700);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ x: 1300, y: 330, width: 28, height: 28 }));
    try {
      render(<DropdownMenu trigger={<button>More</button>} items={ITEMS} portal />);
      await user.click(screen.getByText("More"));
      const menu = screen.getByRole("menu");
      expect(menu.style.top).toBe("196px");
      expect(menu.style.maxHeight).toBe("892px");
      expect(menu.style.overflowY).toBe("auto");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("keeps the page's Escape for the next press", async () => {
    const user = userEvent.setup();
    const onWindowKey = vi.fn();
    window.addEventListener("keydown", onWindowKey);
    render(<DropdownMenu trigger={<button>Actions</button>} items={ITEMS} />);
    await user.click(screen.getByText("Actions"));
    await user.keyboard("{Escape}");
    expect(onWindowKey).not.toHaveBeenCalledWith(expect.objectContaining({ key: "Escape" }));
    window.removeEventListener("keydown", onWindowKey);
  });

  it("gives the focus to its trigger before an item runs, so what it opens can give it back", async () => {
    const user = userEvent.setup();
    let focusedWhenRun: Element | null = null;
    render(<DropdownMenu trigger={<button>Act</button>} items={[{ label: "Scale", onClick: () => { focusedWhenRun = document.activeElement; } }]} portal />);
    await user.click(screen.getByText("Act"));
    await user.keyboard("{Enter}");
    expect(focusedWhenRun).toBe(screen.getByText("Act"));
  });

  it("calls onClick and closes on item click", async () => {
    const user = userEvent.setup();
    const editFn = vi.fn();
    const items: MenuItem[] = [{ label: "Edit", onClick: editFn }];
    render(<DropdownMenu trigger={<button>Act</button>} items={items} />);
    await user.click(screen.getByText("Act"));
    await user.click(screen.getByText("Edit"));
    expect(editFn).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("renders separator", async () => {
    const user = userEvent.setup();
    render(<DropdownMenu trigger={<button>Actions</button>} items={ITEMS} />);
    await user.click(screen.getByText("Actions"));
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("separator")).toBeTruthy();
  });

  it("supports keyboard navigation (ArrowDown)", async () => {
    const user = userEvent.setup();
    render(<DropdownMenu trigger={<button>Actions</button>} items={ITEMS} />);
    await user.click(screen.getByText("Actions"));
    // First item should be focused on open
    const menuItems = screen.getAllByRole("menuitem");
    expect(document.activeElement).toBe(menuItems[0]);
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(menuItems[1]);
  });

  it("renders trigger and opens/closes menu", async () => {
    const user = userEvent.setup();
    render(<DropdownMenu trigger={<button>Actions</button>} items={ITEMS} />);
    expect(screen.queryByRole("menu")).toBeNull();
    await user.click(screen.getByText("Actions"));
    expect(screen.getByRole("menu")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  // A refused item was a disabled button: the keyboard skipped it, and nothing said why on a tap.
  it("keeps a refused item focusable, says why under its label and does nothing when it is chosen", async () => {
    const user = userEvent.setup();
    const scale = vi.fn();
    const items: MenuItem[] = [
      { label: "Scale", onClick: scale, disabled: true, description: "You need a RoleBinding that grants patch." },
      { label: "Copy name", onClick: vi.fn() },
    ];
    render(<DropdownMenu trigger={<button>Act</button>} items={items} portal />);
    await user.click(screen.getByText("Act"));
    const refused = screen.getByRole("menuitem", { name: "Scale" });
    expect(refused).toHaveFocus();
    expect(refused).toHaveAttribute("aria-disabled", "true");
    expect(refused).not.toBeDisabled();
    expect(refused).toHaveAccessibleDescription("You need a RoleBinding that grants patch.");
    expect(screen.getByText("You need a RoleBinding that grants patch.")).toBeVisible();

    await user.keyboard("{Enter}");
    await user.click(refused);
    expect(scale).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeTruthy();

    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "Copy name" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(refused).toHaveFocus();
    await user.keyboard("{End}");
    await user.keyboard("{Home}");
    expect(refused).toHaveFocus();
  });

  it("has no accessibility violations with a refused item", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <DropdownMenu trigger={<button>Actions</button>} items={[...ITEMS, { label: "Scale", onClick: vi.fn(), disabled: true, description: "Not allowed here." }]} />,
    );
    await user.click(screen.getByText("Actions"));
    expect(await axe(container)).toHaveNoViolations();
  });

  it("has no accessibility violations when open", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <DropdownMenu trigger={<button>Actions</button>} items={ITEMS} />,
    );
    await user.click(screen.getByText("Actions"));
    expect(await axe(container)).toHaveNoViolations();
  });

  // A screen reader couldn't tell the button opens a menu, or whether it was open, and the menu had no name.
  for (const portal of [false, true]) {
    it(`says it is a menu button, whether it is open, and names its menu after it${portal ? " (in a portal)" : ""}`, async () => {
      const user = userEvent.setup();
      render(<DropdownMenu portal={portal} trigger={<button aria-label="More actions">⋯</button>} items={ITEMS} />);
      const trigger = screen.getByRole("button", { name: "More actions" });
      expect(trigger).toHaveAttribute("aria-haspopup", "menu");
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(trigger).not.toHaveAttribute("aria-controls");
      await user.click(trigger);
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      const menu = screen.getByRole("menu", { name: "More actions" });
      expect(trigger).toHaveAttribute("aria-controls", menu.id);
    });
  }

  it("keeps a trigger's own id, and gives one to a trigger that isn't a button", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<DropdownMenu trigger={<button id="row-menu" aria-label="Row actions">⋯</button>} items={ITEMS} />);
    await user.click(screen.getByRole("button", { name: "Row actions" }));
    expect(screen.getByRole("menu")).toHaveAttribute("aria-labelledby", "row-menu");
    unmount();
    render(<DropdownMenu trigger={<span>Export</span>} items={ITEMS} />);
    const trigger = screen.getByRole("button", { name: "Export" });
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    await user.click(trigger);
    expect(screen.getByRole("menu", { name: "Export" })).toBeTruthy();
  });
});
