// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The dock's New tab chooser covers the dock only. As a modal trap it took
 * the page's focus back and every Tab in the window, so with it open a click
 * in the list's filter left the focus on the chooser and typing went nowhere.
 */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { TerminalTypePicker } from "../TerminalTypePicker";

HTMLElement.prototype.getClientRects = () => [{}] as unknown as DOMRectList;

describe("the dock's New tab chooser", () => {
  it("lets the page above the dock take the focus, the typing and Tab", async () => {
    const user = userEvent.setup();
    render(
      <>
        <input aria-label="Filter Deployments" />
        <div className="terminal-panel-frame">
          <TerminalTypePicker localShellEnabled nodeShellEnabled onClose={() => {}} onSelect={() => {}} />
        </div>
      </>,
    );
    const chooser = screen.getByRole("dialog", { name: "New tab" });
    // Not modal: the page around it isn't inert.
    expect(chooser).not.toHaveAttribute("aria-modal");
    // Asked for, it puts the focus on its first option in the next frame.
    await waitFor(() => expect(screen.getByRole("option", { name: /^Local shell/ })).toHaveFocus());
    const filter = screen.getByLabelText("Filter Deployments");
    await user.click(filter);
    await user.keyboard("we");
    expect(filter).toHaveFocus();
    expect(filter).toHaveValue("we");
    const press = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    filter.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(false);
  });
});
