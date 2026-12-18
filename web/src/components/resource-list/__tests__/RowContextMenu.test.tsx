// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { keyLabel, type MenuEntry, RowContextMenu, tidy } from "../RowContextMenu";

describe("RowContextMenu", () => {
  const setup = () => {
    const logs = vi.fn();
    const remove = vi.fn();
    const onClose = vi.fn();
    const entries: MenuEntry[] = [
      { id: "logs", label: "Logs", shortcut: "l", onSelect: logs },
      { type: "separator" },
      { id: "kill", label: "Force delete", shortcut: "K", danger: true, onSelect: remove },
    ];
    render(<RowContextMenu x={10} y={10} label="Actions for web-1" entries={entries} onClose={onClose} />);
    return { logs, remove, onClose };
  };

  it("opens on its first item, with each item's key on the right", () => {
    setup();
    const menu = screen.getByRole("menu", { name: "Actions for web-1" });
    expect(screen.getAllByRole("menuitem")[0]).toHaveFocus();
    expect(menu).toHaveTextContent("Logsl");
    expect(screen.getByRole("menuitem", { name: /Force delete/ })).toHaveAttribute("aria-keyshortcuts", "Shift+K");
  });

  it("moves with the arrows, wraps, and runs an item on its own key", () => {
    const { remove, onClose } = setup();
    const [first, second] = screen.getAllByRole("menuitem");
    fireEvent.keyDown(first!, { key: "ArrowDown" });
    expect(second).toHaveFocus();
    fireEvent.keyDown(second!, { key: "ArrowDown" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first!, { key: "K" });
    expect(remove).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("keeps a refused item in reach, says why under it and does nothing when it is chosen", () => {
    const remove = vi.fn();
    const onClose = vi.fn();
    const entries: MenuEntry[] = [
      { id: "logs", label: "Logs", shortcut: "l", onSelect: vi.fn() },
      { id: "kill", label: "Force delete", shortcut: "K", danger: true, disabled: true, description: "Needs permission to delete pods in shop", onSelect: remove },
    ];
    render(<RowContextMenu x={10} y={10} label="Actions for web-1" entries={entries} onClose={onClose} />);
    const kill = screen.getByRole("menuitem", { name: /Force delete/ });
    expect(kill).toHaveAttribute("aria-disabled", "true");
    expect(kill).toHaveAccessibleDescription("Needs permission to delete pods in shop");
    fireEvent.click(kill);
    // Its key takes the focus there, where the reason is read out.
    fireEvent.keyDown(screen.getAllByRole("menuitem")[0]!, { key: "K" });
    expect(kill).toHaveFocus();
    expect(remove).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes on Escape and on a click outside", () => {
    const { logs, onClose } = setup();
    fireEvent.keyDown(screen.getAllByRole("menuitem")[0]!, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(logs).not.toHaveBeenCalled();
  });
});

describe("keyLabel and tidy", () => {
  it("shows keys as menus do, with the Mac's symbols only on a Mac", () => {
    expect(keyLabel("K", true)).toBe("⇧K");
    expect(keyLabel("Ctrl+d", true)).toBe("⌃D");
    expect(keyLabel("K", false)).toBe("Shift+K");
    expect(keyLabel("Ctrl+d", false)).toBe("Ctrl+D");
    expect(keyLabel("Enter")).toBe("↵");
    expect(keyLabel("l")).toBe("l");
  });

  it("drops separators at the ends and doubled ones", () => {
    const item = (id: string): MenuEntry => ({ id, label: id, onSelect: () => {} });
    const sep: MenuEntry = { type: "separator" };
    expect(tidy([sep, item("a"), sep, sep, item("b"), sep]).map((e) => (e.type === "separator" ? "-" : e.id))).toEqual(["a", "-", "b"]);
  });
});
