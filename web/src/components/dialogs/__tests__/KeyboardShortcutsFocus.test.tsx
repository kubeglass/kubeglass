// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Shift+Tab from the shortcut list's content stays in the dialog. Safari
 * tabs to text fields and elements with a tabindex only, so from the
 * scrolling list (tabindex 0) its Shift+Tab passed over the close button,
 * where the trap waited to wrap, and left the dialog for the page. jsdom
 * moves no focus on Tab either: what moves it here is the trap.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { KeyboardShortcuts } from "@/components/dialogs/KeyboardShortcuts";
import { useAppStore } from "@/stores/appStore";

// jsdom lays nothing out; the trap counts only what is on screen.
HTMLElement.prototype.getClientRects = () => [{}] as unknown as DOMRectList;

afterEach(() => useAppStore.getState().setShortcutsModalOpen(false));

const tab = (shiftKey = false) => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab", shiftKey });
const inDialog = () => !!document.activeElement?.closest("[role=dialog]");

describe("KeyboardShortcuts' Tab order", () => {
  it("wraps Shift+Tab from the list's content to the close button, then to the dialog's last control", () => {
    render(<><button>Page behind</button><KeyboardShortcuts /></>);
    const content = () => document.querySelector<HTMLElement>("[role=dialog] [tabindex='0']")!;
    act(() => useAppStore.getState().setShortcutsModalOpen(true));
    // It opens on its list, past the close button.
    expect(document.activeElement).toBe(content());
    tab(true);
    expect(screen.getByRole("button", { name: "Close keyboard shortcuts" })).toHaveFocus();
    tab(true);
    expect(inDialog()).toBe(true);
    expect(document.activeElement?.tagName).toBe("SUMMARY");
    tab();
    expect(screen.getByRole("button", { name: "Close keyboard shortcuts" })).toHaveFocus();
    tab();
    expect(document.activeElement).toBe(content());
  });
});
